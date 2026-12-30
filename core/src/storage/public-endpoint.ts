/**
 * The storage address handed to browsers (104-IMPL).
 *
 * The server talks to storage at S3_ENDPOINT. Where that is an internal address — a private network, a
 * provider's intranet host — a browser cannot reach it, so the signed addresses it is given have to be made
 * for another one. That address lives in `instance_settings.storage`, not in the environment: an administrator
 * sets it while the server runs, and both planes of a split deployment read the same value.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { instanceSettings } from "../db/schema/index.js";
import { ValidationError } from "../lib/errors.js";

const KEY = "storage";
/** How long another instance may go on with the value it read last */
const TTL_MS = 10_000;

export interface PublicEndpoint {
  /** null = none set: signed addresses are made for S3_ENDPOINT */
  get(): Promise<string | null>;
  set(value: string | null): Promise<void>;
}

export function createPublicEndpoint(db: Db, ttlMs = TTL_MS): PublicEndpoint {
  let seen: { value: string | null; at: number } | null = null;
  return {
    async get() {
      if (seen && Date.now() - seen.at < ttlMs) return seen.value;
      const [row] = await db.select({ value: instanceSettings.value }).from(instanceSettings).where(eq(instanceSettings.key, KEY)).limit(1);
      const stored = row?.value?.publicEndpoint;
      seen = { value: typeof stored === "string" && stored ? stored : null, at: Date.now() };
      return seen.value;
    },
    async set(value) {
      const row = { value: { publicEndpoint: value }, updatedAt: new Date() };
      await db.insert(instanceSettings).values({ key: KEY, ...row }).onConflictDoUpdate({ target: instanceSettings.key, set: row });
      seen = { value, at: Date.now() };
    },
  };
}

/** Providers whose consoles show the address with the bucket in front: `<bucket>.oss-….aliyuncs.com` */
const SHOWS_BUCKET_HOST = /(^|\.)(aliyuncs|amazonaws)\.com$/i;

/**
 * What someone typed → the origin to sign for; "" → null (none). Takes the address as consoles show it:
 * without `https://`, or with the bucket in front. `allowHttp` is for an install whose admin itself is
 * opened over http — from an https page a browser refuses to send a file to an http address.
 */
export function normalizePublicEndpoint(raw: string, opts: { bucket?: string; allowHttp?: boolean } = {}): string | null {
  const text = raw.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new ValidationError(`Not an address: ${text}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && opts.allowHttp)) throw new ValidationError("The address has to start with https://");
  if (url.username || url.password) throw new ValidationError("Leave the user name and password out of the address");
  if (url.pathname !== "/" || url.search || url.hash) throw new ValidationError("Give the host only, without a path — for example https://oss-ap-southeast-1.aliyuncs.com");
  const prefix = opts.bucket ? `${opts.bucket.toLowerCase()}.` : "";
  if (prefix && url.hostname.startsWith(prefix)) {
    const rest = url.hostname.slice(prefix.length);
    if (SHOWS_BUCKET_HOST.test(rest)) url.hostname = rest;
  }
  return url.origin;
}
