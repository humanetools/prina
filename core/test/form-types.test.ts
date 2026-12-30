/**
 * Form types (76-IMPL F1) — the kind of type that receives what visitors send.
 *
 * What the kind promises, fixed here:
 *   1. its entries are never published — whatever asks
 *   2. no public surface reads them — a draft token does not change that
 *   3. nothing links to them, so nothing carries them out
 *   4. the kind does not change
 *   5. it is not rendered: no template, no SEO, one language
 *   6. access tokens and agents do not reach its entries; the people handling them do
 *
 * A new public surface belongs in the "no public surface" test below.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ApiGrantItem, ApiGrantLevel, EntryStatus, McpPlane } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate, contentTypeGet, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { contentTypeConvertToForm } from "../src/modules/content-type/convert-to-form.js";
import { entryCreate, entryDelete, entryGet, entryList, entryUpdate } from "../src/modules/entry/commands.js";
import { entryTransition } from "../src/modules/entry/transition-commands.js";
import { entryScheduleSet } from "../src/modules/entry/schedule-commands.js";
import { entrySetSeo } from "../src/modules/entry/seo.js";
import { templateSave } from "../src/modules/template/commands.js";
import { entryAiTranslate } from "../src/modules/ai/translate-commands.js";
import { buildAssistantTools } from "../src/modules/ai/assistant-tools.js";
import { issueDraftToken } from "../src/modules/delivery/token.js";
import { resetGraphqlSchemaCache } from "../src/modules/graphql/execute.js";
import { buildDeliveryTools, buildManagementTools } from "../src/mcp/tools.js";
import { resolveWorkspace } from "../src/modules/delivery/service.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import { localeCreate } from "../src/modules/locale/commands.js";
import { ForbiddenError, ValidationError } from "../src/lib/errors.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

/** A value that appears in one submission and nowhere else — if any public answer contains it, it leaked */
const MARKER = "zebra-marker-7f3a";

let t: TestContext;
let app: FastifyInstance;
let submissionId: string;
let articleId: string;

