/**
 * MCP sessions do not pile up (65-IMPL): an idle session is closed, the number of sessions is capped,
 * and a client holding a closed session id is told to start over (404), as after a restart.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { DefaultRole, McpPlane } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { SessionStore, type SessionLimits } from "../src/http/mcp-sessions.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import { setupTestContext, type TestContext } from "./helpers.js";

describe("SessionStore", () => {
  const limits: SessionLimits = { idleMs: 1_000, maxPerToken: 3, maxTotal: 5 };
  const make = (over: Partial<SessionLimits> = {}) => {
    const dropped: string[] = [];
    const store = new SessionStore<string>({ ...limits, ...over }, (_v, id) => dropped.push(id));
    return { store, dropped };
  };

  it("closes a session idle past the limit, and leaves one that was used", () => {
    const { store, dropped } = make();
    store.add("a", "tok", "A", 0);
    store.add("b", "tok", "B", 0);
    expect(store.use("b", "tok", 800)).toBe("B");
    expect(store.sweep(1_500)).toBe(1);
    expect(dropped).toEqual(["a"]);
    expect(store.use("b", "tok", 1_600)).toBe("B");
    expect(store.size).toBe(1);
  });

  it("never counts a session with a request or stream in flight as idle", () => {
    const { store, dropped } = make();
    store.add("a", "tok", "A", 0);
    const release = store.hold("a");
    expect(store.sweep(60_000)).toBe(0);
    release();
    release(); // releasing twice counts once
    expect(store.sweep(Date.now() + 60_000)).toBe(1);
    expect(dropped).toEqual(["a"]);
  });

  it("answers a session past the limit as unknown even before the sweep ran", () => {
    const { store, dropped } = make();
    store.add("a", "tok", "A", 0);
    expect(store.use("a", "tok", 5_000)).toBeUndefined();
    expect(dropped).toEqual(["a"]);
  });

  it("does not hand a session to another token", () => {
    const { store } = make();
    store.add("a", "tok", "A", 0);
    expect(store.use("a", "other", 1)).toBeUndefined();
    expect(store.use("a", "tok", 1)).toBe("A");
  });

  it("caps the sessions of one token — the one idle the longest goes, one in use goes last", () => {
    const { store, dropped } = make();
    store.add("a", "tok", "A", 0);
    store.add("b", "tok", "B", 10);
    store.add("c", "tok", "C", 20);
    store.hold("a"); // the oldest, but in use
    store.add("d", "tok", "D", 30);
    expect(dropped).toEqual(["b"]);
    store.add("x", "other", "X", 40); // another token is not affected by this token's cap
    expect(store.size).toBe(4);
  });

  it("caps the sessions overall", () => {
    const { store, dropped } = make({ maxPerToken: 100, maxTotal: 3 });
    for (const [i, id] of ["a", "b", "c", "d", "e"].entries()) store.add(id, `tok-${i}`, id.toUpperCase(), i);
    expect(dropped).toEqual(["a", "b"]);
    expect(store.size).toBe(3);
  });

  it("forgets a session that closed by itself without closing it again", () => {
    const { store, dropped } = make();
    store.add("a", "tok", "A", 0);
    store.forget("a");
    expect(store.size).toBe(0);
    expect(dropped).toEqual([]);
  });
});

describe("the MCP endpoint", () => {
  let t: TestContext;
  let bearer: string;
  const apps: FastifyInstance[] = [];

  const initPayload = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  };
  const listPayload = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

  function appWith(limits: Partial<SessionLimits>): FastifyInstance {
    const { db } = createDb(process.env.TEST_DATABASE_URL!);
    const app = buildApp({
      env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" },
      db,
      services: t.services,
      mcpSessionLimits: limits,
    });
    apps.push(app);
    return app;
  }
  const post = (app: FastifyInstance, payload: Record<string, unknown>, sessionId?: string) =>
    app.inject({
      method: "POST",
      url: `/mcp/${McpPlane.Management}`,
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      payload,
    });
  const open = async (app: FastifyInstance): Promise<string> => {
    const res = await post(app, initPayload);
    expect(res.statusCode).toBe(200);
    return res.headers["mcp-session-id"] as string;
  };

  beforeAll(async () => {
    t = await setupTestContext();
    const issued = await mcpTokenCreate.run(
      { name: "session-limits", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin) },
      t.ctx,
    );
    bearer = issued.token;
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await t.cleanup();
  });

  it("closes the session idle the longest when a token opens more than its share", async () => {
    const app = appWith({ maxPerToken: 2 });
    const first = await open(app);
    const second = await open(app);
    expect((await post(app, listPayload, first)).statusCode).toBe(200); // first is now the fresher one
    const third = await open(app);
    expect((await post(app, listPayload, second)).statusCode).toBe(404);
    expect((await post(app, listPayload, first)).statusCode).toBe(200);
    expect((await post(app, listPayload, third)).statusCode).toBe(200);
  });

  it("answers an idle session as unknown, and the client starts a new one", async () => {
    const app = appWith({ idleMs: 30 });
    const sid = await open(app);
    // a finished request no longer holds the session — it is idle again from then on
    expect((await post(app, listPayload, sid)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect((await post(app, listPayload, sid)).statusCode).toBe(404);
    const again = await open(app);
    expect(again).not.toBe(sid);
    expect((await post(app, listPayload, again)).statusCode).toBe(200);
  });
});
