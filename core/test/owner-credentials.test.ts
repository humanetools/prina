/**
 * 61-IMPL — the owner of a hosted install chooses their own sign-in ID and password at first sign-in,
 * and the ceiling on the number of accounts (PRINA_MAX_USERS).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { DefaultRole } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { users } from "../src/db/schema/index.js";
import { signOneTimeToken, resetOneTimeReplayStore, type OneTimePayload } from "../src/modules/auth/one-time.js";
import { ownerCredentialsPending, setOwnerCredentialsPending } from "../src/modules/auth/owner-credentials.js";
import { activeUserCount, maxUsers } from "../src/modules/auth/user-seats.js";
import { userCreate, userUpdate } from "../src/modules/rbac/admin-commands.js";
import { setupTestContext, type TestContext } from "./helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

let t: TestContext;
let app: FastifyInstance;
let username: string;

const link = (over: Partial<OneTimePayload> = {}) => {
  const iat = Math.floor(Date.now() / 1000);
  return signOneTimeToken({ sub: "acct_1", tenant: "acme", hosts: ["localhost"], username, iat, exp: iat + 120, jti: randomUUID(), ...over }, privPem);
};
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers["set-cookie"] ?? "").split(";")[0]!;
const me = (cookie: string) => app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
const signIn = async (over: Partial<OneTimePayload> = {}) => cookieOf(await app.inject({ method: "GET", url: `/api/auth/one-time?token=${link(over)}` }));
const stamp = () => Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);

beforeAll(async () => {
  t = await setupTestContext();
  const [u] = await t.db.select().from(users).where(eq(users.id, t.userId)).limit(1);
  username = u!.username;
  app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "production", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1", LOCAL_STORAGE_DIR: undefined, ONE_TIME_LOGIN_PUBLIC_KEY: pubPem },
    db: t.db,
    services: t.services,
  });
  resetOneTimeReplayStore();
});
afterAll(async () => {
  // install-wide state — leave it as other test files expect to find it
  await setOwnerCredentialsPending(t.db, false);
  delete process.env.PRINA_MAX_USERS;
  await app.close();
  await t.cleanup();
});

describe("the owner sets their ID and password", () => {
  it("nothing is pending on an ordinary install — /me says nothing, the route refuses", async () => {
    const cookie = await signIn();
    expect((await me(cookie)).json().credentialsPending).toBeUndefined();
    const res = await app.inject({ method: "POST", url: "/api/auth/credentials", headers: { cookie }, payload: { username: `own-${stamp()}`, password: "a-long-password" } });
    expect([res.statusCode, res.json().error.code]).toEqual([403, "FORBIDDEN"]);
  });

  it("a link with intent credentials raises the mark; the owner chooses, signs in with it, and the mark is gone", async () => {
    const cookie = await signIn({ intent: "credentials" });
    expect(await ownerCredentialsPending(t.db)).toBe(true);
    expect((await me(cookie)).json().credentialsPending).toBe(true);

    // what they type is checked like any ID and password
    const short = await app.inject({ method: "POST", url: "/api/auth/credentials", headers: { cookie }, payload: { username: `own-${stamp()}`, password: "short" } });
    expect(short.statusCode).toBe(422);
    const other = await t.createUserCtx(["editor"]);
    const [taken] = await t.db.select({ username: users.username }).from(users).where(eq(users.id, other.userId)).limit(1);
    const dup = await app.inject({ method: "POST", url: "/api/auth/credentials", headers: { cookie }, payload: { username: taken!.username, password: "a-long-password" } });
    expect(dup.statusCode).toBe(409);
    expect(await ownerCredentialsPending(t.db)).toBe(true);

    const chosen = `own-${stamp()}`;
    const set = await app.inject({ method: "POST", url: "/api/auth/credentials", headers: { cookie }, payload: { username: chosen, password: "a-long-password" } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ ok: true, username: chosen });
    expect(await ownerCredentialsPending(t.db)).toBe(false);
    // the old session is gone, the one issued with the answer works
    expect((await me(cookie)).statusCode).toBe(401);
    const fresh = cookieOf(set);
    expect((await me(fresh)).json()).toMatchObject({ user: { username: chosen } });
    expect((await me(fresh)).json().credentialsPending).toBeUndefined();

    // the install's own sign-in now works with what was chosen
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: chosen, password: "a-long-password" } });
    expect(login.statusCode).toBe(200);

    // a second try is refused — from here it is My account
    const again = await app.inject({ method: "POST", url: "/api/auth/credentials", headers: { cookie: fresh }, payload: { username: `own-${stamp()}`, password: "another-long-one" } });
    expect(again.statusCode).toBe(403);
    username = chosen;
  });

  it("a link naming an ID that no longer exists still reaches the install's owner", async () => {
    const res = await app.inject({ method: "GET", url: `/api/auth/one-time?token=${link({ username: "the-name-it-had-at-setup" })}` });
    expect(res.statusCode).toBe(302);
    const who = (await me(cookieOf(res))).json();
    expect(who.user.isInstanceAdmin).toBe(true);
  });

  it("the mark does not ask people who are not the owner", async () => {
    await setOwnerCredentialsPending(t.db, true);
    const editor = await t.createUserCtx(["editor"]);
    const { createSession } = await import("../src/modules/auth/sessions.js");
    const cookie = `prina_session=${await createSession(t.db, editor.userId)}`;
    expect((await me(cookie)).json().credentialsPending).toBeUndefined();
    const res = await app.inject({ method: "POST", url: "/api/auth/credentials", headers: { cookie }, payload: { username: `ed-${stamp()}`, password: "a-long-password" } });
    expect(res.statusCode).toBe(403);
    await setOwnerCredentialsPending(t.db, false);
  });

  it("setup completed with ownerSetsCredentials raises the mark (a control plane's install)", async () => {
    // the route is open only before setup completes, so here the flag's effect is checked on the store it writes
    await setOwnerCredentialsPending(t.db, true);
    expect((await me(await signIn())).json().credentialsPending).toBe(true);
    await setOwnerCredentialsPending(t.db, false);
  });
});

describe("the ceiling on accounts", () => {
  const make = (name: string) => userCreate.run({ username: name, password: "a-long-password", name, roleIds: [t.roleId(DefaultRole.Editor)] }, t.ctx);

  it("unset = no ceiling; a ceiling refuses one more account and says how many the plan includes", async () => {
    delete process.env.PRINA_MAX_USERS;
    expect(maxUsers()).toBeNull();
    const first = await make(`seat-a-${stamp()}`);
    const used = await activeUserCount(t.db);

    process.env.PRINA_MAX_USERS = String(used + 1);
    const second = await make(`seat-b-${stamp()}`); // the last seat
    await expect(make(`seat-c-${stamp()}`)).rejects.toMatchObject({ code: "USER_LIMIT", statusCode: 409, details: { max: used + 1, used: used + 1 } });

    // a deactivated account gives its seat back; bringing it back needs a free one
    await userUpdate.run({ id: first.id, isActive: false }, t.ctx);
    const third = await make(`seat-d-${stamp()}`);
    await expect(userUpdate.run({ id: first.id, isActive: true }, t.ctx)).rejects.toMatchObject({ code: "USER_LIMIT" });
    await userUpdate.run({ id: third.id, isActive: false }, t.ctx);
    await userUpdate.run({ id: first.id, isActive: true }, t.ctx);

    // an install already above the ceiling keeps what it has — only growth is refused
    process.env.PRINA_MAX_USERS = "1";
    expect(await activeUserCount(t.db)).toBeGreaterThan(1);
    await userUpdate.run({ id: second.id, name: "Still here" }, t.ctx);
    await expect(make(`seat-e-${stamp()}`)).rejects.toMatchObject({ code: "USER_LIMIT", message: expect.stringContaining("one account") });
    delete process.env.PRINA_MAX_USERS;
  });

  it("values that are not a positive whole number mean no ceiling", () => {
    for (const v of ["", "0", "-2", "abc", "1.5"]) {
      process.env.PRINA_MAX_USERS = v;
      expect(maxUsers()).toBeNull();
    }
    process.env.PRINA_MAX_USERS = "3";
    expect(maxUsers()).toBe(3);
    delete process.env.PRINA_MAX_USERS;
  });

  it("the Users screen can read the seats", async () => {
    process.env.PRINA_MAX_USERS = "7";
    const cookie = await signIn();
    const res = await app.inject({ method: "GET", url: "/api/users/seats", headers: { cookie, "x-prina-workspace": t.workspaceSlug } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ max: 7 });
    expect(res.json().used).toBeGreaterThan(0);
    delete process.env.PRINA_MAX_USERS;
    const none = await app.inject({ method: "GET", url: "/api/users/seats", headers: { cookie, "x-prina-workspace": t.workspaceSlug } });
    expect(none.json().max).toBeNull();
  });
});
