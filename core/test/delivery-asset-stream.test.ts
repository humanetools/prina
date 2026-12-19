/**
 * 69-IMPL — `/delivery/assets/:id` streams a stored file on the same address (default), with Range for seeking,
 * ETag / 304, Content-Length and an inline disposition; DELIVERY_ASSET_MODE=redirect keeps the signed redirect.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { assetConfirmUpload, assetRequestUpload } from "../src/modules/asset/commands.js";
import { parseByteRange } from "../src/storage/range.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const apps: FastifyInstance[] = [];
let pdfId = "";
const BODY = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

function appWith(extra: { assetMode?: "stream" | "redirect"; fakeS3?: boolean } = {}): FastifyInstance {
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  const storage = extra.fakeS3
    ? { ...t.services.storage, adapter: { ...t.services.storage.adapter, kind: "s3" as const, downloadUrl: async () => "https://bucket.example/signed" } }
    : t.services.storage;
  const app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1", ...(extra.assetMode ? { DELIVERY_ASSET_MODE: extra.assetMode } : {}) } as Parameters<typeof buildApp>[0]["env"],
    db,
    services: { ...t.services, storage },
  });
  apps.push(app);
  return app;
}

beforeAll(async () => {
  t = await setupTestContext();
  const { asset } = await assetRequestUpload.run({ filename: "제품 안내.pdf", mime: "application/pdf", size: BODY.length, folder: "/docs" }, t.ctx);
  await t.services.storage.adapter.put(asset.storageKey, BODY, "application/pdf");
  pdfId = (await assetConfirmUpload.run({ id: asset.id }, t.ctx)).id;
});
afterAll(async () => {
  for (const a of apps) await a.close();
  await t.cleanup();
});

describe("byte ranges", () => {
  it("reads the forms a player sends, and refuses one past the end", () => {
    expect(parseByteRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=0-5000", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseByteRange("bytes=2000-", 1000)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=0-1,5-9", 1000)).toBeNull();
    expect(parseByteRange("items=0-1", 1000)).toBeNull();
  });
});

describe("streaming a stored file", () => {
  it("serves the whole file with its type, length, tag, cache and an inline name", async () => {
    const res = await appWith().inject({ method: "GET", url: `/delivery/assets/${pdfId}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["cache-control"]).toBe("public, max-age=86400");
    expect(res.headers.etag).toBeTruthy();
    expect(res.headers["last-modified"]).toBeTruthy();
    expect(res.headers["content-disposition"]).toMatch(/^inline; filename="[^"]+"; filename\*=UTF-8''%EC%A0%9C%ED%92%88/);
    expect(res.rawPayload.equals(BODY)).toBe(true);
  });

  it("serves a part for a Range request (206), and 416 for one past the end", async () => {
    const app = appWith();
    const part = await app.inject({ method: "GET", url: `/delivery/assets/${pdfId}`, headers: { range: "bytes=100-199" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 100-199/1000");
    expect(part.headers["content-length"]).toBe("100");
    expect(part.rawPayload.equals(BODY.subarray(100, 200))).toBe(true);
    const tail = await app.inject({ method: "GET", url: `/delivery/assets/${pdfId}`, headers: { range: "bytes=-10" } });
    expect(tail.rawPayload.equals(BODY.subarray(990))).toBe(true);
    const past = await app.inject({ method: "GET", url: `/delivery/assets/${pdfId}`, headers: { range: "bytes=5000-" } });
    expect(past.statusCode).toBe(416);
    expect(past.headers["content-range"]).toBe("bytes */1000");
  });

  it("answers 304 when the tag still matches", async () => {
    const app = appWith();
    const first = await app.inject({ method: "GET", url: `/delivery/assets/${pdfId}` });
    const again = await app.inject({ method: "GET", url: `/delivery/assets/${pdfId}`, headers: { "if-none-match": String(first.headers.etag) } });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
  });

  it("keeps the signed redirect when the setting says so", async () => {
    const res = await appWith({ assetMode: "redirect", fakeS3: true }).inject({ method: "GET", url: `/delivery/assets/${pdfId}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("https://bucket.example/signed");
  });

  it("streams by default even when the storage could redirect", async () => {
    const res = await appWith({ fakeS3: true }).inject({ method: "GET", url: `/delivery/assets/${pdfId}` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(BODY)).toBe(true);
  });
});
