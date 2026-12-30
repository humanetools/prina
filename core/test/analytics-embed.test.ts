/**
 * The events of a type inside the embed response (hikrobot hand-off-37): a site that takes `{ html, js }`
 * and places the html itself gets the config in the html and the runtime in the js — only for a type that
 * has events.
 */
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { templateEventsSet, templateSave } from "../src/modules/template/commands.js";
import { embedGaHtml, embedGaRuntime } from "../src/delivery/runtime.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let id: string;
const MARKUP = `<section class="contact"><h1>{{ values.title }}</h1>\n<button class="send" data-ga-event="generate_lead">Send</button><a href="/x">other</a></section>`;
const embed = async () => (await app.inject({ method: "GET", url: `/delivery/ae_contact/${id}?format=html&embed=1&ws=${t.workspaceSlug}` })).json() as { html: string; js: string; ga: unknown };

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
  await contentTypeCreate.run({ uid: "ae_contact", name: "Contact", definition: { displayField: "title", fields: [{ name: "title", type: "text" }] } }, t.ctx);
  await templateSave.run({ typeUid: "ae_contact", liquid: MARKUP, css: "", js: `/* form */` }, t.ctx);
  const { entry } = await entryCreate.run({ typeUid: "ae_contact", values: { title: "Contact <us>" } }, t.ctx);
  id = entry.id;
  await publishEntry(t.ctx, "ae_contact", id);
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("the embed response of a type", () => {
  it("without events: html and js are what they were", async () => {
    const e = await embed();
    expect(e.html).toBe(`<section class="contact"><h1>Contact &lt;us&gt;</h1>\n<button class="send" data-ga-event="generate_lead">Send</button><a href="/x">other</a></section>`);
    expect(e.js).toBe(`/* form */`);
  });

  it("with events: the trigger names its entry, the config follows the markup, the runtime is in js", async () => {
    await templateEventsSet.run({ typeUid: "ae_contact", events: { events: [{ event: "generate_lead", params: {} }] } }, t.ctx);
    const e = await embed();
    const config = e.html.split("\n<script ")[1];
    // the trigger names its entry, and so does the top-level element (for triggers a script draws inside it later)
    expect(e.html.slice(0, e.html.lastIndexOf("\n<script "))).toBe(`<section data-prina-entry="${id}" class="contact"><h1>Contact &lt;us&gt;</h1>\n<button data-prina-entry="${id}" class="send" data-ga-event="generate_lead">Send</button><a href="/x">other</a></section>`);
    expect(e.html.endsWith("</script>")).toBe(true);
    const m = new RegExp(`<script type="application/json" class="prina-ga-config" data-prina-entry="${id}">(.*)</script>$`).exec(e.html);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1]!)).toEqual(e.ga);
    expect((e.ga as { click: Record<string, unknown> }).click).toHaveProperty("generate_lead");
    expect(config).toBeDefined();
    expect(e.js.startsWith("(function(){\n  if(window.__prinaGaEmbed)return;")).toBe(true);
    expect(e.js.endsWith(`/* form */`)).toBe(true);
    expect(e.js).not.toMatch(/\beval\b|new Function/);
  });

  it("the page fragment (mode ②) is not given a second config", async () => {
    const html = (await app.inject({ method: "GET", url: `/delivery/ae_contact/${id}?format=html&ws=${t.workspaceSlug}` })).body;
    expect(html.match(/class="prina-ga-config"/g)).toHaveLength(1);
    expect(html).not.toContain(`<button data-prina-entry=`);
  });
});

describe("embedGaHtml", () => {
  it("marks every trigger, wherever it sits; leaves one that already names an entry; cannot be closed by a value", () => {
    const out = embedGaHtml(`<div><a data-ga-event="select_content" href="#">a</a><p><BUTTON data-ga-event='generate_lead' data-prina-entry="other">b</BUTTON></p></div>`, "E1", { click: { x: { note: "</script><b>" } } });
    expect(out).toBe(
      `<div data-prina-entry="E1"><a data-prina-entry="E1" data-ga-event="select_content" href="#">a</a><p><BUTTON data-ga-event='generate_lead' data-prina-entry="other">b</BUTTON></p></div>\n` +
        `<script type="application/json" class="prina-ga-config" data-prina-entry="E1">{"click":{"x":{"note":"\\u003c/script>\\u003cb>"}}}</script>`,
    );
  });
});

