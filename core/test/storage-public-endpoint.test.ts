/**
 * 104-IMPL — the storage address browsers are given, apart from the one the server uses: what is accepted,
 * which address signed URLs carry, that both planes follow a change, and who may change it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildApp, createServices } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { auditLog, instanceSettings } from "../src/db/schema/index.js";
import { createSession } from "../src/modules/auth/sessions.js";
import { createStorageServices } from "../src/storage/index.js";
import { createPublicEndpoint, normalizePublicEndpoint } from "../src/storage/public-endpoint.js";
import { createS3Adapter } from "../src/storage/s3.js";
import { setupTestContext, type TestContext } from "./helpers.js";

const INTERNAL = "https://oss-ap-southeast-1-internal.aliyuncs.com";
const PUBLIC = "https://oss-ap-southeast-1.aliyuncs.com";
const S3 = { S3_ENDPOINT: INTERNAL, S3_BUCKET: "media", S3_ACCESS_KEY: "ak", S3_SECRET_KEY: "sk", S3_REGION: "oss-ap-southeast-1" };
const hostOf = (url: string) => new URL(url).host;

describe("what is taken for an address", () => {
  const n = (raw: string, allowHttp = false) => normalizePublicEndpoint(raw, { bucket: "media", allowHttp });
  it("takes it the way consoles show it", () => {
    expect(n("")).toBeNull();
    expect(n("  ")).toBeNull();
    expect(n(PUBLIC)).toBe(PUBLIC);
    expect(n(`${PUBLIC}/`)).toBe(PUBLIC);
    expect(n("oss-ap-southeast-1.aliyuncs.com")).toBe(PUBLIC);
    expect(n("https://media.oss-ap-southeast-1.aliyuncs.com")).toBe(PUBLIC);
    // only where the provider puts the bucket there: elsewhere it may simply be the host's name
    expect(n("https://media.example.com")).toBe("https://media.example.com");
    expect(n("https://files.example.com:9443")).toBe("https://files.example.com:9443");
  });
  it("refuses what cannot work", () => {
    for (const bad of ["http://files.example.com", "ftp://files.example.com", "https://a:b@files.example.com", `${PUBLIC}/media`, `${PUBLIC}?x=1`, "https://", "not an address"]) {
      expect(() => n(bad), bad).toThrow();
    }
    expect(n("http://localhost:9000", true)).toBe("http://localhost:9000");
  });
});

describe("signed addresses", () => {
  const base = { region: S3.S3_REGION, bucket: "media", accessKey: "ak", secretKey: "sk", endpoint: INTERNAL };
  it("carry the public address where one is set, with the same addressing rule", async () => {
    let at: string | null = null;
    const adapter = createS3Adapter({ ...base, publicEndpoint: async () => at });
    expect(hostOf((await adapter.presignUpload("a.png", "image/png")).url)).toBe("media.oss-ap-southeast-1-internal.aliyuncs.com");
    at = PUBLIC;
    expect(hostOf((await adapter.presignUpload("a.png", "image/png")).url)).toBe("media.oss-ap-southeast-1.aliyuncs.com");
    expect(hostOf(await adapter.downloadUrl("a.png"))).toBe("media.oss-ap-southeast-1.aliyuncs.com");
    expect(hostOf(await adapter.downloadUrl("a.png", "제품.png"))).toBe("media.oss-ap-southeast-1.aliyuncs.com");
    at = "https://files.example.com";
    const url = new URL(await adapter.downloadUrl("a.png"));
    expect([url.host, url.pathname]).toEqual(["files.example.com", "/media/a.png"]);
    at = null;
    expect(hostOf(await adapter.downloadUrl("a.png"))).toBe("media.oss-ap-southeast-1-internal.aliyuncs.com");
  });
  it("can be made for an address that is not saved, and for the server's own", async () => {
    const adapter = createS3Adapter({ ...base, publicEndpoint: async () => PUBLIC });
    expect(hostOf((await adapter.presignUpload("a", "text/plain", 60, "https://files.example.com")).url)).toBe("files.example.com");
    expect(hostOf((await adapter.presignUpload("a", "text/plain", 60, null)).url)).toBe("media.oss-ap-southeast-1-internal.aliyuncs.com");
  });
});

describe("the setting", () => {
  let t: TestContext;
  let app: FastifyInstance;
  let token = "";
  const apps: FastifyInstance[] = [];
  const stored = new Map<string, Buffer>();
  const env = { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" };

  /** An instance on S3 — what the server itself does with storage stays in memory */
  function appOn(extra: object = {}): FastifyInstance {
    const { db } = createDb(process.env.TEST_DATABASE_URL!);
    const storage = createStorageServices({ ...env, ...S3, NODE_ENV: "test" } as never, console, createPublicEndpoint(db, 0));
    storage.adapter = { ...storage.adapter, head: async (k) => (stored.has(k) ? { size: stored.get(k)!.length } : null), delete: async (k) => void stored.delete(k) };
    const a = buildApp({ env: { ...env, ...extra } as Parameters<typeof buildApp>[0]["env"], db, services: { ...createServices(storage), registry: t.services.registry, schemas: t.services.schemas } });
    apps.push(a);
    return a;
  }
  const call = (a: FastifyInstance, method: "GET" | "PUT" | "POST", url: string, body?: object, as = token) =>
    a.inject({ method, url, headers: { authorization: `Bearer ${as}`, "x-prina-workspace": t.workspaceSlug }, ...(body ? { payload: body } : {}) });

  beforeAll(async () => {
    t = await setupTestContext();
    app = appOn();
    token = await t.createSession();
  });
  afterAll(async () => {
    await t.db.delete(instanceSettings).where(eq(instanceSettings.key, "storage"));
    for (const a of apps) await a.close();
    await t.cleanup();
  });

  it("shows both addresses, and a change reaches the other plane without a restart", async () => {
    const other = appOn();
    expect((await call(app, "GET", "/api/storage-settings")).json()).toEqual({ configurable: true, serverEndpoint: INTERNAL, bucket: "media", publicEndpoint: null });
    const upload = async (a: FastifyInstance) =>
      hostOf((await call(a, "POST", "/api/assets/uploads", { filename: "a.png", mime: "image/png", size: 3, folder: "/" })).json().upload.url);
    expect(await upload(other)).toBe("media.oss-ap-southeast-1-internal.aliyuncs.com");
    const saved = await call(app, "PUT", "/api/storage-settings", { publicEndpoint: "media.oss-ap-southeast-1.aliyuncs.com" });
    expect(saved.json().publicEndpoint).toBe(PUBLIC);
    expect(await upload(app)).toBe("media.oss-ap-southeast-1.aliyuncs.com");
    expect(await upload(other)).toBe("media.oss-ap-southeast-1.aliyuncs.com");
    const [log] = await t.db.select().from(auditLog).where(eq(auditLog.action, "storage_settings.update")).limit(1);
    expect(log!.payload).toMatchObject({ before: null, publicEndpoint: PUBLIC });
    expect((await call(app, "PUT", "/api/storage-settings", { publicEndpoint: "http://files.example.com" })).statusCode).toBe(422);
    expect((await call(app, "PUT", "/api/storage-settings", { publicEndpoint: "" })).json().publicEndpoint).toBeNull();
    expect(await upload(other)).toBe("media.oss-ap-southeast-1-internal.aliyuncs.com");
  });

  it("a check makes an upload for the address tried, saves nothing, and leaves no file", async () => {
    const check = (await call(app, "POST", "/api/storage-settings/check", { publicEndpoint: "https://files.example.com" })).json();
    expect(hostOf(check.upload.url)).toBe("files.example.com");
    expect((await call(app, "GET", "/api/storage-settings")).json().publicEndpoint).toBeNull();
    expect((await call(app, "POST", `/api/storage-settings/check/${check.id}`)).json()).toEqual({ arrived: false });
    stored.set(`prina-check/${check.id}.txt`, Buffer.from("ok"));
    expect((await call(app, "POST", `/api/storage-settings/check/${check.id}`)).json()).toEqual({ arrived: true });
    expect(stored.size).toBe(0);
    expect((await call(app, "POST", "/api/storage-settings/check/..%2F..%2Fother")).statusCode).toBe(422);
  });

  it("is for instance administrators, by session", async () => {
    const member = await createSession(t.db, (await t.createUserCtx(["admin"])).userId);
    for (const [m, u, b] of [["GET", "/api/storage-settings"], ["PUT", "/api/storage-settings", { publicEndpoint: PUBLIC }], ["POST", "/api/storage-settings/check", { publicEndpoint: PUBLIC }]] as const) {
      expect((await call(app, m, u, b, member)).statusCode, `${m} ${u}`).toBe(403);
      expect((await app.inject({ method: m, url: u, ...(b ? { payload: b } : {}) })).statusCode).toBe(401);
    }
  });

  it("is not offered where a control plane runs the storage, or where files are on the server's disk", async () => {
    const hosted = appOn({ ONE_TIME_LOGIN_PUBLIC_KEY: "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----" });
    const local = buildApp({ env: env as Parameters<typeof buildApp>[0]["env"], db: createDb(process.env.TEST_DATABASE_URL!).db, services: t.services });
    apps.push(local);
    for (const a of [hosted, local]) {
      expect((await call(a, "GET", "/api/storage-settings")).json()).toEqual({ configurable: false, serverEndpoint: null, bucket: null, publicEndpoint: null });
      expect((await call(a, "PUT", "/api/storage-settings", { publicEndpoint: PUBLIC })).statusCode).toBe(409);
      expect((await call(a, "POST", "/api/storage-settings/check", { publicEndpoint: PUBLIC })).statusCode).toBe(409);
    }
  });
});
