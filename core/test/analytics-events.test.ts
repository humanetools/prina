/**
 * 83-IMPL — analytics events (GA4 dataLayer): the items of a list, and setting the events over REST / MCP.
 *  - an event can take its items from a relation or a component field of the entry (`itemsFrom`)
 *  - a list of the type (`?format=html`) pushes one item per listed entry
 *  - a click with several items is narrowed to the one that was pressed (`data-ga-item`)
 *  - the events are read and set on their own, without resending the markup
 */
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { templateEventsGet, templateEventsSet, templateGet, templateSave } from "../src/modules/template/commands.js";
import { workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { buildGaListPayloads, buildGaPayloads, validateGa4Config } from "../src/delivery/ga4.js";
import { fragmentRuntime } from "../src/delivery/runtime.js";
import { ValidationError } from "../src/lib/errors.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let pageId: string;
const productIds: string[] = [];

const issuesOf = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
    return "";
  } catch (e) {
    if (e instanceof ValidationError) return JSON.stringify((e.details as { issues?: string[] })?.issues ?? []);
    throw e;
  }
};

const ITEM = { item_id: "sku", item_name: "title", price: "price" };

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
  await workspaceUpdateSettings.run({ settings: { currency: "KRW" } }, t.ctx);
  await contentTypeCreate.run(
    { uid: "product", name: "Product", definition: { fields: [{ name: "title", type: "text", required: true }, { name: "price", type: "number" }, { name: "sku", type: "text" }], displayField: "title" } },
    t.ctx,
  );
  await componentCreate.run({ uid: "shop.line", name: "Line", definition: { fields: [{ name: "code", type: "text" }, { name: "label", type: "text" }, { name: "cost", type: "number" }, { name: "qty", type: "number" }] } }, t.ctx);
  await contentTypeCreate.run(
    {
      uid: "collection_page",
      name: "Collection page",
      definition: {
        fields: [
          { name: "heading", type: "text", required: true },
          { name: "products", type: "relation", target: "product", relationKind: "manyToMany" },
          { name: "lines", type: "component", component: "shop.line", repeatable: true },
        ],
        displayField: "heading",
      },
    },
    t.ctx,
  );
  for (const [title, price, sku] of [["Lamp", 30000, "L-1"], ["Chair", 120000, "C-7"], ["Desk", 250000, "D-3"]] as const) {
    const p = await entryCreate.run({ typeUid: "product", values: { title, price, sku } }, t.ctx);
    await publishEntry(t.ctx, "product", p.entry.id);
    productIds.push(p.entry.id);
  }
  // a product that is not published never becomes an item
  const draft = await entryCreate.run({ typeUid: "product", values: { title: "Unreleased", price: 1, sku: "X-0" } }, t.ctx);
  const page = await entryCreate.run(
    {
      typeUid: "collection_page",
      values: {
        heading: "Autumn picks",
        products: [...productIds, draft.entry.id],
        lines: [{ code: "B-1", label: "Bundle one", cost: 1000, qty: 2 }, { code: "B-2", label: "Bundle two", cost: 500, qty: 1 }],
      },
    },
    t.ctx,
  );
  pageId = page.entry.id;
  await publishEntry(t.ctx, "collection_page", pageId);
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("items from a field of the entry (itemsFrom)", () => {
  it("a list event without a value passes with itemsFrom; a purchase needs a value field or a price to add up", async () => {
    expect(() => validateGa4Config({ events: [{ event: "view_item_list", itemsFrom: "products", itemMapping: { item_id: "sku" }, params: {} }] }, "KRW")).not.toThrow();
    expect(await issuesOf(() => validateGa4Config({ events: [{ event: "purchase", itemsFrom: "lines", itemMapping: { item_id: "code" }, params: { transaction_id: "order" } }] }, "KRW"))).toContain("price mapping to add the items up");
    expect(() => validateGa4Config({ events: [{ event: "purchase", itemsFrom: "lines", itemMapping: { item_id: "code", price: "cost" }, params: { transaction_id: "order" } }] }, "KRW")).not.toThrow();
  });

  it("every element becomes an item with its position; the value is the items added up", () => {
    const cfg = validateGa4Config(
      { events: [{ event: "view_cart", itemsFrom: "lines", itemMapping: { item_id: "code", item_name: "label", price: "cost", quantity: "qty" }, params: {} }] },
      "KRW",
    );
    const p = buildGaPayloads(cfg, { lines: [{ code: "B-1", label: "Bundle one", cost: 1000, qty: 2 }, { code: "B-2", label: "Bundle two", cost: 500, qty: 1 }] }, "KRW");
    expect(p.click.view_cart).toEqual({
      event: "view_cart",
      ecommerce: {
        currency: "KRW",
        value: 2500,
        items: [
          { item_id: "B-1", item_name: "Bundle one", price: 1000, quantity: 2, index: 1 },
          { item_id: "B-2", item_name: "Bundle two", price: 500, quantity: 1, index: 2 },
        ],
      },
    });
  });

  it("an event without itemsFrom is what it was: the entry itself, one item, no position", () => {
    const cfg = validateGa4Config({ itemMapping: { item_id: "sku" }, valueField: "price", events: [{ event: "view_item", params: {} }] }, "KRW");
    expect(buildGaPayloads(cfg, { sku: "A-1", price: 10 }, "KRW").view).toEqual([{ event: "view_item", ecommerce: { currency: "KRW", value: 10, items: [{ item_id: "A-1" }] } }]);
  });

  it("saving rejects an itemsFrom that is not a relation or component field of the type", async () => {
    const save = (itemsFrom: string) =>
      templateSave.run({ typeUid: "collection_page", liquid: "<h1>{{ values.heading }}</h1>", css: "", events: { events: [{ event: "view_item_list", itemsFrom, itemMapping: { item_id: "sku" }, params: {} }] } }, t.ctx);
    expect(await issuesOf(() => save("heading"))).toContain("is not a relation or component field");
    expect(await issuesOf(() => save("nope"))).toContain("it has: products, lines");
    await expect(save("products")).resolves.toMatchObject({ isCurrent: true });
  });

  it("a rendered page pushes the related entries as items — published ones only", async () => {
    await templateSave.run(
      {
        typeUid: "collection_page",
        liquid: `<h1>{{ values.heading }}</h1>`,
        css: "",
        events: {
          events: [
            { event: "view_item_list", itemsFrom: "products", itemMapping: ITEM, params: { item_list_name: "heading" } },
            { event: "select_item", itemsFrom: "products", itemMapping: ITEM, params: { item_list_name: "heading" } },
            { event: "add_to_cart", itemsFrom: "products", itemMapping: ITEM, params: {} },
          ],
        },
      },
      t.ctx,
    );
    const res = await app.inject({ method: "GET", url: `/delivery/collection_page/${pageId}?format=html&embed=1&ws=${t.workspaceSlug}` });
    expect(res.statusCode).toBe(200);
    const ga = res.json().ga;
    expect(ga.view).toEqual([
      {
        event: "view_item_list",
        ecommerce: {
          currency: "KRW",
          item_list_name: "Autumn picks",
          items: [
            { item_id: "L-1", item_name: "Lamp", price: 30000, index: 1 },
            { item_id: "C-7", item_name: "Chair", price: 120000, index: 2 },
            { item_id: "D-3", item_name: "Desk", price: 250000, index: 3 },
          ],
        },
      },
    ]);
    expect(ga.click.select_item.ecommerce.items).toHaveLength(3);
    expect(ga.click.add_to_cart.ecommerce.value).toBe(400000);
    // the fragment (mode 2) carries the same payload for its runtime
    const html = (await app.inject({ method: "GET", url: `/delivery/collection_page/${pageId}?format=html&ws=${t.workspaceSlug}` })).body;
    expect(html).toContain('"item_id":"C-7"');
  });
});

