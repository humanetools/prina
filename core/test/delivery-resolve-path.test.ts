/**
 * Which entry lives at this path? (71-IMPL-cloud-sites §6-1) — /delivery/resolve finds the published entry
 * a site path belongs to, from the content types' URL patterns. The way back from "entry → its URL".
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { EntryStatus } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { compileUrlPattern, normalizePath } from "../src/modules/delivery/resolve-path.js";
import { issueDraftToken } from "../src/modules/delivery/token.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { entryTransition } from "../src/modules/entry/transition-commands.js";
import { localeCreate } from "../src/modules/locale/commands.js";
import { workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let ws: string;
const ids = { chair: "", chairDe: "", lamp: "", draft: "", sale: "", home: "", note: "" };

const resolve = (path: string, extra = "") => app.inject({ method: "GET", url: `/delivery/resolve?ws=${ws}&path=${encodeURIComponent(path)}${extra}` });
const fields = (...names: string[]) => ({ displayField: names[0]!, fields: names.map((name) => ({ name, type: "text" })) });
const seo = (urlPattern: string) => ({ seo: { enabled: true, urlPattern } });
const entry = async (typeUid: string, locale: string, values: Record<string, unknown>, publish = true) => {
  const { entry } = await entryCreate.run({ typeUid, locale, values }, t.ctx);
  if (publish) await publishEntry(t.ctx, typeUid, entry.id);
  return entry.id;
};

beforeAll(async () => {
  t = await setupTestContext();
  ws = t.workspaceSlug;
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" } as Parameters<typeof buildApp>[0]["env"], db, services: t.services });
  await app.ready();
  await localeCreate.run({ code: "en", name: "English", isDefault: true }, t.ctx);
  await localeCreate.run({ code: "de", name: "German" }, t.ctx);
  await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: "https://www.example.com/" } } }, t.ctx);

  await contentTypeCreate.run({ uid: "rp_product", name: "Product", options: seo("/products/{slug}"), definition: fields("title", "slug") }, t.ctx);
  await contentTypeCreate.run({ uid: "rp_sale", name: "Sale page", kind: "single", options: seo("/products/sale"), definition: fields("title") }, t.ctx);
  await contentTypeCreate.run({ uid: "rp_home", name: "Home", kind: "single", options: seo("/"), definition: fields("title") }, t.ctx);
  await contentTypeCreate.run({ uid: "rp_news", name: "News", options: seo("/{locale}/news/{slug}"), definition: fields("title", "slug") }, t.ctx);
  await contentTypeCreate.run({ uid: "rp_doc", name: "Doc", options: seo("/docs/{id}"), definition: fields("title") }, t.ctx);
  // SEO off: its entries have no place on the site
  await contentTypeCreate.run({ uid: "rp_note", name: "Note", options: { seo: { enabled: false, urlPattern: "/notes/{slug}" } }, definition: fields("title", "slug") }, t.ctx);

  ids.chair = await entry("rp_product", "en", { title: "Blue chair", slug: "blue-chair" });
  ids.chairDe = await entry("rp_product", "de", { title: "Blauer Stuhl", slug: "blue-chair" });
  ids.lamp = await entry("rp_product", "en", { title: "Lamp", slug: "lamp & shade" });
  ids.draft = await entry("rp_product", "en", { title: "Not yet", slug: "not-yet" }, false);
  ids.sale = await entry("rp_sale", "en", { title: "Sale" });
  ids.home = await entry("rp_home", "en", { title: "Home" });
  ids.note = await entry("rp_note", "en", { title: "Note", slug: "a-note" });
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("reading a path", () => {
  it("treats a trailing slash, a query and a fragment as the same place", () => {
    expect(normalizePath("/products/blue-chair/")).toBe("/products/blue-chair");
    expect(normalizePath("/products/blue-chair?utm=1#top")).toBe("/products/blue-chair");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("products")).toBeNull();
    expect(normalizePath("https://evil.example/x")).toBeNull();
    expect(normalizePath("//evil.example/x")).toBeNull();
  });

  it("knows how much of a pattern is fixed text", () => {
    expect(compileUrlPattern("/products/sale").literal).toBeGreaterThan(compileUrlPattern("/products/{slug}").literal);
    expect(compileUrlPattern("/{locale}/news/{slug}").tokens).toEqual(["locale", "slug"]);
    expect(compileUrlPattern("/a.b/{slug}").regex.test("/aXb/x")).toBe(false);
  });
});

describe("/delivery/resolve", () => {
  it("finds the published entry a path belongs to, with its own URL", async () => {
    const res = await resolve("/products/blue-chair");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      type: "rp_product",
      id: ids.chair,
      documentId: expect.any(String),
      locale: "en",
      url: "https://www.example.com/products/blue-chair",
      alternates: [{ locale: "en", url: "https://www.example.com/products/blue-chair" }],
    });
    expect((await resolve("/products/blue-chair/?utm_source=x")).json().id).toBe(ids.chair);
  });

  it("answers in the workspace's default language when the path does not say, and in the one asked for", async () => {
    expect((await resolve("/products/blue-chair")).json().locale).toBe("en");
    expect((await resolve("/products/blue-chair", "&locale=de")).json()).toMatchObject({ id: ids.chairDe, locale: "de" });
    expect((await resolve("/products/lamp", "&locale=de")).statusCode).toBe(404);
  });

  it("lists every published language version of the same document with its URL (alternates)", async () => {
    const { entry: en } = await entryCreate.run({ typeUid: "rp_news", locale: "en", values: { title: "Hello", slug: "hello" } }, t.ctx);
    await publishEntry(t.ctx, "rp_news", en.id);
    const { entry: de } = await entryCreate.run({ typeUid: "rp_news", locale: "de", documentId: en.documentId, values: { title: "Hallo", slug: "hallo" } }, t.ctx);
    await publishEntry(t.ctx, "rp_news", de.id);
    // a draft version is not served, so it is no alternate
    await localeCreate.run({ code: "fr", name: "French" }, t.ctx);
    await entryCreate.run({ typeUid: "rp_news", locale: "fr", documentId: en.documentId, values: { title: "Salut", slug: "salut" } }, t.ctx);
    const body = (await resolve("/de/news/hallo")).json();
    expect(body.id).toBe(de.id);
    expect(body.alternates).toEqual([
      { locale: "de", url: "https://www.example.com/de/news/hallo" },
      { locale: "en", url: "https://www.example.com/en/news/hello" },
    ]);
  });

  it("spells the language the site's way with seo.localePaths — in URLs and when reading a path back", async () => {
    await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: "https://www.example.com/", localePaths: { de: "deu" } } } }, t.ctx);
    try {
      const { entry: en } = await entryCreate.run({ typeUid: "rp_news", locale: "en", values: { title: "Map", slug: "map" } }, t.ctx);
      await publishEntry(t.ctx, "rp_news", en.id);
      const { entry: de } = await entryCreate.run({ typeUid: "rp_news", locale: "de", documentId: en.documentId, values: { title: "Karte", slug: "karte" } }, t.ctx);
      await publishEntry(t.ctx, "rp_news", de.id);
      const body = (await resolve("/deu/news/karte")).json();
      expect(body).toMatchObject({ id: de.id, locale: "de", url: "https://www.example.com/deu/news/karte" });
      expect(body.alternates).toContainEqual({ locale: "de", url: "https://www.example.com/deu/news/karte" });
      expect(body.alternates).toContainEqual({ locale: "en", url: "https://www.example.com/en/news/map" });
    } finally {
      await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: "https://www.example.com/" } } }, t.ctx);
    }
  });

  it("reads the language from the path when the pattern has it", async () => {
    const en = await entry("rp_news", "en", { title: "Launch", slug: "launch" });
    const de = await entry("rp_news", "de", { title: "Start", slug: "launch" });
    expect((await resolve("/en/news/launch")).json().id).toBe(en);
    expect((await resolve("/de/news/launch")).json().id).toBe(de);
    expect((await resolve("/fr/news/launch")).statusCode).toBe(404);
  });

  it("the more specific pattern wins, and the home page is a path like any other", async () => {
    expect((await resolve("/products/sale")).json()).toMatchObject({ type: "rp_sale", id: ids.sale });
    expect((await resolve("/")).json()).toMatchObject({ type: "rp_home", id: ids.home, url: "https://www.example.com/" });
  });

  it("matches a value that was encoded into the path", async () => {
    expect((await resolve("/products/lamp%20%26%20shade")).json().id).toBe(ids.lamp);
  });

  it("finds an entry by its id when the pattern uses it — and nothing for an id that is not one", async () => {
    const doc = await entry("rp_doc", "en", { title: "Guide" });
    expect((await resolve(`/docs/${doc}`)).json()).toMatchObject({ type: "rp_doc", id: doc });
    expect((await resolve("/docs/not-an-id")).statusCode).toBe(404);
  });

  it("does not find drafts, unpublished entries or types without SEO — a draft token shows drafts", async () => {
    expect((await resolve("/products/not-yet")).statusCode).toBe(404);
    expect((await resolve("/notes/a-note")).statusCode).toBe(404);
    expect((await resolve("/nowhere/at-all")).statusCode).toBe(404);

    const { token } = await issueDraftToken(t.ctx.db, ws, 1);
    expect((await resolve("/products/not-yet", `&draft=${token}`)).json().id).toBe(ids.draft);

    const gone = await entry("rp_product", "en", { title: "Gone", slug: "gone" });
    expect((await resolve("/products/gone")).statusCode).toBe(200);
    await entryTransition.run({ typeUid: "rp_product", id: gone, to: EntryStatus.Draft }, t.ctx);
    expect((await resolve("/products/gone")).statusCode).toBe(404);
  });

  it("follows the pattern when it changes", async () => {
    await contentTypeUpdate.run({ uid: "rp_product", options: seo("/shop/{slug}") }, t.ctx);
    expect((await resolve("/shop/blue-chair")).json()).toMatchObject({ id: ids.chair, url: "https://www.example.com/shop/blue-chair" });
    // "/products/sale" is still the sale page; the old product paths are gone
    expect((await resolve("/products/blue-chair")).statusCode).toBe(404);
    await contentTypeUpdate.run({ uid: "rp_product", options: seo("/products/{slug}") }, t.ctx);
  });

  it("refuses what is not a path", async () => {
    expect((await resolve("products/blue-chair")).statusCode).toBe(422);
    expect((await app.inject({ method: "GET", url: `/delivery/resolve?ws=${ws}` })).statusCode).toBe(422);
  });

  it("is not mistaken for a content type called 'resolve'", async () => {
    const res = await app.inject({ method: "GET", url: `/delivery/resolve?ws=${ws}&path=/` });
    expect(res.json()).toMatchObject({ type: "rp_home" });
  });
});
