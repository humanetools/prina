/**
 * A list drawn by Prina (74-IMPL) — GET /delivery/<type>?format=html[&partial=<name>]. Each item is
 * rendered through a partial (a card) or the type's own template and the pieces are joined, so a
 * frontend shows lists, cards and a single type's block (a GNB) without drawing anything itself.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { templateSave } from "../src/modules/template/commands.js";
import { partialSave } from "../src/modules/template/partial-commands.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let ws: string;
const ids = { bags: "", home: "", tote: "", mug: "", draft: "" };

const get = (url: string) => app.inject({ method: "GET", url: `${url}${url.includes("?") ? "&" : "?"}ws=${ws}` });
const entry = async (typeUid: string, values: Record<string, unknown>, publish = true) => {
  const { entry } = await entryCreate.run({ typeUid, values }, t.ctx);
  if (publish) await publishEntry(t.ctx, typeUid, entry.id);
  return entry.id;
};

beforeAll(async () => {
  t = await setupTestContext();
  ws = t.workspaceSlug;
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" } as Parameters<typeof buildApp>[0]["env"], db, services: t.services });
  await app.ready();

  await contentTypeCreate.run({
    uid: "lh_category", name: "Category",
    definition: { displayField: "name", fields: [{ name: "name", type: "text" }, { name: "slug", type: "text" }] },
  }, t.ctx);
  await contentTypeCreate.run({
    uid: "lh_product", name: "Product",
    options: { seo: { enabled: true, urlPattern: "/products/{slug}" } },
    definition: {
      displayField: "name",
      fields: [
        { name: "name", type: "text" },
        { name: "slug", type: "text" },
        { name: "price", type: "number" },
        { name: "category", type: "relation", target: "lh_category", relationKind: "manyToOne" },
      ],
    },
  }, t.ctx);
  await contentTypeCreate.run({
    uid: "lh_gnb", name: "GNB", kind: "single",
    definition: { displayField: "logo", fields: [{ name: "logo", type: "text" }] },
  }, t.ctx);

  await partialSave.run({
    name: "lh_card",
    liquid: `<a class="card" href="{{ entry.path }}"><h3>{{ values.name | escape }}</h3><span>{{ values.category.values.name }}</span></a>`,
    css: ".card { display: block }",
  }, t.ctx);
  await templateSave.run({ typeUid: "lh_gnb", liquid: `<nav class="gnb">{{ values.logo | escape }}</nav>`, css: ".gnb { color: navy }" }, t.ctx);

  ids.bags = await entry("lh_category", { name: "Bags", slug: "bags" });
  ids.home = await entry("lh_category", { name: "Home", slug: "home" });
  ids.tote = await entry("lh_product", { name: "Atelier <Tote>", slug: "atelier-tote", price: 2, category: ids.bags });
  ids.mug = await entry("lh_product", { name: "Kiln Mug", slug: "kiln-mug", price: 1, category: ids.home });
  ids.draft = await entry("lh_product", { name: "Not yet", slug: "not-yet", price: 3, category: ids.bags }, false);
  await entry("lh_gnb", { logo: "Common Goods" });
});

afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("GET /delivery/<type>?format=html", () => {
  it("draws each published item through the partial, with its public URL and escaped values", async () => {
    const res = await get("/delivery/lh_product?format=html&partial=lh_card");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    const html = res.body;
    expect(html).toContain(`data-prina-list="lh_product"`);
    expect(html).toContain(`href="/products/atelier-tote"`);
    expect(html).toContain("Atelier &lt;Tote&gt;");
    expect(html).toContain("Kiln Mug");
    expect(html).not.toContain("Not yet");
    // The partial's stylesheet travels once as a version-pinned <link>
    expect(html.match(/partials\/lh_card\/v\d+\/style\.css/g)).toHaveLength(1);
    // Totals still travel in headers
    expect(res.headers["x-total-count"]).toBe("2");
  });

  it("keeps the list parameters — a relation filter picks the cards", async () => {
    const bags = await get(`/delivery/lh_product?format=html&partial=lh_card&filters[category][$eq]=${ids.bags}`);
    expect(bags.body).toContain("Atelier");
    expect(bags.body).not.toContain("Kiln Mug");
  });

  it("populate=1 puts the related entry's values in the scope", async () => {
    const plain = await get("/delivery/lh_product?format=html&partial=lh_card");
    expect(plain.body).not.toMatch(/<span>Bags<\/span>/);
    const populated = await get("/delivery/lh_product?format=html&partial=lh_card&populate=1");
    expect(populated.body).toMatch(/<span>Bags<\/span>/);
    expect(populated.body).toMatch(/<span>Home<\/span>/);
  });

  it("without a partial uses the type's template — a single type's block (GNB) in one call", async () => {
    const res = await get("/delivery/lh_gnb?format=html");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`<nav class="gnb">Common Goods</nav>`);
    expect(res.body).toMatch(/templates\/lh_gnb\/v\d+\/style\.css/);
  });

  it("embed=1 returns the pieces as JSON", async () => {
    const res = await get("/delivery/lh_product?format=html&partial=lh_card&embed=1");
    const body = res.json() as { html: string; css: string };
    expect(body.html).toContain("Kiln Mug");
    expect(body.css).toContain(".card");
  });

  it("an unknown partial or a type with no template is a 404", async () => {
    expect((await get("/delivery/lh_product?format=html&partial=nope")).statusCode).toBe(404);
    expect((await get("/delivery/lh_category?format=html")).statusCode).toBe(404);
  });

  it("JSON stays as it was when format is not html", async () => {
    const res = await get("/delivery/lh_product?populate=1");
    const items = (res.json() as { items: Array<{ values: { category: { id: string } } }> }).items;
    expect(items).toHaveLength(2);
    expect(typeof items[0]!.values.category).toBe("object");
  });
});

describe("images in Prina-drawn HTML get a srcset", () => {
  it("adds srcset and sizes to an image the markup writes with asset_url", async () => {
    const { assets } = await import("../src/db/schema/index.js");
    const [a] = await t.ctx.db
      .insert(assets)
      .values({ workspaceId: t.ctx.workspaceId, filename: "p.jpg", mime: "image/jpeg", size: 1, width: 1200, height: 800, storageKey: "k/lh-photo" })
      .returning({ id: assets.id });
    await contentTypeCreate.run({
      uid: "lh_photo", name: "Photo",
      definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "image", type: "media" }] },
    }, t.ctx);
    await partialSave.run({
      name: "lh_photo_card",
      liquid: `<img src="{{ values.image | asset_url }}" sizes="(min-width: 1024px) 33vw, 100vw" alt="">`,
    }, t.ctx);
    await entry("lh_photo", { title: "P", image: a!.id });
    const res = await get("/delivery/lh_photo?format=html&partial=lh_photo_card");
    expect(res.statusCode).toBe(200);
    const html = res.body;
    expect(html).toContain(`src="/delivery/assets/${a!.id}?w=1600" srcset="/delivery/assets/${a!.id}?w=320 320w`);
    expect(html).toContain(`?w=1280 1200w"`);
    expect(html).toContain('sizes="(min-width: 1024px) 33vw, 100vw"');
  });
});