describe("a list of the type (?format=html): every listed entry is an item", () => {
  it("view: list and promotion events only; click: narrowed by the card; nothing for an entry-only event", () => {
    const cfg = validateGa4Config(
      {
        itemMapping: ITEM,
        valueField: "price",
        events: [
          { event: "view_item", params: {} },
          { event: "view_item_list", params: { item_list_id: "all" } },
          { event: "add_to_cart", params: {} },
          { event: "generate_lead", params: {} },
        ],
      },
      "KRW",
    );
    const p = buildGaListPayloads(cfg, [{ title: "Lamp", price: 30000, sku: "L-1" }, { title: "Chair", price: 120000, sku: "C-7" }], "KRW");
    expect(p.view).toEqual([
      { event: "view_item_list", ecommerce: { currency: "KRW", item_list_id: "all", items: [{ item_id: "L-1", item_name: "Lamp", price: 30000, index: 1 }, { item_id: "C-7", item_name: "Chair", price: 120000, index: 2 }] } },
    ]);
    expect(Object.keys(p.click)).toEqual(["add_to_cart"]);
    expect(p.click.add_to_cart!.ecommerce).toMatchObject({ value: 150000 });
    expect(buildGaListPayloads(cfg, [], "KRW")).toEqual({ view: null, click: {} });
  });

  it("the list fragment carries the events when there are any — and is unchanged when there are none", async () => {
    const before = (await app.inject({ method: "GET", url: `/delivery/product?format=html&ws=${t.workspaceSlug}` })).statusCode;
    expect(before).toBe(404); // no template yet
    await templateSave.run({ typeUid: "product", liquid: `<article data-ga-item="{{ values.sku }}"><h3>{{ values.title }}</h3><button data-ga-event="select_item">Open</button></article>`, css: "" }, t.ctx);
    const plain = (await app.inject({ method: "GET", url: `/delivery/product?format=html&ws=${t.workspaceSlug}` })).body;
    expect(plain).not.toContain("prina-ga-config");
    expect(plain).toMatch(/^<div class="hub-product prina-list" data-prina-list="product">/);

    await templateEventsSet.run({ typeUid: "product", events: { itemMapping: ITEM, valueField: "price", events: [{ event: "view_item", params: {} }, { event: "view_item_list", params: {} }, { event: "select_item", params: {} }] } }, t.ctx);
    const res = await app.inject({ method: "GET", url: `/delivery/product?format=html&ws=${t.workspaceSlug}` });
    expect(res.body).toMatch(/^<div id="prina-list-product-[0-9a-f]{10}" class="hub-product prina-list"/);
    expect(res.body).toContain('class="prina-ga-config"');
    const json = (await app.inject({ method: "GET", url: `/delivery/product?format=html&embed=1&ws=${t.workspaceSlug}` })).json();
    expect(json.ga.view).toHaveLength(1);
    expect(json.ga.view[0].ecommerce.items.map((i: { item_id: string }) => i.item_id).sort()).toEqual(["C-7", "D-3", "L-1"]);
    expect(Object.keys(json.ga.click)).toEqual(["select_item"]);
    // one entry rendered on its own still pushes view_item for itself
    const one = (await app.inject({ method: "GET", url: `/delivery/product/${productIds[0]}?format=html&embed=1&ws=${t.workspaceSlug}` })).json();
    expect(one.ga.view.map((v: { event: string }) => v.event)).toEqual(["view_item", "view_item_list"]);
    expect(one.ga.view[0].ecommerce.items).toEqual([{ item_id: "L-1", item_name: "Lamp", price: 30000 }]);
  });
});