const formDef = {
  displayField: "name",
  fields: [
    { name: "name", type: "text", required: true },
    { name: "email", type: "text", format: "email" },
    { name: "message", type: "text", multiline: true },
    { name: "topics", type: "enum", options: ["sales", "support"], multiple: true },
    { name: "status", type: "enum", options: ["new", "done"], default: "new", internal: true },
  ],
};
const createForm = (uid: string, definition: unknown, extra: Record<string, unknown> = {}) =>
  contentTypeCreate.run({ uid, name: uid, kind: "form", definition, ...extra } as never, t.ctx);

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" },
    db,
    services: t.services,
  });
  await createForm("contact", formDef);
  await contentTypeCreate.run(
    { uid: "article", name: "Article", definition: { displayField: "title", fields: [{ name: "title", type: "text" }] }, options: { seo: { enabled: true, urlPattern: "/articles/{title}" } } } as never,
    t.ctx,
  );
  const a = await entryCreate.run({ typeUid: "article", values: { title: "public-article" } }, t.ctx);
  articleId = a.entry.id;
  await publishEntry(t.ctx, "article", articleId);
  const s = await entryCreate.run(
    { typeUid: "contact", values: { name: MARKER, email: "visitor@example.com", message: `hello ${MARKER}`, topics: ["sales"] } },
    t.ctx,
  );
  submissionId = s.entry.id;
  resetGraphqlSchemaCache();
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("a form type's definition", () => {
  it("is created with its kind and starts its internal fields at their defaults", async () => {
    const type = await contentTypeGet.run({ uid: "contact" }, t.ctx);
    expect(type.kind).toBe("form");
    const got = await entryGet.run({ typeUid: "contact", id: submissionId }, t.ctx);
    expect(got.entry.status).toBe(EntryStatus.Draft);
    expect(got.entry.values).toMatchObject({ name: MARKER, topics: ["sales"], status: "new" });
  });

  it("takes plain value fields only — nothing that points elsewhere, carries markup, is localized or unique", async () => {
    const refused = async (field: Record<string, unknown>) =>
      expect(createForm(`bad_${field.name}`, { fields: [field] })).rejects.toBeInstanceOf(ValidationError);
    await refused({ name: "body", type: "richtext" });
    await refused({ name: "photo", type: "media" });
    await refused({ name: "ref", type: "relation", target: "article", relationKind: "manyToOne" });
    await refused({ name: "blob", type: "json" });
    await refused({ name: "slug", type: "uid" });
    await refused({ name: "loc", type: "text", localized: true });
    await refused({ name: "uniq", type: "text", unique: true });
    // the same rules hold when the definition is changed later
    await expect(
      contentTypeUpdate.run({ uid: "contact", definition: { fields: [...formDef.fields, { name: "body", type: "richtext" }] } } as never, t.ctx),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("is not rendered: no schema.org type, no SEO options; and `internal` means nothing on another kind", async () => {
    await expect(createForm("bad_ld", formDef, { schemaOrgType: "ContactPage" })).rejects.toBeInstanceOf(ValidationError);
    await expect(createForm("bad_seo", formDef, { options: { seo: { enabled: true, urlPattern: "/c/{name}" } } })).rejects.toBeInstanceOf(ValidationError);
    await expect(contentTypeUpdate.run({ uid: "contact", options: { seo: { enabled: true, urlPattern: "/c/{name}" } } } as never, t.ctx)).rejects.toBeInstanceOf(ValidationError);
    await expect(
      contentTypeCreate.run({ uid: "plain", name: "Plain", definition: { fields: [{ name: "note", type: "text", internal: true }] } } as never, t.ctx),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("is stored as a column, shown as a kind: every answer says `form`, and the column itself is not shown", async () => {
    const one = await contentTypeGet.run({ uid: "contact" }, t.ctx);
    expect(one.kind).toBe("form");
    expect("isForm" in one).toBe(false);
    const res = await app.inject({ method: "GET", url: "/api/content-types", headers: { authorization: `Bearer ${(await mcpTokenCreate.run({ name: "f-schema", plane: McpPlane.Management, grants: [{ item: ApiGrantItem.ContentTypes, level: ApiGrantLevel.Read }] }, t.ctx)).token}` } });
    const listed = (res.json() as Array<{ uid: string; kind: string; isForm?: boolean }>);
    expect(listed.find((x) => x.uid === "contact")).toMatchObject({ kind: "form" });
    expect(listed.find((x) => x.uid === "article")).toMatchObject({ kind: "collection" });
    expect(listed.some((x) => "isForm" in x)).toBe(false);
  });

  it("is not filed in folders", async () => {
    await expect(createForm("filed", formDef, { folder: "/crm" })).rejects.toThrow(/not filed/);
    await expect(contentTypeUpdate.run({ uid: "contact", folder: "/crm" } as never, t.ctx)).rejects.toThrow(/not filed/);
    const tree = await app.inject({ method: "GET", url: "/api/content-types/folder-tree?kind=form", headers: { authorization: `Bearer ${(await mcpTokenCreate.run({ name: "f-tree", plane: McpPlane.Management, grants: [{ item: ApiGrantItem.ContentTypes, level: ApiGrantLevel.Read }] }, t.ctx)).token}` } });
    expect(tree.statusCode).toBe(422);
  });

  it("keeps its kind — an update cannot turn it into a collection", async () => {
    await contentTypeUpdate.run({ uid: "contact", name: "Contact", kind: "collection" } as never, t.ctx);
    expect((await contentTypeGet.run({ uid: "contact" }, t.ctx)).kind).toBe("form");
  });

  it("the names of fixed public routes cannot be taken as a type uid", async () => {
    for (const uid of ["forms", "search", "taxonomies", "resolve", "assets", "graphql"]) {
      await expect(
        contentTypeCreate.run({ uid, name: uid, definition: { fields: [] } } as never, t.ctx),
        uid,
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });
});

describe("nothing links to a form type", () => {
  const rel = { name: "who", type: "relation", target: "contact", relationKind: "manyToOne" };

  it("a relation in a type or a component cannot target it", async () => {
    await expect(
      contentTypeCreate.run({ uid: "linker", name: "Linker", definition: { fields: [rel] } } as never, t.ctx),
    ).rejects.toThrow(/form type/);
    await expect(
      contentTypeUpdate.run({ uid: "article", definition: { displayField: "title", fields: [{ name: "title", type: "text" }, rel] } } as never, t.ctx),
    ).rejects.toThrow(/form type/);
    await expect(
      componentCreate.run({ uid: "blocks.linker", name: "Linker", definition: { fields: [rel] } } as never, t.ctx),
    ).rejects.toThrow(/form type/);
  });

  it("a uid some relation already names cannot become a form type", async () => {
    await contentTypeCreate.run(
      { uid: "early", name: "Early", definition: { fields: [{ name: "to", type: "relation", target: "later_form", relationKind: "manyToOne" }] } } as never,
      t.ctx,
    );
    await expect(createForm("later_form", formDef)).rejects.toThrow(/relation/);
  });
});

describe("a form type's entries are never published", () => {
  it("every transition is refused, whoever asks", async () => {
    for (const to of [EntryStatus.Published, EntryStatus.Review, EntryStatus.Approved]) {
      await expect(entryTransition.run({ typeUid: "contact", id: submissionId, to }, t.ctx), to).rejects.toThrow(/never published/);
    }
    const res = await app.inject({
      method: "POST",
      url: `/api/content/contact/${submissionId}/transition`,
      headers: { authorization: `Bearer ${(await mcpTokenCreate.run({ name: "f-pub", plane: McpPlane.Management, grants: [{ item: ApiGrantItem.Entries, level: ApiGrantLevel.Edit }] }, t.ctx)).token}` },
      payload: { to: "published" },
    });
    expect([403, 422]).toContain(res.statusCode);
    expect((await entryGet.run({ typeUid: "contact", id: submissionId }, t.ctx)).entry.status).toBe(EntryStatus.Draft);
  });

  it("there is nothing to schedule, no SEO, no template, no translation, no second language", async () => {
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    await expect(entryScheduleSet.run({ typeUid: "contact", entryId: submissionId, action: "publish", runAt: soon }, t.ctx)).rejects.toThrow(/form type/);
    await expect(entrySetSeo.run({ typeUid: "contact", id: submissionId, seo: null }, t.ctx)).rejects.toThrow(/form type/);
    await expect(templateSave.run({ typeUid: "contact", liquid: "{{ values.name }}", css: "" }, t.ctx)).rejects.toThrow(/form type/);
    // a locale that is certainly not the workspace's default
    await localeCreate.run({ code: "fr", name: "French" } as never, t.ctx);
    await expect(entryAiTranslate.run({ typeUid: "contact", sourceEntryId: submissionId, targetLocale: "fr" } as never, t.ctx)).rejects.toThrow(/form type/);
    await expect(entryCreate.run({ typeUid: "contact", values: { name: "x" }, locale: "fr" }, t.ctx)).rejects.toThrow(/one language/);
  });
});

describe("no public surface reads a form type's entries", () => {
  it("delivery, GraphQL, search, sitemap, llms.txt, path resolution — with and without a draft token", async () => {
    const { token } = await issueDraftToken(t.ctx.db, t.workspaceSlug, 1);
    const draft = `&draft=${encodeURIComponent(token)}`;
    const ws = `ws=${t.workspaceSlug}`;
    const bodies: string[] = [];
    const get = async (url: string) => {
      const res = await app.inject({ method: "GET", url });
      bodies.push(res.body);
      return res;
    };

    // the type does not exist on the public plane
    for (const extra of ["", draft]) {
      expect((await get(`/delivery/contact?${ws}${extra}`)).statusCode, `list${extra && " (draft token)"}`).toBe(404);
      expect((await get(`/delivery/contact/${submissionId}?${ws}${extra}`)).statusCode, `one${extra && " (draft token)"}`).toBe(404);
      expect((await get(`/delivery/contact/${submissionId}?${ws}&format=html${extra}`)).statusCode).toBe(404);
      expect((await get(`/delivery/contact?${ws}&format=html${extra}`)).statusCode).toBe(404);
    }
    // a public type still answers — the 404s above are about the kind, not a broken setup
    expect((await get(`/delivery/article?${ws}`)).statusCode).toBe(200);

    // GraphQL: not in the schema, not queryable
    const sdl = (await get(`/delivery/graphql/schema?${ws}`)).body;
    expect(sdl).toMatch(/articles\(/);
    expect(sdl).not.toMatch(/contact/i);
    for (const extra of ["", draft]) {
      const res = await app.inject({
        method: "POST",
        url: `/delivery/graphql?${ws}${extra}`,
        payload: { query: `{ contacts { items { name } } }` },
      });
      bodies.push(res.body);
      expect(res.json().data?.contacts ?? null).toBeNull();
    }

    // everything that sweeps across types
    // (search echoes the query back, so its answer is judged by its hits, not by the marker scan)
    for (const extra of ["", draft]) {
      const res = await app.inject({ method: "GET", url: `/delivery/search?${ws}&q=${MARKER}${extra}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().hits).toEqual([]);
      const found = await app.inject({ method: "GET", url: `/delivery/search?${ws}&q=public-article${extra}` });
      expect(found.json().hits.length).toBeGreaterThan(0);
      bodies.push(found.body);
    }
    await get(`/delivery/sitemap.xml?${ws}`);
    await get(`/delivery/llms.txt?${ws}`);
    await get(`/delivery/resolve?${ws}&path=${encodeURIComponent("/contact/first")}`);
    await get(`/delivery/resolve?${ws}&path=${encodeURIComponent("/articles/public-article")}${draft}`);

    expect(bodies.length).toBeGreaterThan(15);
    for (const [i, body] of bodies.entries()) expect(body.includes(MARKER), `answer #${i} contains the submission`).toBe(false);
  });

  it("the delivery MCP tools do not list the type either", async () => {
    const workspace = await resolveWorkspace(t.ctx.db, t.workspaceSlug);
    const set = await buildDeliveryTools(t.ctx.db, t.services, workspace, null);
    const text = JSON.stringify(set.tools);
    expect(text).toMatch(/article/);
    expect(text).not.toMatch(/contact/);
  });
});

describe("who reaches a form type's entries", () => {
  it("the people handling them: list, read, change, delete", async () => {
    const list = await entryList.run({ typeUid: "contact" } as never, t.ctx);
    expect(list.items.map((e) => e.id)).toContain(submissionId);
    const updated = await entryUpdate.run({ typeUid: "contact", id: submissionId, values: { status: "done", name: `${MARKER} (fixed)` } } as never, t.ctx);
    expect(updated.entry.values).toMatchObject({ status: "done", name: `${MARKER} (fixed)` });
    const extra = await entryCreate.run({ typeUid: "contact", values: { name: "to delete" } }, t.ctx);
    await entryDelete.run({ typeUid: "contact", id: extra.entry.id } as never, t.ctx);
  });

  it("not an access token — even one granted every entry", async () => {
    const token = (await mcpTokenCreate.run(
      // every grant there is — except the one made for this
      { name: "f-all-entries", plane: McpPlane.Management, grants: Object.values(ApiGrantItem).filter((item) => item !== ApiGrantItem.Forms).map((item) => ({ item, level: ApiGrantLevel.Edit })) },
      t.ctx,
    )).token;
    const H = { authorization: `Bearer ${token}` };
    const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) =>
      app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
    // the same token reads ordinary content
    expect((await call("GET", "/api/content/article")).statusCode).toBe(200);
    for (const res of [
      await call("GET", "/api/content/contact"),
      await call("GET", `/api/content/contact/${submissionId}`),
      await call("POST", "/api/content/contact", { values: { name: "by token" } }),
      await call("DELETE", `/api/content/contact/${submissionId}`),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.body.includes(MARKER)).toBe(false);
    }
    // the definition is schema, not a submission: a token with the schema grant reads it
    expect((await call("GET", "/api/content-types/contact")).statusCode).toBe(200);
  });

  it("not an agent: MCP has no entry tools for the type, and the commands refuse an AI actor", async () => {
    await expect(entryList.run({ typeUid: "contact" } as never, t.aiCtx)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(entryGet.run({ typeUid: "contact", id: submissionId }, t.aiCtx)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(entryCreate.run({ typeUid: "contact", values: { name: "by agent" } }, t.aiCtx)).rejects.toBeInstanceOf(ForbiddenError);
    // ordinary content stays open to it
    await expect(entryList.run({ typeUid: "article" } as never, t.aiCtx)).resolves.toBeTruthy();
    const set = await buildManagementTools(t.ctx.db, t.services, t.aiCtx);
    const names = set.tools.map((tool) => tool.name).join(" ");
    expect(names).toMatch(/article/);
    expect(names).not.toMatch(/contact/);
  });

  it("a token issued with forms access — and only that — reads them; edit level changes them; a type list narrows it", async () => {
    const issue = async (name: string, grants: Array<{ item: ApiGrantItem; level: ApiGrantLevel; types?: string[] }>) =>
      ({ authorization: `Bearer ${(await mcpTokenCreate.run({ name, plane: McpPlane.Management, grants }, t.ctx)).token}` });
    const read = await issue("f-forms-read", [{ item: ApiGrantItem.Forms, level: ApiGrantLevel.Read }]);
    const edit = await issue("f-forms-edit", [{ item: ApiGrantItem.Forms, level: ApiGrantLevel.Edit }]);
    const other = await issue("f-forms-other", [{ item: ApiGrantItem.Forms, level: ApiGrantLevel.Edit, types: ["some_other_form"] }]);
    const call = (headers: Record<string, string>, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
      app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

    const list = await call(read, "GET", "/api/content/contact");
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items.length).toBeGreaterThan(0);
    expect((await call(read, "GET", `/api/content/contact/${submissionId}`)).statusCode).toBe(200);
    // read is read
    expect((await call(read, "POST", "/api/content/contact", { values: { name: "no" } })).statusCode).toBe(403);
    expect((await call(read, "PUT", `/api/content/contact/${submissionId}`, { values: { status: "new" } })).statusCode).toBe(403);
    // forms access is not content access
    expect((await call(read, "GET", "/api/content/article")).statusCode).toBe(403);
    expect((await call(edit, "POST", "/api/content/article", { values: { title: "no" } })).statusCode).toBe(403);

    const made = await call(edit, "POST", "/api/content/contact", { values: { name: "by integration" } });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().entry.id as string;
    expect((await call(edit, "PUT", `/api/content/contact/${id}`, { values: { status: "done" } })).statusCode).toBe(200);
    // still never published — forms access does not change what the kind is
    expect([403, 422]).toContain((await call(edit, "POST", `/api/content/contact/${id}/transition`, { to: "published" })).statusCode);
    expect((await call(edit, "DELETE", `/api/content/contact/${id}`)).statusCode).toBe(200);

    // narrowed to another form type
    expect((await call(other, "GET", "/api/content/contact")).statusCode).toBe(403);
  });

  it("role tokens and MCP: the opt-in forms scope opens it, the content scope does not", async () => {
    const roleToken = async (name: string, scopes: Record<string, string>) =>
      ({ authorization: `Bearer ${(await mcpTokenCreate.run({ name, plane: McpPlane.Management, roleId: t.roleId("admin"), scopes } as never, t.ctx)).token}` });
    const content = await roleToken("f-role-content", { content: "edit", schema: "edit" });
    const forms = await roleToken("f-role-forms", { forms: "read" });
    expect((await app.inject({ method: "GET", url: "/api/content/contact", headers: content })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/content/article", headers: content })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/content/contact", headers: forms })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/content/contact", headers: forms, payload: { values: { name: "x" } } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/content/article", headers: forms })).statusCode).toBe(403);

    // the same access on an MCP session's actor
    const reader = { ...t.aiCtx, actor: { ...t.aiCtx.actor, forms: { level: "read" as const } } };
    const editor = { ...t.aiCtx, actor: { ...t.aiCtx.actor, forms: { level: "edit" as const } } };
    expect((await entryList.run({ typeUid: "contact" } as never, reader)).items.length).toBeGreaterThan(0);
    await expect(entryCreate.run({ typeUid: "contact", values: { name: "by agent" } }, reader)).rejects.toBeInstanceOf(ForbiddenError);
    const made = await entryCreate.run({ typeUid: "contact", values: { name: "by agent" } }, editor);
    await entryDelete.run({ typeUid: "contact", id: made.entry.id } as never, editor);
    await expect(entryTransition.run({ typeUid: "contact", id: submissionId, to: EntryStatus.Published }, editor)).rejects.toThrow(/never published/);
  });

  it("not the AI assistant: its entry tools refuse the type", async () => {
    const tools = buildAssistantTools();
    for (const name of ["list_entries", "get_entry", "create_entry", "update_entry"]) {
      const tool = tools.find((x) => x.def.name === name)!;
      await expect(tool.run!({ typeUid: "contact", id: submissionId, values: {} }, t.ctx), name).rejects.toThrow(/form type/);
    }
    const list = tools.find((x) => x.def.name === "list_entries")!;
    await expect(list.run!({ typeUid: "article" }, t.ctx)).resolves.toBeTruthy();
  });
});

describe("a collection type that has been receiving submissions becomes a form type — one way", () => {
  const convert = (uid: string, confirm: unknown = true) => contentTypeConvertToForm.run({ uid, confirm } as never, t.ctx);
  const issuesOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "";
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      return [e.message, ...((e.details as { issues?: string[] } | undefined)?.issues ?? [])].join(" | ");
    }
  };

  it("is refused unless the type already looks like a form type, and says everything that is in the way", async () => {
    await contentTypeCreate.run(
      { uid: "old_leads", name: "Old leads", schemaOrgType: "Person", options: { seo: { enabled: true, urlPattern: "/leads/{name}" } }, definition: { displayField: "name", fields: [
        { name: "name", type: "text" }, { name: "body", type: "richtext" }, { name: "code", type: "text", unique: true },
      ] } } as never,
      t.ctx,
    );
    const live = await entryCreate.run({ typeUid: "old_leads", values: { name: "went public" } }, t.ctx);
    await publishEntry(t.ctx, "old_leads", live.entry.id);
    await entryCreate.run({ typeUid: "old_leads", values: { name: "en français" }, locale: "fr" }, t.ctx);
    await contentTypeCreate.run({ uid: "points_at_leads", name: "P", definition: { fields: [{ name: "lead", type: "relation", target: "old_leads", relationKind: "manyToOne" }] } } as never, t.ctx);

    expect(await issuesOf(convert("old_leads", false))).toMatch(/confirm/);
    const why = await issuesOf(convert("old_leads"));
    expect(why).toMatch(/richtext/);
    expect(why).toMatch(/unique/);
    expect(why).toMatch(/relation/);
    expect(why).toMatch(/published/);
    expect(why).toMatch(/another language/);
    expect((await contentTypeGet.run({ uid: "old_leads" }, t.ctx)).kind).toBe("collection");
    await expect(convert("contact")).rejects.toThrow(/already a form type/);
  });

  it("once it does, it is a form type from then on: closed, unpublishable, gone from the public plane", async () => {
    await contentTypeCreate.run(
      { uid: "chat_leads", name: "Chat leads", schemaOrgType: "Person", options: { seo: { enabled: true, urlPattern: "/x/{name}" } }, folder: "/crm", definition: { displayField: "name", fields: [
        { name: "name", type: "text" }, { name: "email", type: "text" }, { name: "plan", type: "enum", options: ["free", "pro"] },
      ] } } as never,
      t.ctx,
    );
    const kept = await entryCreate.run({ typeUid: "chat_leads", values: { name: "kept lead", email: "k@example.com", plan: "pro" } }, t.ctx);
    resetGraphqlSchemaCache();
    expect((await app.inject({ method: "GET", url: `/delivery/chat_leads?ws=${t.workspaceSlug}` })).statusCode).toBe(200);

    const after = await convert("chat_leads");
    expect(after).toMatchObject({ kind: "form", schemaOrgType: null, folder: "/" });
    expect(after.options).toEqual({ form: { enabled: false } });
    // its entries are still there, for the people handling them
    expect((await entryGet.run({ typeUid: "chat_leads", id: kept.entry.id }, t.ctx)).entry.values).toMatchObject({ name: "kept lead", plan: "pro" });
    // and nowhere else
    expect((await app.inject({ method: "GET", url: `/delivery/chat_leads?ws=${t.workspaceSlug}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/delivery/graphql/schema?ws=${t.workspaceSlug}` })).body).not.toMatch(/chatLeads|chat_leads/i);
    expect((await app.inject({ method: "POST", url: `/delivery/forms/chat_leads?ws=${t.workspaceSlug}`, payload: { name: "x" } })).statusCode).toBe(404); // closed until opened
    await expect(entryTransition.run({ typeUid: "chat_leads", id: kept.entry.id, to: EntryStatus.Published }, t.ctx)).rejects.toThrow(/never published/);
    await expect(entryList.run({ typeUid: "chat_leads" } as never, t.aiCtx)).rejects.toBeInstanceOf(ForbiddenError);
    // there is no way back
    await contentTypeUpdate.run({ uid: "chat_leads", kind: "collection" } as never, t.ctx);
    expect((await contentTypeGet.run({ uid: "chat_leads" }, t.ctx)).kind).toBe("form");
  });

  it("over HTTP it asks for the confirmation too", async () => {
    await contentTypeCreate.run({ uid: "http_leads", name: "H", definition: { fields: [{ name: "name", type: "text" }] } } as never, t.ctx);
    const token = (await mcpTokenCreate.run({ name: "f-convert", plane: McpPlane.Management, grants: [{ item: ApiGrantItem.ContentTypes, level: ApiGrantLevel.Edit }] }, t.ctx)).token;
    const H = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: "POST", url: "/api/content-types/http_leads/convert-to-form", headers: H, payload: {} })).statusCode).toBe(422);
    const ok = await app.inject({ method: "POST", url: "/api/content-types/http_leads/convert-to-form", headers: H, payload: { confirm: true } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().kind).toBe("form");
  });
});

