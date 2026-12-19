/** One-time admin login (IMPL-saas-cloud §3 ④) — token format, replay, expiry, route gating */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { auditLog, users } from "../src/db/schema/index.js";
import {
  MAX_LIFETIME_SEC,
  OneTimeTokenError,
  consumeOneTimeId,
  resetOneTimeReplayStore,
  signOneTimeToken,
  verifyOneTimeToken,
  type OneTimePayload,
} from "../src/modules/auth/one-time.js";
import { setupTestContext, type TestContext } from "./helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const otherPriv = generateKeyPairSync("ed25519")
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

function payload(overrides: Partial<OneTimePayload> = {}): OneTimePayload {
  const iat = Math.floor(Date.now() / 1000);
  return {
    sub: "acct_1",
    tenant: "acme",
    // app.inject sends Host: localhost — the route tests run "on" this install
    hosts: ["acme.prina.app", "localhost"],
    username: "admin",
    iat,
    exp: iat + 120,
    jti: randomUUID(),
    ...overrides,
  };
}

const HERE = { host: "acme.prina.app" };

const baseEnv = {
  LOG_LEVEL: "error" as const,
  NODE_ENV: "production" as const,
  ADMIN_DIST_PATH: undefined,
  S3_REGION: "us-east-1",
  LOCAL_STORAGE_DIR: undefined,
};

let t: TestContext;
let app: FastifyInstance;
let adminUsername: string;

beforeAll(async () => {
  t = await setupTestContext();
  const [u] = await t.db.select().from(users).where(eq(users.id, t.userId)).limit(1);
  adminUsername = u!.username;
  app = buildApp({
    env: { ...baseEnv, ONE_TIME_LOGIN_PUBLIC_KEY: pubPem },
    db: t.db,
    services: t.services,
  });
});

afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("verifyOneTimeToken (format)", () => {
  it("round-trips a signed payload", () => {
    const p = payload();
    const token = signOneTimeToken(p, privPem);
    expect(token.split(".")).toHaveLength(2);
    expect(verifyOneTimeToken(token, pubPem, HERE)).toEqual(p);
  });

  it.each([
    ["not-a-token", "malformed"],
    ["a.b.c", "malformed"],
    ["$$$.###", "malformed"],
  ])("rejects %s as %s", (token, reason) => {
    expect(() => verifyOneTimeToken(token, pubPem, HERE)).toThrow(
      expect.objectContaining({ reason }),
    );
  });

  it("rejects a lifetime longer than the cap as malformed", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = signOneTimeToken(payload({ iat, exp: iat + MAX_LIFETIME_SEC + 1 }), privPem);
    expect(() => verifyOneTimeToken(token, pubPem, HERE)).toThrow(
      expect.objectContaining({ reason: "malformed" }),
    );
  });

  it("classifies expired / bad signature / replayed", () => {
    const iat = Math.floor(Date.now() / 1000) - 400;
    const expired = signOneTimeToken(payload({ iat, exp: iat + 120 }), privPem);
    expect(() => verifyOneTimeToken(expired, pubPem, HERE)).toThrow(
      expect.objectContaining({ reason: "expired" }),
    );

    const forged = signOneTimeToken(payload(), otherPriv);
    expect(() => verifyOneTimeToken(forged, pubPem, HERE)).toThrow(
      expect.objectContaining({ reason: "bad_signature" }),
    );

    const fresh = signOneTimeToken(payload(), privPem);
    verifyOneTimeToken(fresh, pubPem, HERE);
    let err: unknown;
    try {
      verifyOneTimeToken(fresh, pubPem, HERE);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OneTimeTokenError);
    expect((err as OneTimeTokenError).reason).toBe("replayed");
  });

  it("is bound to its tenant's hosts: another install refuses it, and it stays usable on its own", () => {
    const token = signOneTimeToken(payload(), privPem);
    expect(() => verifyOneTimeToken(token, pubPem, { host: "victim.prina.app" })).toThrow(
      expect.objectContaining({ reason: "wrong_host" }),
    );
    // the port and case do not matter
    expect(verifyOneTimeToken(token, pubPem, { host: "ACME.prina.app:443" }).tenant).toBe("acme");
  });

  it("a link without hosts is refused (links from before the binding)", () => {
    const { hosts: _drop, ...rest } = payload();
    const token = signOneTimeToken(rest as OneTimePayload, privPem);
    expect(() => verifyOneTimeToken(token, pubPem, HERE)).toThrow(expect.objectContaining({ reason: "malformed" }));
  });

  it("sweeps consumed ids once they expire (a later clock forgets them)", () => {
    const p = payload();
    const token = signOneTimeToken(p, privPem);
    verifyOneTimeToken(token, pubPem, HERE);
    // Past its own exp the id is swept, but the token itself is now expired anyway
    expect(() => verifyOneTimeToken(token, pubPem, HERE, new Date((p.exp + 1) * 1000))).toThrow(
      expect.objectContaining({ reason: "expired" }),
    );
    resetOneTimeReplayStore();
  });
});