describe("the runtime narrows a click to the item that was pressed (data-ga-item)", () => {
  /** Run the inlined runtime against a tiny stand-in for the DOM and return what it pushed */
  function press(cfg: unknown, attrs: { event: string; item?: string | null }) {
    const pushed: unknown[] = [];
    let onClick: (ev: unknown) => void = () => {};
    const holder = attrs.item === undefined || attrs.item === null ? null : { getAttribute: (n: string) => (n === "data-ga-item" ? attrs.item : null) };
    const el = {
      getAttribute: (n: string) => (n === "data-ga-event" ? attrs.event : null),
      closest: (sel: string) => (sel === "[data-ga-event]" ? el : sel === "[data-ga-item]" ? holder : null),
    };
    const root = {
      dataset: {} as Record<string, string>,
      querySelector: () => ({ textContent: JSON.stringify(cfg) }),
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { if (type === "click") onClick = fn; },
      contains: () => true,
    };
    const window = { dataLayer: pushed };
    vm.runInNewContext(fragmentRuntime("r"), { document: { getElementById: () => root }, window, console });
    const viewed = pushed.length;
    onClick({ target: el });
    return { viewed, clicked: pushed.slice(viewed) as Array<{ ecommerce: { value?: number; items: Array<Record<string, unknown>> } }> };
  }
  const cfg = {
    view: null,
    click: {
      add_to_cart: { event: "add_to_cart", ecommerce: { currency: "KRW", value: 2500, items: [{ item_id: "B-1", price: 1000, quantity: 2, index: 1 }, { item_id: "B-2", price: 500, index: 2 }] } },
    },
  };

  it("by item_id — and the value is that item's", () => {
    const { clicked } = press(cfg, { event: "add_to_cart", item: "B-2" });
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.ecommerce).toEqual({ currency: "KRW", value: 500, items: [{ item_id: "B-2", price: 500, index: 2 }] });
  });
  it("by position when the key is a number and no item_id matches", () => {
    expect(press(cfg, { event: "add_to_cart", item: "1" }).clicked[0]!.ecommerce).toMatchObject({ value: 2000, items: [{ item_id: "B-1" }] });
  });
  it("no data-ga-item, or one that names nothing: every item is sent", () => {
    expect(press(cfg, { event: "add_to_cart" }).clicked[0]!.ecommerce.items).toHaveLength(2);
    expect(press(cfg, { event: "add_to_cart", item: "nope" }).clicked[0]!.ecommerce).toMatchObject({ value: 2500 });
  });
  it("view events are pushed as the fragment is drawn", () => {
    expect(press({ view: [{ event: "view_item_list" }], click: {} }, { event: "x" }).viewed).toBe(1);
  });
});

