/**
 * Private workspaces (57-IMPL) — the part core enforces on its own: a workspace marked private has no
 * public delivery plane, with or without the edition that offers another way to read it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { McpPlane } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import { workspaceUpdate, workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { workspaceKindOf } from "../src/modules/workspace/privacy.js";
import { publicSurfaceWorkspace } from "../src/modules/workspace/privacy.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
const get = (url: string) => app.inject({ method: "GET", url: `${url}${url.includes("?") ? "&" : "?"}ws=${t.workspaceSlug}` });

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
  await contentTypeCreate.run({ uid: "pv_note", name: "Note", definition: { fields: [{ name: "title", type: "text", required: true }], displayField: "title" } }, t.ctx);
  const { entry } = await entryCreate.run({ typeUid: "pv_note", values: { title: "Internal note" } }, t.ctx);
  await publishEntry(t.ctx, "pv_note", entry.id);
});
afterAll(async () => {
  await workspaceUpdateSettings.run({ settings: { knowledge: { private: false } } }, t.ctx);
  await app.close();
  await t.cleanup();
});

describe("private workspace", () => {
  it("recognises the public surfaces and the workspace they are asked for", () => {
    expect(publicSurfaceWorkspace("/delivery/pv_note?ws=acme")).toBe("acme");
    expect(publicSurfaceWorkspace("/delivery/graphql")).toBe("default");
    expect(publicSurfaceWorkspace("/chat?ws=acme")).toBe("acme");
    // the endpoints a chat widget calls decide for themselves (a key pins its own workspace)
    expect(publicSurfaceWorkspace("/chatbot.js?ws=acme")).toBeNull();
    expect(publicSurfaceWorkspace("/chat-frame?key=x&ws=acme")).toBeNull();
    expect(publicSurfaceWorkspace("/delivery/chat?ws=acme")).toBeNull();
    expect(publicSurfaceWorkspace("/delivery/chat/feedback?ws=acme")).toBeNull();
    expect(publicSurfaceWorkspace("/delivery/chatter?ws=acme")).toBe("acme");
    expect(publicSurfaceWorkspace("/flow?ws=acme&x=1")).toBe("acme");
    expect(publicSurfaceWorkspace("/api/content/pv_note?ws=acme")).toBeNull();
    expect(publicSurfaceWorkspace("/deliveryx/pv_note?ws=acme")).toBeNull();
    expect(publicSurfaceWorkspace("/knowledge/retrieve")).toBeNull();
  });

  it("answers 404 on the delivery plane while private, and serves again once opened", async () => {
    expect((await get("/delivery/pv_note")).statusCode).toBe(200);
    await workspaceUpdateSettings.run({ settings: { knowledge: { private: true } } }, t.ctx);
    for (const url of ["/delivery/pv_note", "/delivery/search?q=note", "/delivery/taxonomies", "/delivery/sitemap.xml", "/delivery/graphql?query=%7B__typename%7D"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.body).not.toContain("Internal note");
    }
    // the management plane is untouched
    const session = await t.createSession();
    const managed = await app.inject({ method: "GET", url: "/api/content/pv_note", headers: { cookie: `prina_session=${session}`, "x-prina-workspace": t.workspaceSlug } });
    expect(managed.statusCode, managed.body).toBe(200);
    await workspaceUpdateSettings.run({ settings: { knowledge: { private: false } } }, t.ctx);
    expect((await get("/delivery/pv_note")).statusCode).toBe(200);
  });

  it("keeps what a workspace is for: CMS unless made a knowledge workspace, by an instance administrator", async () => {
    expect(workspaceKindOf({})).toBe("cms");
    expect(workspaceKindOf({ kind: "anything" })).toBe("cms");
    expect(workspaceKindOf({ kind: "knowledge" })).toBe("knowledge");
    // on a CMS workspace a scope is refused before its nodes are even looked up
    await expect(mcpTokenCreate.run({ name: "pv-on-cms", plane: McpPlane.Delivery, knowledgeScope: ["pv_tax:a"] }, t.ctx)).rejects.toThrow(/knowledge workspace/);
    const made = await workspaceUpdate.run({ id: t.workspaceId, kind: "knowledge" }, t.ctx);
    expect(workspaceKindOf(made.settings)).toBe("knowledge");
    // other settings survive the change, and the change survives other settings
    await workspaceUpdateSettings.run({ settings: { currency: "KRW" } }, t.ctx);
    const again = await workspaceUpdate.run({ id: t.workspaceId, name: "Renamed" }, t.ctx);
    expect(again.name).toBe("Renamed");
    expect(again.settings).toMatchObject({ kind: "knowledge", currency: "KRW" });
    await expect(workspaceUpdateSettings.run({ settings: { kind: "cms" } }, t.ctx)).rejects.toThrow(/kind/);
    await expect(workspaceUpdate.run({ id: t.workspaceId }, t.ctx)).rejects.toThrow();
    const editor = await t.createUserCtx(["editor"]);
    await expect(workspaceUpdate.run({ id: t.workspaceId, kind: "cms" }, editor.ctx)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("stores a knowledge scope on delivery tokens only, and only for nodes that exist", async () => {
    await expect(mcpTokenCreate.run({ name: "pv-mgmt", plane: McpPlane.Management, roleId: t.roleId("admin"), knowledgeScope: ["pv_tax:a"] }, t.ctx)).rejects.toThrow(/delivery tokens only/);
    await expect(mcpTokenCreate.run({ name: "pv-missing", plane: McpPlane.Delivery, knowledgeScope: ["pv_tax:a"] }, t.ctx)).rejects.toThrow(/not found/);
    await expect(mcpTokenCreate.run({ name: "pv-malformed", plane: McpPlane.Delivery, knowledgeScope: ["no colon here"] }, t.ctx)).rejects.toThrow();
  });
});