describe("GET/POST /api/auth/one-time", () => {
  it("GET: valid link sets the session cookie and redirects to /admin", async () => {
    const token = signOneTimeToken(payload({ username: adminUsername }), privPem);
    const res = await app.inject({
      method: "GET",
      url: `/api/auth/one-time?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/admin");
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toContain("prina_session=");
    expect(cookie).toContain("HttpOnly");

    // The cookie is a real session
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookie.split(";")[0]! },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.id).toBe(t.userId);

    // Audit row mirrors the password login path
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.login.one-time"));
    expect(rows.some((r) => r.actorId === t.userId)).toBe(true);

    // Second use → replayed
    const again = await app.inject({
      method: "GET",
      url: `/api/auth/one-time?token=${encodeURIComponent(token)}`,
    });
    expect(again.statusCode).toBe(401);
    expect(again.json().error.code).toBe("ONE_TIME_INVALID");
    expect(again.json().error.message).toMatch(/already used/);
    expect(again.headers["set-cookie"]).toBeUndefined();
  });

  it("a used link stays used after a restart (the process forgets, the database does not)", async () => {
    const token = signOneTimeToken(payload({ username: adminUsername }), privPem);
    const first = await app.inject({ method: "POST", url: "/api/auth/one-time", payload: { token } });
    expect(first.statusCode).toBe(200);
    // what a restart, or another instance, looks like: nothing in memory
    resetOneTimeReplayStore();
    const again = await app.inject({ method: "POST", url: "/api/auth/one-time", payload: { token } });
    expect(again.statusCode).toBe(401);
    expect(again.json().error.message).toMatch(/already used/);
    expect(again.headers["set-cookie"]).toBeUndefined();
  });

  it("two exchanges racing on one link: exactly one signs in", async () => {
    const p = payload({ username: adminUsername });
    const results = await Promise.all([consumeOneTimeId(t.db, p.jti, p.exp), consumeOneTimeId(t.db, p.jti, p.exp), consumeOneTimeId(t.db, p.jti, p.exp)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    // ids of links that have expired are swept
    await consumeOneTimeId(t.db, "later", p.exp + 600, new Date((p.exp + 10) * 1000));
    expect(await consumeOneTimeId(t.db, p.jti, p.exp + 900, new Date((p.exp + 20) * 1000))).toBe(true);
  });

  it("POST: returns the user id and sets the cookie", async () => {
    const token = signOneTimeToken(payload({ username: adminUsername }), privPem);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/one-time",
      payload: { token },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: t.userId });
    expect(String(res.headers["set-cookie"])).toContain("prina_session=");
  });

  it("expired token → 401", async () => {
    const iat = Math.floor(Date.now() / 1000) - 200;
    const token = signOneTimeToken(
      payload({ username: adminUsername, iat, exp: iat + 120 }),
      privPem,
    );
    const res = await app.inject({
      method: "GET",
      url: `/api/auth/one-time?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("ONE_TIME_INVALID");
    expect(res.json().error.message).toMatch(/expired/);
  });

  it("token signed with another key → 401", async () => {
    const token = signOneTimeToken(payload({ username: adminUsername }), otherPriv);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/one-time",
      payload: { token },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("ONE_TIME_INVALID");
  });

  it("missing / garbage token → 401", async () => {
    const none = await app.inject({ method: "GET", url: "/api/auth/one-time" });
    expect(none.statusCode).toBe(401);
    const junk = await app.inject({
      method: "POST",
      url: "/api/auth/one-time",
      payload: { token: "nope" },
    });
    expect(junk.statusCode).toBe(401);
  });

  it("a username that no longer exists reaches the install's owner (61-IMPL — the owner may have renamed the account)", async () => {
    const token = signOneTimeToken(payload({ username: `ghost-${randomUUID()}` }), privPem);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/one-time",
      payload: { token },
    });
    // the signed link is for the account the install was set up with — an instance administrator, never anyone else
    expect(res.statusCode).toBe(200);
    const [who] = await t.db.select().from(users).where(eq(users.id, res.json().userId)).limit(1);
    expect(who!.isInstanceAdmin).toBe(true);
    // and the token is consumed like any other
    const again = await app.inject({ method: "POST", url: "/api/auth/one-time", payload: { token } });
    expect(again.statusCode).toBe(401);
  });

  it("non-admin username → 403", async () => {
    const { userId } = await t.createUserCtx(["editor"]);
    const [u] = await t.db.select().from(users).where(eq(users.id, userId)).limit(1);
    const token = signOneTimeToken(payload({ username: u!.username }), privPem);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/one-time",
      payload: { token },
    });
    expect(res.statusCode).toBe(403);
  });

  it("another tenant's link → 401, no session — and a forged X-Forwarded-Host does not help", async () => {
    // a valid link for tenant "other", signed with the key every tenant trusts
    const token = signOneTimeToken(payload({ username: adminUsername, tenant: "other", hosts: ["other.prina.app"] }), privPem);
    for (const headers of [{}, { "x-forwarded-host": "other.prina.app" }]) {
      const res = await app.inject({ method: "POST", url: "/api/auth/one-time", payload: { token }, headers });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("ONE_TIME_INVALID");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    // the credentials intent changes nothing either
    const reset = signOneTimeToken(payload({ username: adminUsername, hosts: ["other.prina.app"], intent: "credentials" }), privPem);
    const res = await app.inject({ method: "POST", url: "/api/auth/one-time", payload: { token: reset } });
    expect(res.statusCode).toBe(401);
  });

  it("route is absent when ONE_TIME_LOGIN_PUBLIC_KEY is unset", async () => {
    const plain = buildApp({ env: baseEnv, db: t.db, services: t.services });
    try {
      const token = signOneTimeToken(payload({ username: adminUsername }), privPem);
      const res = await plain.inject({
        method: "GET",
        url: `/api/auth/one-time?token=${encodeURIComponent(token)}`,
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers["set-cookie"]).toBeUndefined();
    } finally {
      await plain.close();
    }
  });
});