describe("reading and setting the events on their own (REST · MCP)", () => {
  it("get says what is set and what can be set — the catalog, the fields, where items can come from", async () => {
    const got = await templateEventsGet.run({ typeUid: "collection_page" }, t.ctx);
    expect(got).toMatchObject({ typeUid: "collection_page", hasTemplate: true, currency: "KRW" });
    expect(got.events.events.map((e) => e.event)).toEqual(["view_item_list", "select_item", "add_to_cart"]);
    expect(got.catalog.find((c) => c.event === "view_item_list")).toEqual({ event: "view_item_list", group: "list", trigger: "view" });
    expect(got.itemParams).toContain("item_id");
    expect(got.itemSources).toEqual([
      { field: "products", kind: "relation", of: "product", fields: ["title", "price", "sku"] },
      { field: "lines", kind: "component", of: "shop.line", fields: ["code", "label", "cost", "qty"] },
    ]);
  });

  it("set keeps the markup, makes a new version, and applies the same rules as the editor", async () => {
    const before = (await templateGet.run({ typeUid: "collection_page" }, t.ctx)).current!;
    const set = await templateEventsSet.run({ typeUid: "collection_page", events: { events: [{ event: "view_item_list", itemsFrom: "products", itemMapping: { item_id: "sku" }, params: {} }] } }, t.ctx);
    expect(set.templateVersion).toBe(before.version + 1);
    const after = (await templateGet.run({ typeUid: "collection_page" }, t.ctx)).current!;
    expect(after).toMatchObject({ liquid: before.liquid, css: before.css, js: before.js, version: before.version + 1 });
    expect(await issuesOf(() => templateEventsSet.run({ typeUid: "collection_page", events: { events: [{ event: "purchase", itemMapping: { item_id: "sku" }, valueField: "heading", params: {} }] } }, t.ctx))).toContain("transaction_id");
    // an empty list turns the events off
    await templateEventsSet.run({ typeUid: "collection_page", events: { events: [] } }, t.ctx);
    expect((await app.inject({ method: "GET", url: `/delivery/collection_page/${pageId}?format=html&embed=1&ws=${t.workspaceSlug}` })).json().ga).toMatchObject({ view: null, click: {} });
  });

  it("a type without a template has nowhere to keep events yet", async () => {
    await contentTypeCreate.run({ uid: "bare", name: "Bare", definition: { fields: [{ name: "title", type: "text" }] } }, t.ctx);
    expect(await templateEventsGet.run({ typeUid: "bare" }, t.ctx)).toMatchObject({ hasTemplate: false, events: { events: [] } });
    await expect(templateEventsSet.run({ typeUid: "bare", events: { events: [] } }, t.ctx)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("over HTTP: GET and PUT /api/templates/:typeUid/events", async () => {
    const headers = { cookie: `prina_session=${await t.createSession()}`, "x-prina-workspace": t.workspaceSlug };
    const put = await app.inject({ method: "PUT", url: "/api/templates/product/events", headers, payload: { events: { itemMapping: ITEM, events: [{ event: "view_item_list", params: { item_list_name: "All products" } }] } } });
    expect(put.statusCode).toBe(200);
    const get = await app.inject({ method: "GET", url: "/api/templates/product/events", headers });
    expect(get.json().events.events).toEqual([{ event: "view_item_list", params: { item_list_name: "All products" } }]);
    const bad = await app.inject({ method: "PUT", url: "/api/templates/product/events", headers, payload: { events: { events: [{ event: "not_an_event" }] } } });
    expect(bad.statusCode).toBe(422);
  });
});

describe("every standard event; a site without prices (hand-off-39)", () => {
  const product = { sku: "MV-CS050", title: "Camera", category: "Machine Vision" };

  it("general events carry no items and no money — the event and its params, at the top level", () => {
    const cfg = validateGa4Config(
      { events: [
        { event: "search", params: { search_term: "q" } },
        { event: "file_download", params: { file_name: "title", link_text: "Download" } },
        { event: "select_content", params: { content_type: "product", content_id: "sku" } },
        { event: "view_search_results", params: { search_term: "q" } },
      ] },
      undefined,
    );
    const p = buildGaPayloads(cfg, { ...product, q: "camera" }, undefined);
    expect(p.click.search).toEqual({ event: "search", search_term: "camera" });
    expect(p.click.file_download).toEqual({ event: "file_download", file_name: "Camera", link_text: "Download" });
    expect(p.click.select_content).toEqual({ event: "select_content", content_type: "product", content_id: "MV-CS050" });
    // the one general event that is about seeing a page
    expect(p.view).toEqual([{ event: "view_search_results", search_term: "camera" }]);
  });

  it("the catalog holds the recommended events and the ones a site may have to send itself — not the ones GA counts on its own", () => {
    for (const e of ["login", "sign_up", "search", "select_content", "share", "join_group", "tutorial_begin", "tutorial_complete", "earn_virtual_currency", "spend_virtual_currency",
      "level_start", "level_end", "level_up", "post_score", "unlock_achievement", "click", "file_download", "form_start", "form_submit", "scroll", "video_start", "video_progress", "video_complete", "view_search_results"]) {
      expect(() => validateGa4Config({ events: [{ event: e, params: {} }] }, undefined), e).not.toThrow();
    }
    for (const e of ["page_view", "session_start", "first_visit", "user_engagement", "ad_impression", "my_event"]) {
      expect(() => validateGa4Config({ events: [{ event: e, params: {} }] }, undefined), e).toThrow();
    }
  });

  it("a shopping event without a value: saved without a currency anywhere, sent without value and currency", () => {
    const cfg = validateGa4Config({ events: [{ event: "view_item", itemMapping: { item_id: "sku", item_name: "title" }, params: {} }, { event: "add_to_wishlist", itemMapping: { item_id: "sku" }, params: {} }] }, undefined);
    const p = buildGaPayloads(cfg, product, undefined);
    expect(p.view).toEqual([{ event: "view_item", ecommerce: { items: [{ item_id: "MV-CS050", item_name: "Camera" }] } }]);
    expect(p.click.add_to_wishlist).toEqual({ event: "add_to_wishlist", ecommerce: { items: [{ item_id: "MV-CS050" }] } });
  });

  it("with a value it is as before; a purchase or a refund still needs one", async () => {
    const cfg = validateGa4Config({ events: [{ event: "view_item", itemMapping: { item_id: "sku" }, valueField: "price", params: {} }] }, "KRW");
    expect(buildGaPayloads(cfg, { sku: "A", price: 100 }, "KRW").view![0]!.ecommerce).toEqual({ currency: "KRW", value: 100, items: [{ item_id: "A" }] });
    // a value needs a currency to be in
    expect(await issuesOf(() => validateGa4Config({ events: [{ event: "view_item", itemMapping: { item_id: "sku" }, valueField: "price", params: {} }] }, undefined))).toContain("need a currency");
    expect(await issuesOf(() => validateGa4Config({ events: [{ event: "purchase", itemMapping: { item_id: "sku" }, params: { transaction_id: "order" } }] }, "KRW"))).toContain("purchase: needs a value field mapping");
    expect(await issuesOf(() => validateGa4Config({ events: [{ event: "refund", itemMapping: { item_id: "sku" }, params: { transaction_id: "order" } }] }, "KRW"))).toContain("refund: needs a value field mapping");
  });

  it("items from a field, without prices: no value is made up", () => {
    const cfg = validateGa4Config({ events: [{ event: "view_item", itemsFrom: "product", itemMapping: { item_id: "sku", item_name: "title" }, params: {} }] }, undefined);
    const p = buildGaPayloads(cfg, { product: "id-1", category: "Machine Vision" }, undefined, { product: { id: "id-1", values: product } });
    expect(p.view![0]!.ecommerce).toEqual({ items: [{ item_id: "MV-CS050", item_name: "Camera", index: 1 }] });
  });

  it("`entry.<field>` in the items mapping reads the page's own entry — also when the items come from a field", () => {
    const cfg = validateGa4Config(
      { events: [{ event: "view_item", itemsFrom: "product", itemMapping: { item_id: "sku", item_name: "title", item_category: "entry.category", item_category2: "entry.series", item_brand: "entry.missing" }, params: {} }] },
      undefined,
    );
    const p = buildGaPayloads(cfg, { product: "id-1", category: "Machine Vision", series: "Area Scan Camera" }, undefined, { product: { id: "id-1", values: { sku: "MV-CS050", title: "Camera", category: "the product's own, not read" } } });
    expect(p.view![0]!.ecommerce).toEqual({ items: [{ item_id: "MV-CS050", item_name: "Camera", item_category: "Machine Vision", item_category2: "Area Scan Camera", index: 1 }] });
    // and for the entry itself as the one item, it is just another way to name its field
    const own = validateGa4Config({ events: [{ event: "view_item", itemMapping: { item_id: "sku", item_category: "entry.category" }, params: {} }] }, undefined);
    expect(buildGaPayloads(own, product, undefined).view![0]!.ecommerce).toEqual({ items: [{ item_id: "MV-CS050", item_category: "Machine Vision" }] });
  });

  it("a list of entries leaves general events out, like lead events", () => {
    const cfg = validateGa4Config({ events: [{ event: "search", params: {} }, { event: "view_item_list", itemMapping: { item_id: "sku" }, params: {} }] }, undefined);
    const p = buildGaListPayloads(cfg, [product], undefined);
    expect(p.view!.map((e) => e.event)).toEqual(["view_item_list"]);
    expect(p.click).toEqual({});
  });
});

describe("items the page declares — itemsFrom \"@markup\" (hand-off-39 C)", () => {
  it("saved without an item_id mapping, a value or a promotion name: the page supplies them", async () => {
    expect(() => validateGa4Config({ events: [
      { event: "view_item_list", itemsFrom: "@markup", params: {} },
      { event: "select_item", itemsFrom: "@markup", params: {} },
      { event: "view_promotion", itemsFrom: "@markup", params: {} },
      { event: "add_to_cart", itemsFrom: "@markup", params: {} },
    ] }, undefined)).not.toThrow();
    // what the event itself must say is still asked for
    expect(await issuesOf(() => validateGa4Config({ events: [{ event: "purchase", itemsFrom: "@markup", params: {} }] }, "KRW"))).toContain("transaction_id");
  });

  it("the server builds no items and pushes nothing on its own — a view event waits for the page too", () => {
    const cfg = validateGa4Config({ events: [
      { event: "view_item_list", itemsFrom: "@markup", params: { item_list_name: "heading" } },
      { event: "select_item", itemsFrom: "@markup", params: {} },
      { event: "add_to_cart", itemsFrom: "@markup", params: {} },
    ] }, "USD");
    const p = buildGaPayloads(cfg, { heading: "Cameras" }, "USD");
    expect(p.view).toBeNull();
    expect(p.click.view_item_list).toEqual({ event: "view_item_list", ecommerce: { currency: "USD", item_list_name: "Cameras", items: [] } });
    expect(p.click.select_item).toEqual({ event: "select_item", ecommerce: { currency: "USD", items: [] } });
    // a money event keeps the currency for a value the runtime may add up from marked prices
    expect(p.click.add_to_cart).toEqual({ event: "add_to_cart", ecommerce: { currency: "USD", items: [] } });
  });

  it("it is not a field of the type: nothing is populated for it, and the type's fields are not asked", async () => {
    await expect(templateSave.run({ typeUid: "collection_page", liquid: "<h1>{{ values.heading }}</h1>", css: "", events: { events: [{ event: "view_item_list", itemsFrom: "@markup", params: {} }] } }, t.ctx)).resolves.toMatchObject({ isCurrent: true });
    const res = await app.inject({ method: "GET", url: `/delivery/collection_page/${pageId}?format=html&embed=1&ws=${t.workspaceSlug}` });
    expect(res.json().ga).toMatchObject({ view: null, click: { view_item_list: { ecommerce: { items: [] } } } });
  });
});

describe("a list or a promotion carries a currency only with prices (hikrobot, after 1.0.12)", () => {
  it("no item has a price: no currency — on an entry's items and on a list of entries alike", () => {
    const cfg = validateGa4Config({ events: [{ event: "view_item_list", itemMapping: { item_id: "sku", item_name: "title" }, params: {} }, { event: "view_promotion", itemMapping: { item_id: "sku", promotion_name: "title" }, params: {} }] }, "KRW");
    const one = buildGaPayloads(cfg, { sku: "A", title: "Camera" }, "KRW");
    expect(one.view!.map((e) => e.ecommerce)).toEqual([{ items: [{ item_id: "A", item_name: "Camera" }] }, { items: [{ item_id: "A", promotion_name: "Camera" }] }]);
    expect(buildGaListPayloads(cfg, [{ sku: "A", title: "Camera" }], "KRW").view![0]!.ecommerce).toEqual({ items: [{ item_id: "A", item_name: "Camera", index: 1 }] });
  });
  it("an item has a price: the currency says what it is in", () => {
    const cfg = validateGa4Config({ events: [{ event: "view_item_list", itemMapping: { item_id: "sku", price: "price" }, params: {} }] }, "KRW");
    expect(buildGaListPayloads(cfg, [{ sku: "A", price: 100 }, { sku: "B" }], "KRW").view![0]!.ecommerce).toEqual({ currency: "KRW", items: [{ item_id: "A", price: 100, index: 1 }, { item_id: "B", index: 2 }] });
  });
});

