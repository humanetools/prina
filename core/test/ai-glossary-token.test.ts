/**
 * The translation glossary over REST with an access token: an outside system keeps the workspace
 * glossary in step with its own term list. Reached only with the opt-in `ai` scope (or the AI grant).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ApiGrantItem, ApiGrantLevel, ApiScope, ApiScopeLevel, DefaultRole, McpPlane, type ApiGrant, type ApiScopes } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { localeCreate } from "../src/modules/locale/commands.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import { requiredGrantFor } from "../src/http/api-grants.js";
import { requiredScopeFor } from "../src/http/api-scopes.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let n = 0;

const withScopes = async (scopes: ApiScopes) =>
  (await mcpTokenCreate.run({ name: `gl-${++n}-${Date.now().toString(36)}`, plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin), scopes }, t.ctx)).token;
const withGrants = async (grants: ApiGrant[]) =>
  (await mcpTokenCreate.run({ name: `glg-${++n}-${Date.now().toString(36)}`, plane: McpPlane.Management, grants }, t.ctx)).token;
const rest = (method: "GET" | "POST" | "PUT", url: string, bearer: string, body?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, ...(body !== undefined ? { payload: body as object } : {}) });

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" } as Parameters<typeof buildApp>[0]["env"],
    db,
    services: t.services,
  });
  await app.ready();
  await localeCreate.run({ code: "en", name: "English" }, t.ctx);
  await localeCreate.run({ code: "de", name: "German" }, t.ctx);
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("the glossary with an access token", () => {
  it("belongs to the opt-in AI surface; reading a spreadsheet counts as a read", () => {
    expect(requiredScopeFor("GET", "/api/ai/glossary")).toEqual({ scope: ApiScope.Ai, level: ApiScopeLevel.Read });
    expect(requiredScopeFor("PUT", "/api/ai/glossary")).toEqual({ scope: ApiScope.Ai, level: ApiScopeLevel.Edit });
    expect(requiredScopeFor("POST", "/api/ai/glossary/parse")).toEqual({ scope: ApiScope.Ai, level: ApiScopeLevel.Read });
    expect(requiredGrantFor("PUT", "/api/ai/glossary")).toMatchObject({ item: ApiGrantItem.AiSettings, level: ApiGrantLevel.Edit });
    expect(requiredGrantFor("GET", "/api/ai/glossary/export")).toMatchObject({ item: ApiGrantItem.AiSettings, level: ApiGrantLevel.Read });
  });

  it("is replaced whole by a token with the AI scope, and read back in order", async () => {
    const token = await withScopes({ [ApiScope.Ai]: ApiScopeLevel.Edit });
    const put = await rest("PUT", "/api/ai/glossary", token, {
      rows: [
        { terms: { en: "Area Scan Camera", de: "Flächenkamera" } },
        // kept as it is in German: the same wording on both sides
        { terms: { en: "Hikrobot", de: "Hikrobot" } },
        // a locale the workspace does not have is dropped; a row left empty goes with it
        { terms: { fr: "Caméra" } },
      ],
    });
    expect(put.statusCode).toBe(200);
    const got = await rest("GET", "/api/ai/glossary", token);
    expect(got.statusCode).toBe(200);
    const body = got.json() as { locales: Array<{ code: string }>; rows: Array<{ id: string; terms: Record<string, string> }> };
    expect(body.locales.map((l) => l.code)).toEqual(expect.arrayContaining(["en", "de"]));
    expect(body.rows.map((r) => r.terms)).toEqual([
      { en: "Area Scan Camera", de: "Flächenkamera" },
      { en: "Hikrobot", de: "Hikrobot" },
    ]);

    // the next PUT is the whole glossary again — what is not sent is gone
    const again = await rest("PUT", "/api/ai/glossary", token, { rows: [{ id: body.rows[1]!.id, terms: { en: "Hikrobot", de: "Hikrobot" } }] });
    expect((again.json() as { rows: Array<{ id: string }> }).rows.map((r) => r.id)).toEqual([body.rows[1]!.id]);
  });

  it("is closed to a token without the AI scope, and read-only to one that may only read it", async () => {
    const content = await withScopes({ [ApiScope.Content]: ApiScopeLevel.Edit });
    expect((await rest("GET", "/api/ai/glossary", content)).statusCode).toBe(403);
    expect((await rest("PUT", "/api/ai/glossary", content, { rows: [] })).statusCode).toBe(403);

    const reader = await withScopes({ [ApiScope.Ai]: ApiScopeLevel.Read });
    expect((await rest("GET", "/api/ai/glossary", reader)).statusCode).toBe(200);
    expect((await rest("PUT", "/api/ai/glossary", reader, { rows: [] })).json().error.code).toBe("SCOPE_DENIED");
  });

  it("opens with the AI grant of a custom token as well", async () => {
    const granted = await withGrants([{ item: ApiGrantItem.AiSettings, level: ApiGrantLevel.Edit }]);
    expect((await rest("PUT", "/api/ai/glossary", granted, { rows: [{ terms: { en: "Line Scan Camera", de: "Zeilenkamera" } }] })).statusCode).toBe(200);
    const others = Object.values(ApiGrantItem).filter((item) => item !== ApiGrantItem.AiSettings).map((item) => ({ item, level: ApiGrantLevel.Edit }));
    expect((await rest("GET", "/api/ai/glossary", await withGrants(others))).statusCode).toBe(403);
  });

  it("is in the API document with what a token needs", async () => {
    const doc = (await app.inject({ method: "GET", url: "/openapi.json", headers: { "x-prina-workspace": t.workspaceSlug, "x-prina-actor": `human:${t.userId}` } })).json() as {
      paths: Record<string, Record<string, { "x-prina-access": { scope: { resource: string; level: string } | null } }>>;
    };
    expect(doc.paths["/api/ai/glossary"]!.get!["x-prina-access"].scope).toEqual({ resource: "ai", level: "read" });
    expect(doc.paths["/api/ai/glossary"]!.put!["x-prina-access"].scope).toEqual({ resource: "ai", level: "edit" });
    expect(doc.paths["/api/ai/glossary/parse"]!.post!["x-prina-access"].scope).toEqual({ resource: "ai", level: "read" });
  });
});
