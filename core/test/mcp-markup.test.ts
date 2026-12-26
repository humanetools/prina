/**
 * Markup over the management MCP: the three files of a render unit (template.liquid · style.css · script.js)
 * for a content type's template and for partials — a component's markup being the partial named by its uid.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { DefaultRole, McpPlane } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate, componentList } from "../src/modules/content-type/component-commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
const id: Record<string, string> = {};

function parseBody(body: string): { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } } {
  if (body.trimStart().startsWith("{")) return JSON.parse(body);
  const data = body.split("\n").filter((l) => l.startsWith("data: ")).at(-1);
  return data ? JSON.parse(data.slice(6)) : {};
}
class McpClient {
  sessionId: string | undefined;
  private nextId = 1;
  constructor(private bearer: string) {}
  async rpc(method: string, params: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: "POST",
      url: `/mcp/${McpPlane.Management}`,
      headers: { authorization: `Bearer ${this.bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}) },
      payload: { jsonrpc: "2.0", id: this.nextId++, method, params },
    });
    if (res.headers["mcp-session-id"]) this.sessionId = res.headers["mcp-session-id"] as string;
    return res;
  }
  async init() {
    await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    return this;
  }
  async tools() {
    return (parseBody((await this.rpc("tools/list")).body).result?.tools ?? []).map((x) => x.name);
  }
  async call(name: string, args: Record<string, unknown>) {
    const parsed = parseBody((await this.rpc("tools/call", { name, arguments: args })).body);
    const text = parsed.result?.content?.[0]?.text ?? "";
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { text, json: json as Record<string, unknown> | null, isError: parsed.result?.isError === true };
  }
}
let admin: McpClient;
let editor: McpClient;
let publisher: McpClient;

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
  admin = await new McpClient((await mcpTokenCreate.run({ name: "markup-admin", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin) }, t.ctx)).token).init();
  editor = await new McpClient((await mcpTokenCreate.run({ name: "markup-editor", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Editor) }, t.ctx)).token).init();
  publisher = await new McpClient((await mcpTokenCreate.run({ name: "markup-publisher", plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Publisher) }, t.ctx)).token).init();
  await componentCreate.run({ uid: "mk.card", name: "Card", definition: { fields: [{ name: "title", type: "text" }] } }, t.ctx);
  await contentTypeCreate.run({ uid: "mk_page", name: "Page", definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "cards", type: "component", component: "mk.card", repeatable: true }] } }, t.ctx);
  id.entry = (await entryCreate.run({ typeUid: "mk_page", values: { title: "Hello <world>", cards: [{ title: "One" }, { title: "Two" }] } }, t.ctx)).entry.id;
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("script_check (84-IMPL)", () => {
  it("sorts what a script uses, without saving", async () => {
    expect(await admin.tools()).toContain("script_check");
    const v = (await admin.call("script_check", { js: "document.getElementById('x'); eval('1')", partial: "mk.card" })).json;
    expect(v).toMatchObject({ unit: "partial:mk.card", needs: ["page.query"], mode: "off" });
    expect(v?.forbidden).toEqual([expect.objectContaining({ rule: "dynamic-code", line: 1 })]);
  });
});

describe("the tools are there", () => {
  it("template_* and partial_* are listed", async () => {
    const names = await admin.tools();
    for (const n of ["template_get", "template_save", "template_activate", "template_preview", "partial_list", "partial_get", "partial_save", "partial_activate", "partial_render", "partial_delete"]) {
      expect(names, n).toContain(n);
    }
  });
});

describe("a content type's template", () => {
  it("starts empty; a draft can be tried before anything is saved", async () => {
    expect((await admin.call("template_get", { uid: "mk_page" })).json).toMatchObject({ current: null, versions: [] });
    const tried = await admin.call("template_preview", { uid: "mk_page", entryId: id.entry, liquid: "<h1>{{ values.title }}</h1>", css: "h1 { color: red }" });
    expect(tried.isError, tried.text).toBe(false);
    // a value is text: it is escaped on the way out, with or without `| escape`
    expect(tried.text).toContain("<h1>Hello &lt;world&gt;</h1>");
    expect((await admin.call("template_get", { uid: "mk_page" })).json).toMatchObject({ current: null }); // nothing was saved
  });

  it("saving writes all three files as a new live version; an earlier one can be made live again", async () => {
    const v1 = await admin.call("template_save", { uid: "mk_page", liquid: "<h1>{{ values.title }}</h1>", css: "h1 { color: red }", js: "console.log('v1')" });
    expect(v1.json, v1.text).toMatchObject({ version: 1, isCurrent: true, liquid: "<h1>{{ values.title }}</h1>", css: "h1 { color: red }", js: "console.log('v1')" });
    // script omitted → the current script stays
    const v2 = await admin.call("template_save", { uid: "mk_page", liquid: "<h2>{{ values.title }}</h2>", css: "h2 { color: blue }" });
    expect(v2.json).toMatchObject({ version: 2, js: "console.log('v1')" });
    const got = (await admin.call("template_get", { uid: "mk_page" })).json as { current: { version: number; liquid: string }; versions: unknown[] };
    expect(got.current).toMatchObject({ version: 2, liquid: "<h2>{{ values.title }}</h2>" });
    expect(got.versions).toHaveLength(2);
    await admin.call("template_activate", { uid: "mk_page", version: 1 });
    expect(((await admin.call("template_get", { uid: "mk_page" })).json as { current: { version: number } }).current.version).toBe(1);
    expect((await admin.call("template_preview", { uid: "mk_page", entryId: id.entry })).text).toContain("<h1>Hello &lt;world&gt;</h1>");
  });

  it("by role: an editor writes liquid and css but not the script; a publisher writes nothing", async () => {
    // (the type is back on version 1: a save after going back takes the next free number, 3 — not a clash with 2)
    const byEditor = await editor.call("template_save", { uid: "mk_page", liquid: "<h3>{{ values.title }}</h3>", css: "h3 { margin: 0 }" });
    expect(byEditor.json, byEditor.text).toMatchObject({ version: 3, isCurrent: true, js: "console.log('v1')" });
    const script = await editor.call("template_save", { uid: "mk_page", liquid: "<h3>{{ values.title }}</h3>", css: "", js: "alert(1)" });
    expect(script.isError).toBe(true);
    const byPublisher = await publisher.call("template_save", { uid: "mk_page", liquid: "<p>x</p>", css: "" });
    expect(byPublisher.isError).toBe(true);
    // reading is open to all three
    expect(((await publisher.call("template_get", { uid: "mk_page" })).json as { current: { version: number } }).current.version).toBe(3);
  });
});

describe("partials — and a component's markup", () => {
  it("a shared partial is written, rendered with values, and included by a template", async () => {
    const saved = await admin.call("partial_save", { name: "site.footer", liquid: "<footer>{{ blk.note }}</footer>", css: "footer { margin: 0 }" });
    expect(saved.json, saved.text).toMatchObject({ name: "site.footer", version: 1, component: null });
    expect((await admin.call("partial_render", { name: "site.footer", values: { note: "© Acme" } })).text).toContain("<footer>© Acme</footer>");
    expect(((await admin.call("partial_list", {})).json as unknown as Array<{ name: string }>).map((p) => p.name)).toContain("site.footer");
    const withFooter = await admin.call("template_save", { uid: "mk_page", liquid: "<h1>{{ values.title }}</h1>{% render 'site.footer' with values as blk %}", css: "" });
    expect(withFooter.isError, withFooter.text).toBe(false);
    expect(withFooter.json).toMatchObject({ version: 4, isCurrent: true });
    expect((await admin.call("template_preview", { uid: "mk_page", entryId: id.entry })).text).toContain("<footer></footer>");
  });

  it("writing a partial under a component's uid gives the component its markup and switches it on", async () => {
    const before = (await componentList.run({}, t.ctx)).find((c: { uid: string }) => c.uid === "mk.card") as { options?: { markup?: boolean } | null };
    expect(before.options?.markup).not.toBe(true);
    // not saved yet: markup can still be tried by passing it
    expect((await admin.call("partial_render", { name: "mk.card", liquid: "<li>{{ blk.title }}</li>", values: { title: "Try" } })).text).toContain("<li>Try</li>");
    expect((await admin.call("partial_render", { name: "mk.card", values: { title: "Try" } })).isError).toBe(true);

    const saved = await admin.call("partial_save", { name: "mk.card", liquid: "<li>{{ blk.title }}</li>", css: "li { list-style: none }", js: "/* card */" });
    expect(saved.json, saved.text).toMatchObject({ name: "mk.card", version: 1, component: "mk.card", componentMarkupSwitchedOn: true });
    const after = (await componentList.run({}, t.ctx)).find((c: { uid: string }) => c.uid === "mk.card") as { options?: { markup?: boolean } | null };
    expect(after.options?.markup).toBe(true);
    const got = (await admin.call("partial_get", { name: "mk.card" })).json as { current: { liquid: string; css: string; js: string } };
    expect(got.current).toMatchObject({ liquid: "<li>{{ blk.title }}</li>", css: "li { list-style: none }", js: "/* card */" });
    // a second save does not report switching again; css and js omitted keep their content
    const again = await admin.call("partial_save", { name: "mk.card", liquid: "<li class=\"card\">{{ blk.title }}</li>" });
    expect(again.json).toMatchObject({ version: 2, css: "li { list-style: none }", js: "/* card */" });
    expect(again.json).not.toHaveProperty("componentMarkupSwitchedOn");
  });

  it("an earlier version can be made live again; a partial can be deleted", async () => {
    await admin.call("partial_activate", { name: "mk.card", version: 1 });
    expect(((await admin.call("partial_get", { name: "mk.card" })).json as { current: { version: number } }).current.version).toBe(1);
    // saving after going back takes the next free number
    expect((await admin.call("partial_save", { name: "mk.card", liquid: "<li>{{ blk.title }}</li>" })).json).toMatchObject({ version: 3 });
    expect((await admin.call("partial_delete", { name: "site.footer" })).json).toMatchObject({ name: "site.footer", deleted: 1 });
    expect((await admin.call("partial_get", { name: "site.footer" })).isError).toBe(true);
  });

  it("component_update can switch a component's markup off and on", async () => {
    await admin.call("component_update", { uid: "mk.card", options: { markup: false } });
    expect(((await componentList.run({}, t.ctx)).find((c: { uid: string }) => c.uid === "mk.card") as { options?: { markup?: boolean } }).options?.markup).toBe(false);
  });
});
