/**
 * Local filesystem adapter (T4.1) — fallback for environments without S3 (dev/demo).
 * presign issues an HMAC-signed URL pointing at core's own upload route (stateless).
 * The production standard is S3 — this adapter is single-node only.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import type { StorageAdapter, StoredStream } from "./adapter.js";
import { parseByteRange } from "./range.js";

/** Signing secret kept for the process lifetime (local adapter only) */
const uploadSecret = randomBytes(32);

export function signLocalUpload(key: string, expiresAt: number): string {
  return createHmac("sha256", uploadSecret)
    .update(`${key}:${expiresAt}`)
    .digest("base64url");
}

export function verifyLocalUpload(key: string, expiresAt: number, sig: string): boolean {
  if (Date.now() > expiresAt) return false;
  const expected = signLocalUpload(key, expiresAt);
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

function safePath(baseDir: string, key: string): string {
  const resolved = path.resolve(baseDir, key);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep)) {
    throw new Error("Invalid storage key");
  }
  return resolved;
}

export function createLocalAdapter(baseDir: string): StorageAdapter {
  return {
    kind: "local",
    async presignUpload(key, _mime, expiresSec = 600) {
      const expiresAt = Date.now() + expiresSec * 1000;
      const sig = signLocalUpload(key, expiresAt);
      const url = `/api/assets/local-upload?key=${encodeURIComponent(key)}&expires=${expiresAt}&sig=${sig}`;
      return { url, method: "PUT", expiresIn: expiresSec };
    },
    async put(key, body) {
      const filePath = safePath(baseDir, key);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, body);
    },
    async head(key) {
      try {
        const s = await stat(safePath(baseDir, key));
        return { size: s.size };
      } catch {
        return null;
      }
    },
    async read(key, maxBytes) {
      try {
        const buf = await readFile(safePath(baseDir, key));
        return maxBytes && buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
      } catch {
        return null;
      }
    },
    async delete(key) {
      await rm(safePath(baseDir, key), { force: true });
    },
    async stream(key, opts = {}): Promise<StoredStream | null> {
      let s;
      const filePath = safePath(baseDir, key);
      try {
        s = await stat(filePath);
      } catch {
        return null;
      }
      const etag = `"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`;
      if (opts.ifNoneMatch && opts.ifNoneMatch === etag) return { status: 304, etag };
      const range = opts.range ? parseByteRange(opts.range, s.size) : null;
      if (range === "unsatisfiable") return { status: 416, size: s.size };
      if (range) {
        return {
          status: 206,
          body: createReadStream(filePath, { start: range.start, end: range.end }),
          contentLength: range.end - range.start + 1,
          contentRange: `bytes ${range.start}-${range.end}/${s.size}`,
          etag,
          lastModified: s.mtime,
        };
      }
      return { status: 200, body: createReadStream(filePath), contentLength: s.size, etag, lastModified: s.mtime };
    },
    async downloadUrl(key, attachment) {
      // The raw route takes the filename from the asset row, not from the URL — only a flag travels
      return `/api/assets/raw/${encodeURIComponent(key)}${attachment ? "?download=1" : ""}`;
    },
  };
}
