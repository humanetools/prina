/**
 * Workspace export / import (template gallery, IMPL-template-gallery §3-3): a built workspace — schema,
 * markup, menu, entries, an image, a form — copied into a new one, and the copy works on its own.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { assets, contentTypes, entries, entryRelations, taxonomyNodes, workspaces } from "../src/db/schema/index.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { taxonomyCreate, taxonomyNodeCreate } from "../src/modules/taxonomy/commands.js";
import { templateSave } from "../src/modules/template/commands.js";
import { partialSave } from "../src/modules/template/partial-commands.js";
import { assetConfirmUpload, assetRequestUpload } from "../src/modules/asset/commands.js";
import { workspaceCreate, workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { remapBundle, workspaceExport, workspaceImport, type WorkspaceBundle } from "../src/modules/workspace/transfer.js";
import { resetFormRateLimitForTests } from "../src/http/routes/forms.js";
import type { CommandCtx } from "../src/commands/context.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let src: CommandCtx;
let srcSlug: string;
const made: string[] = [];
const OLD_SITE = "https://old-demo.example.test";
const NEW_SITE = "https://new-copy.example.test";
// A 1×1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
let productId = "";
let pageId = "";
let assetId = "";
let nodeId = "";

const slug = (p: string) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });

  // Test files run one after another on one database and each leaves its workspace behind. This file makes
  // several workspaces, and whether it meets the install-wide limit depends on how many files ran before it
  // (the order follows file size) — so make room first: the earlier files are finished.
  const leftovers = await t.db.select({ id: workspaces.id, slug: workspaces.slug }).from(workspaces);
  for (const old of leftovers) {
    if (old.id === t.workspaceId || !old.slug.startsWith("test-")) continue;
    await t.db.delete(workspaces).where(eq(workspaces.id, old.id)).catch(() => {});
  }

  srcSlug = slug("test-gallery");
  const ws = await workspaceCreate.run({ name: "Gallery demo", slug: srcSlug }, t.ctx);
  made.push(ws.id);
  src = { ...t.ctx, workspaceId: ws.id };

  await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: `${OLD_SITE}/`, titleSuffix: " · Demo" }, previewAssets: { type: "x" }, secretThing: "stays" } }, src);
  await taxonomyCreate.run({ uid: "navigation", name: "Navigation" }, src);
  const main = (await taxonomyNodeCreate.run({ taxonomyUid: "navigation", name: "Main", slug: "main" }, src)) as { id: string };
  nodeId = ((await taxonomyNodeCreate.run({ taxonomyUid: "navigation", parentId: main.id, name: "Shop", slug: "shop" }, src)) as { id: string }).id;

  await contentTypeCreate.run({ uid: "product", name: "Product", definition: { displayField: "title", fields: [
    { name: "title", type: "text", required: true },
    { name: "image", type: "media" },
  ] } }, src);
  await componentCreate.run({ uid: "card", name: "Card", definition: { fields: [{ name: "product", type: "relation", target: "product", relationKind: "manyToOne" }] } }, src);
  await contentTypeCreate.run({ uid: "page", name: "Page", definition: { displayField: "title", fields: [
    { name: "title", type: "text", required: true },
    { name: "featured", type: "relation", target: "product", relationKind: "manyToOne" },
    { name: "cards", type: "component", component: "card", repeatable: true },
    { name: "menu", type: "taxonomy", taxonomy: "navigation", depth: 1 },
    { name: "cta", type: "text" },
  ] } }, src);
  await contentTypeCreate.run({ uid: "contact", name: "Contact", kind: "form", options: { form: { enabled: true, redirectUrl: `${OLD_SITE}/thanks`, allowedOrigins: [OLD_SITE] } }, definition: { displayField: "email", fields: [
    { name: "email", type: "text", format: "email", required: true },
  ] } }, src);

  const req = await assetRequestUpload.run({ filename: "dot.png", mime: "image/png", size: PNG.length, folder: "/site" }, src);
  await t.services.storage.adapter.put(req.asset.storageKey, PNG, "image/png");
  assetId = (await assetConfirmUpload.run({ id: req.asset.id }, src)).id;

  productId = ((await entryCreate.run({ typeUid: "product", values: { title: "Bowl", image: assetId } }, src)) as { entry: { id: string } }).entry.id;
  await publishEntry(src, "product", productId);
  pageId = ((await entryCreate.run({ typeUid: "page", values: { title: "Home", featured: productId, cards: [{ product: productId }], menu: main.id, cta: `${OLD_SITE}/shop` } }, src)) as { entry: { id: string } }).entry.id;
  await publishEntry(src, "page", pageId);

  // markup that names an entry by id, as a slot does
  await templateSave.run({ typeUid: "page", liquid: `<main data-slot data-entry="${productId}"><h1>{{ values.title }}</h1><a href="${OLD_SITE}/x">x</a></main>`, css: "main{color:red}" }, src);
  await partialSave.run({ name: "tile", liquid: "<b>{{ values.title }}</b>", css: ".t{}" }, src);
});

afterAll(async () => {
  for (const id of made) await t.db.delete(workspaces).where(eq(workspaces.id, id)).catch(() => {});
  await app.close();
  await t.cleanup();
});

describe("workspace export", () => {
  it("is for instance administrators", async () => {
    const editor = await t.createUserCtx(["admin"]);
    await expect(workspaceExport.run({ slug: srcSlug }, { ...editor.ctx, workspaceId: src.workspaceId })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("carries the build, not the submissions, keys or the old address", async () => {
    // a visitor's submission
    const [contact] = await t.db.select().from(contentTypes).where(and(eq(contentTypes.workspaceId, src.workspaceId), eq(contentTypes.uid, "contact")));
    await t.db.insert(entries).values({ workspaceId: src.workspaceId, contentTypeId: contact!.id, locale: "en", values: { email: "a@b.c" } });

    const b = await workspaceExport.run({ slug: srcSlug }, t.ctx);
    expect(b.format).toBe("prina.workspace/1");
    expect(b.source).toMatchObject({ slug: srcSlug, siteBaseUrl: `${OLD_SITE}/` });
    expect(b.settings).toEqual({ seo: { titleSuffix: " · Demo" }, previewAssets: { type: "x" } });
    expect(b.contentTypes.map((c) => c.uid).sort()).toEqual(["contact", "page", "product"]);
    expect(b.entries).toHaveLength(2);
    expect(b.entries.every((e) => e.contentTypeId !== contact!.id)).toBe(true);
    expect(b.templates).toHaveLength(1);
    expect(b.partials.map((p) => p.name)).toEqual(["tile"]);
    expect(b.taxonomyNodes).toHaveLength(2);
    expect(b.assets).toHaveLength(1);
    expect(String(b.assets[0]!.downloadUrl)).toBeTruthy();
    expect(b.entryRelations.length).toBeGreaterThan(0);
  });
});

describe("workspace import", () => {
  let bundle: WorkspaceBundle;
  let copy: CommandCtx;
  let copySlug: string;
  let out: Awaited<ReturnType<typeof workspaceImport.run>>;

  beforeAll(async () => {
    bundle = await workspaceExport.run({ slug: srcSlug }, t.ctx);
    copySlug = slug("test-copy");
    const ws = await workspaceCreate.run({ name: "Copy", slug: copySlug }, t.ctx);
    made.push(ws.id);
    copy = { ...t.ctx, workspaceId: ws.id };
    out = await workspaceImport.run({ into: copySlug, bundle, siteBaseUrl: `${NEW_SITE}/`, forms: "open" }, t.ctx);
  });

  it("gives every thing a new id and keeps the references between them", async () => {
    const rows = await t.db.select().from(entries).where(eq(entries.workspaceId, copy.workspaceId));
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.id === pageId || r.id === productId)).toBe(false);
    const product = rows.find((r) => (r.values as { title: string }).title === "Bowl")!;
    const page = rows.find((r) => (r.values as { title: string }).title === "Home")!;
    const pv = page.values as Record<string, unknown>;
    expect(pv.featured).toBe(product.id);
    expect(pv.cards).toEqual([{ product: product.id }]);
    const [newAsset] = await t.db.select().from(assets).where(eq(assets.workspaceId, copy.workspaceId));
    expect(newAsset!.id).not.toBe(assetId);
    expect((product.values as { image: string }).image).toBe(newAsset!.id);
    const nodes = await t.db.select().from(taxonomyNodes).where(eq(taxonomyNodes.workspaceId, copy.workspaceId));
    expect(nodes.map((n) => n.id)).not.toContain(nodeId);
    expect(nodes.find((n) => n.slug === "shop")!.parentId).toBe(nodes.find((n) => n.slug === "main")!.id);
    expect(pv.menu).toBe(nodes.find((n) => n.slug === "main")!.id);
    const rels = await t.db.select().from(entryRelations).where(eq(entryRelations.workspaceId, copy.workspaceId));
    expect(rels.every((r) => r.toEntryId === product.id && r.fromEntryId === page.id)).toBe(true);
    // the source is untouched
    expect(await t.db.select().from(entries).where(eq(entries.id, pageId))).toHaveLength(1);
  });

  it("moves the site address: settings, markup, values and the form all point at the new site", async () => {
    const [ws] = await t.db.select().from(workspaces).where(eq(workspaces.id, copy.workspaceId));
    expect(ws!.settings).toMatchObject({ seo: { siteBaseUrl: `${NEW_SITE}/`, titleSuffix: " · Demo" }, previewAssets: { type: "x" } });
    expect((ws!.settings as Record<string, unknown>).secretThing).toBeUndefined();
    const all = JSON.stringify(await t.db.select().from(entries).where(eq(entries.workspaceId, copy.workspaceId)));
    expect(all).toContain(`${NEW_SITE}/shop`);
    expect(all).not.toContain(OLD_SITE);
    const [form] = await t.db.select().from(contentTypes).where(and(eq(contentTypes.workspaceId, copy.workspaceId), eq(contentTypes.uid, "contact")));
    expect((form!.options as { form: unknown }).form).toEqual({ enabled: true, demo: false, redirectUrl: `${NEW_SITE}/thanks`, allowedOrigins: [NEW_SITE] });
  });

  it("hands back an upload address per file; once sent and confirmed, the copy's image is ready", async () => {
    expect(out.counts).toMatchObject({ contentTypes: 3, entries: 2, assets: 1, templates: 1, partials: 1 });
    expect(out.files).toHaveLength(1);
    const f = out.files[0]!;
    expect(f).toMatchObject({ filename: "dot.png", mime: "image/png", size: PNG.length });
    expect(f.upload.method).toBe("PUT");
    const [row] = await t.db.select().from(assets).where(eq(assets.id, f.id));
    expect(row!.status).toBe("uploading");
    await t.services.storage.adapter.put(row!.storageKey, PNG, "image/png");
    const ready = await assetConfirmUpload.run({ id: f.id }, copy);
    expect(ready).toMatchObject({ status: "ready", width: 1, height: 1 });
  });

  it("renders the copy on its own: the template's entry slot names the copy's product", async () => {
    const [page] = (await t.db.select().from(entries).where(eq(entries.workspaceId, copy.workspaceId))).filter((r) => (r.values as { title: string }).title === "Home");
    const [product] = (await t.db.select().from(entries).where(eq(entries.workspaceId, copy.workspaceId))).filter((r) => (r.values as { title: string }).title === "Bowl");
    const res = await app.inject({ method: "GET", url: `/delivery/page/${page!.id}?format=html&embed=1&ws=${copySlug}` });
    expect(res.statusCode).toBe(200);
    const html = JSON.parse(res.body).html as string;
    expect(html).toContain("<h1>Home</h1>");
    expect(html).toContain(`data-entry="${product!.id}"`);
    expect(html).toContain(`${NEW_SITE}/x`);
  });

  it("lays over nothing: a workspace that has content refuses an import", async () => {
    await expect(workspaceImport.run({ into: copySlug, bundle, forms: "keep" }, t.ctx)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("can take the same bundle twice on one install — the ids never meet", async () => {
    const again = slug("test-copy2");
    const ws = await workspaceCreate.run({ name: "Copy 2", slug: again }, t.ctx);
    made.push(ws.id);
    const r = await workspaceImport.run({ into: again, bundle, forms: "demo" }, t.ctx);
    expect(r.counts.entries).toBe(2);
    const [form] = await t.db.select().from(contentTypes).where(and(eq(contentTypes.workspaceId, ws.id), eq(contentTypes.uid, "contact")));
    expect((form!.options as { form: { demo: boolean; enabled: boolean } }).form).toMatchObject({ enabled: true, demo: true });
  });
});

describe("a demo form", () => {
  it("answers the sender, keeps nothing and says it is a demo", async () => {
    resetFormRateLimitForTests();
    const demoSlug = slug("test-demo");
    const ws = await workspaceCreate.run({ name: "Demo", slug: demoSlug }, t.ctx);
    made.push(ws.id);
    const ctx = { ...t.ctx, workspaceId: ws.id };
    await contentTypeCreate.run({ uid: "contact", name: "Contact", kind: "form", options: { form: { enabled: true, demo: true } }, definition: { displayField: "email", fields: [
      { name: "email", type: "text", format: "email", required: true },
    ] } }, ctx);
    const json = await app.inject({ method: "POST", url: `/delivery/forms/contact?ws=${demoSlug}`, payload: { email: "a@b.c" } });
    expect(json.statusCode).toBe(200);
    expect(JSON.parse(json.body)).toMatchObject({ ok: false, demo: true });
    const page = await app.inject({
      method: "POST", url: `/delivery/forms/contact?ws=${demoSlug}`,
      headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "email=a%40b.c",
    });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("demo site");
    const kept = await t.db.select().from(entries).where(eq(entries.workspaceId, ws.id));
    expect(kept).toHaveLength(0);
  });
});

describe("remapBundle", () => {
  it("replaces only ids the bundle defines, wherever they appear", () => {
    const defined = "11111111-1111-4111-8111-111111111111";
    const foreign = "22222222-2222-4222-8222-222222222222";
    const b = {
      format: "prina.workspace/1", coreVersion: "x", exportedAt: "x", source: { slug: "s", name: "s", siteBaseUrl: null },
      locales: [{ code: "en", name: "English", isDefault: true }], settings: {},
      contentTypes: [], contentTypeFolders: [], components: [], componentFolders: [], templates: [{ id: "33333333-3333-4333-8333-333333333333", liquid: `x ${defined} ${foreign}` }],
      partials: [], taxonomies: [], taxonomyNodes: [], entries: [{ id: defined, documentId: "44444444-4444-4444-8444-444444444444", values: { a: defined.toUpperCase() } }],
      entryRelations: [], entryTaxonomyNodes: [], assets: [], assetFolders: [], assetTaxonomyNodes: [],
    } as unknown as WorkspaceBundle;
    const { bundle, idMap } = remapBundle(b, null, null);
    const fresh = idMap.get(defined)!;
    expect(bundle.templates[0]!.liquid).toBe(`x ${fresh} ${foreign}`);
    expect(bundle.entries[0]!.values).toEqual({ a: fresh });
  });
});