describe("embedGaHtml — the top level", () => {
  it("every top-level element names the entry; text, styles and scripts are left; markup without a trigger too", () => {
    expect(embedGaHtml(`<style>a{}</style>text<header>h</header>\n<main><p>x</p></main><script type="application/json">{}</script>`, "E9", { view: null, click: {} })).toBe(
      `<style>a{}</style>text<header data-prina-entry="E9">h</header>\n<main data-prina-entry="E9"><p>x</p></main><script type="application/json">{}</script>\n` +
        `<script type="application/json" class="prina-ga-config" data-prina-entry="E9">{"view":null,"click":{}}</script>`,
    );
  });
});

describe("the embed runtime", () => {
  type Field = { param?: string; name?: string; tag?: string; type?: string; value?: string; checked?: boolean; text?: string; dataValue?: string };
  type Trigger = {
    event: string; entry?: string; item?: string; on?: string; fields?: Field[]; stopped?: boolean; reset?: boolean;
    /** other attributes of the trigger element itself */
    attrs?: Record<string, string>;
    /** the trigger is itself marked data-ga-param */
    self?: { param: string; text?: string; dataValue?: string };
    /** an ancestor carries data-prina-entry */
    ancestorEntry?: string;
  };
  /** A stand-in for the document: config elements by entry id, one listener, one observer */
  function page(configs: Record<string, unknown>) {
    const pushed: Array<Record<string, any>> = [];
    const scripts = Object.entries(configs).map(([entry, cfg]) => ({ textContent: JSON.stringify(cfg), getAttribute: (n: string) => (n === "data-prina-entry" ? entry : null) }) as Record<string, any>);
    const on: Record<string, (ev: unknown) => void> = {};
    let observed: () => void = () => {};
    const document = {
      querySelectorAll: () => scripts,
      addEventListener: (type: string, fn: (ev: unknown) => void, capture?: boolean) => { on[capture ? `${type}:capture` : type] = fn; },
      documentElement: {},
    };
    const window: Record<string, any> = { dataLayer: pushed, MutationObserver: class { constructor(fn: () => void) { observed = fn; } observe() {} } };
    const run = () => vm.runInNewContext(embedGaRuntime(), { window, document });
    /** One event through the page: the capture listeners, the form's own handler (may reset or stop), then the bubble listeners */
    const send = (type: string, attrs: Trigger, detail?: unknown) => {
      const fields = (attrs.fields ?? []).map((f) => ({
        tagName: (f.tag ?? "input").toUpperCase(), type: f.type ?? "text", value: f.value ?? "", checked: f.checked ?? false, textContent: f.text ?? "",
        getAttribute: (n: string) => (n === "data-ga-param" ? (f.param ?? "") : n === "name" ? (f.name ?? null) : n === "data-ga-value" ? (f.dataValue ?? null) : null),
      }));
      const own: Record<string, string> = { "data-ga-event": attrs.event, ...(attrs.entry ? { "data-prina-entry": attrs.entry } : {}), ...(attrs.on ? { "data-ga-on": attrs.on } : {}), ...(attrs.self ? { "data-ga-param": attrs.self.param, ...(attrs.self.dataValue !== undefined ? { "data-ga-value": attrs.self.dataValue } : {}) } : {}), ...(attrs.attrs ?? {}) };
      const el = {
        tagName: "A", type: "", textContent: attrs.self?.text ?? "",
        attributes: Object.entries(own).map(([name, value]) => ({ name, value })),
        getAttribute: (n: string) => own[n] ?? null,
        closest: (sel: string): unknown =>
          sel === "[data-ga-event]" ? el
            : sel === "[data-ga-item]" && attrs.item ? { getAttribute: () => attrs.item }
            : sel === "[data-prina-entry]" && attrs.ancestorEntry ? { getAttribute: () => attrs.ancestorEntry }
            : null,
        querySelectorAll: () => fields,
      };
      const ev = { target: el, detail };
      on[`${type}:capture`]?.(ev);
      if (attrs.reset) for (const f of fields) { f.value = ""; f.checked = false; }
      if (!attrs.stopped) on[type]?.(ev);
    };
    const click = (attrs: Trigger) => send("click", attrs);
    return { pushed, scripts, run, click, send, add: (entry: string, cfg: unknown) => { scripts.push({ textContent: JSON.stringify(cfg), getAttribute: (n: string) => (n === "data-prina-entry" ? entry : null) }); observed(); } };
  }
  const A = { view: [{ event: "view_item", ecommerce: { items: [{ item_id: "A" }] } }], click: { generate_lead: { event: "generate_lead", from: "A" } } };
  const B = { view: null, click: { generate_lead: { event: "generate_lead", from: "B" }, add_to_cart: { event: "add_to_cart", ecommerce: { value: 30, items: [{ item_id: "x", price: 10 }, { item_id: "y", price: 20 }] } } } };

  it("pushes the view events of each config once — also of one that arrives later", () => {
    const p = page({ A, B });
    p.run();
    expect(p.pushed.map((e) => e.event)).toEqual(["view_item"]);
    p.add("C", { view: [{ event: "view_promotion" }], click: {} });
    expect(p.pushed.map((e) => e.event)).toEqual(["view_item", "view_promotion"]);
    p.add("D", { view: null, click: {} });
    expect(p.pushed).toHaveLength(2);
  });
  it("a click is answered from the config of the entry the trigger names", () => {
    const p = page({ A, B });
    p.run();
    p.click({ event: "generate_lead", entry: "B" });
    p.click({ event: "generate_lead", entry: "A" });
    expect(p.pushed.slice(1).map((e) => e.from)).toEqual(["B", "A"]);
  });
  it("narrows to the item that was pressed; ignores a trigger whose entry has no config, or an event the type has not", () => {
    const p = page({ B });
    p.run();
    p.click({ event: "add_to_cart", entry: "B", item: "y" });
    expect(p.pushed[0]!.ecommerce).toEqual({ value: 20, items: [{ item_id: "y", price: 20 }] });
    p.click({ event: "add_to_cart", entry: "nope" });
    p.click({ event: "purchase", entry: "B" });
    expect(p.pushed).toHaveLength(1);
  });
  it("a trigger nobody marked (drawn by a script or by the site): the nearest ancestor's entry, else the document's one config", () => {
    const two = page({ A, B });
    two.run();
    two.pushed.length = 0;
    two.click({ event: "generate_lead" }); // two configs, no entry anywhere: which one is not a guess to make
    expect(two.pushed).toHaveLength(0);
    two.click({ event: "generate_lead", ancestorEntry: "B" });
    expect(two.pushed.map((e) => e.from)).toEqual(["B"]);
    two.click({ event: "generate_lead", ancestorEntry: "nope" }); // an entry that has no config here (a page fragment has its own runtime)
    expect(two.pushed).toHaveLength(1);

    const one = page({ B });
    one.run();
    one.click({ event: "generate_lead" });
    expect(one.pushed.map((e) => e.from)).toEqual(["B"]);
  });
  it("the trigger's own values: data-ga-param-<name> attributes and its own data-ga-param; a field inside wins, a signal over both", () => {
    const p = page({ A });
    p.run();
    p.pushed.length = 0;
    p.click({ event: "generate_lead", entry: "A", attrs: { "data-ga-param-file_name": "x.pdf", "data-ga-param-file_extension": "pdf", "data-ga-param-": "ignored", "data-ga-param-empty": "", href: "/files/x.pdf" } });
    expect(p.pushed[0]).toEqual({ event: "generate_lead", from: "A", file_name: "x.pdf", file_extension: "pdf" });
    p.click({ event: "generate_lead", entry: "A", self: { param: "link_text", text: " Download " } });
    expect(p.pushed[1]).toMatchObject({ link_text: "Download" });
    p.send("prina:ga", { event: "generate_lead", entry: "A", attrs: { "data-ga-param-country": "from-attr", "data-ga-param-plan": "basic" }, fields: [{ param: "country", value: "from-field" }, { param: "seats", value: "3" }] }, { params: { seats: 5 } });
    expect(p.pushed[2]).toMatchObject({ country: "from-field", plan: "basic", seats: 5 });
  });
  it("several types bring the same runtime: it is set up once", () => {
    const p = page({ A });
    p.run();
    p.run();
    p.click({ event: "generate_lead", entry: "A" });
    expect(p.pushed.map((e) => e.event)).toEqual(["view_item", "generate_lead"]);
  });

  it("data-ga-on: submit fires on the form's submit, signal only when the site says so — a click does neither", () => {
    const p = page({ A });
    p.run();
    p.pushed.length = 0;
    p.click({ event: "generate_lead", entry: "A", on: "submit" });
    p.click({ event: "generate_lead", entry: "A", on: "signal" });
    p.send("submit", { event: "generate_lead", entry: "A" }); // a click trigger does not fire on submit
    expect(p.pushed).toHaveLength(0);
    p.send("submit", { event: "generate_lead", entry: "A", on: "submit" });
    p.send("prina:ga", { event: "generate_lead", entry: "A", on: "signal" });
    expect(p.pushed.map((e) => e.event)).toEqual(["generate_lead", "generate_lead"]);
  });
  it("a signal carries what the visitor chose: plain values are added, never `event` or `ecommerce`", () => {
    const p = page({ A, B });
    p.run();
    p.pushed.length = 0;
    p.send("prina:ga", { event: "generate_lead", entry: "A", on: "signal" }, { params: { country: "KR", seats: 3, newsletter: true, event: "x", ecommerce: {}, nested: { a: 1 }, fn: () => 1 } });
    expect(p.pushed[0]).toEqual({ event: "generate_lead", from: "A", country: "KR", seats: 3, newsletter: true });
    // the configured payload itself is not changed by a signal
    p.send("prina:ga", { event: "generate_lead", entry: "A" });
    expect(p.pushed[1]).toEqual({ event: "generate_lead", from: "A" });
    // a signal may name another event the type has
    p.send("prina:ga", { event: "generate_lead", entry: "B" }, { event: "add_to_cart" });
    expect(p.pushed[2]!.event).toBe("add_to_cart");
    p.send("prina:ga", { event: "generate_lead", entry: "B" }, { event: "purchase" });
    expect(p.pushed).toHaveLength(3);
  });

  describe("what a form carries (data-ga-param)", () => {
    const FORM: Field[] = [
      { param: "country", type: "hidden", value: " BR " },
      { param: "", name: "business_line", tag: "select", value: "machine-vision" },
      { param: "newsletter_opt_in", type: "checkbox", checked: true },
      { param: "terms", type: "checkbox", checked: false },
      { param: "size", type: "radio", value: "s", checked: false },
      { param: "size", type: "radio", value: "m", checked: true },
      { param: "note", tag: "textarea", value: "" },
      { param: "plan", tag: "span", text: " Pro " },
      { param: "tier", tag: "div", dataValue: "gold", text: "Gold member" },
      { param: "secret", type: "password", value: "hunter2" },
      { param: "long", value: "x".repeat(140) },
      { param: "event", value: "overridden" },
    ];
    it("marked elements are read: a value trimmed, a checkbox as true / false, the chosen radio — empty ones, passwords and `event` are not", () => {
      const p = page({ A });
      p.run();
      p.pushed.length = 0;
      p.send("submit", { event: "generate_lead", entry: "A", on: "submit", fields: FORM });
      expect(p.pushed).toHaveLength(1);
      expect(p.pushed[0]).toEqual({
        event: "generate_lead", from: "A",
        country: "BR", business_line: "machine-vision", newsletter_opt_in: true, terms: false, size: "m", plan: "Pro", tier: "gold", long: "x".repeat(100),
      });
    });
    it("read as the submit starts — a form that resets itself in its own handler still sends its values", () => {
      const p = page({ A });
      p.run();
      p.pushed.length = 0;
      p.send("submit", { event: "generate_lead", entry: "A", on: "submit", fields: [{ param: "country", value: "KR" }], reset: true });
      expect(p.pushed[0]).toMatchObject({ event: "generate_lead", country: "KR" });
    });
    it("pushed only when the submit got past the form's handlers — one that stops the event sends nothing", () => {
      const p = page({ A });
      p.run();
      p.pushed.length = 0;
      p.send("submit", { event: "generate_lead", entry: "A", on: "submit", fields: [{ param: "country", value: "KR" }], stopped: true });
      expect(p.pushed).toHaveLength(0);
    });
    it("what the ecommerce object owns goes into it (item_list_*, promotion_*, coupon …); anything else stays at the top", () => {
      const p = page({ B });
      p.run();
      p.click({ event: "add_to_cart", entry: "B", attrs: { "data-ga-param-item_list_name": "Related", "data-ga-param-coupon": "SPRING", "data-ga-param-placement": "sidebar" } });
      expect(p.pushed[0]).toEqual({ event: "add_to_cart", placement: "sidebar", ecommerce: { value: 30, items: [{ item_id: "x", price: 10 }, { item_id: "y", price: 20 }], item_list_name: "Related", coupon: "SPRING" } });
      // the config's own payload is not written to
      p.click({ event: "add_to_cart", entry: "B" });
      expect(p.pushed[1]).toEqual({ event: "add_to_cart", ecommerce: { value: 30, items: [{ item_id: "x", price: 10 }, { item_id: "y", price: 20 }] } });
    });
    it("on a click and on a signal too; what the signal says wins over the form", () => {
      const p = page({ A });
      p.run();
      p.pushed.length = 0;
      p.send("click", { event: "generate_lead", entry: "A", fields: [{ param: "country", value: "KR" }] });
      p.send("prina:ga", { event: "generate_lead", entry: "A", on: "signal", fields: [{ param: "country", value: "KR" }, { param: "seats", value: "3" }] }, { params: { country: "DE" } });
      expect(p.pushed.map((e) => [e.country, e.seats])).toEqual([["KR", undefined], ["DE", "3"]]);
    });
  });
});
