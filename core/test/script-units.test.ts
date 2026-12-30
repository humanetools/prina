/**
 * 84-IMPL S3 — scripts as units on the delivery plane: the markup a script belongs to is marked, and the
 * script is handed to the runner in place of being run by the page. Off: nothing changes.
 * (What the runner then allows is checked in a browser — see docs/implement/84-IMPL-script-sandbox.md.)
 */
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { templateSave } from "../src/modules/template/commands.js";
import { partialSave } from "../src/modules/template/partial-commands.js";
import { workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { markUnit, wrapUnitScript } from "../src/delivery/script-units.js";
import { SCRIPT_RUNNER_HASH, SCRIPT_RUNNER_JS } from "../src/delivery/script-runner.bundle.js";
import { scriptPolicySchema } from "../src/content/script-contract.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

describe("marking the markup of a unit", () => {
  it("top-level elements get the attribute; the rest of the markup is left exactly as written", () => {
    expect(markUnit(`<section class="a">\n  <p>x</p>\n</section>\n<DIV id=b>y</DIV>text`, "partial:ds.x")).toBe(
      `<section data-prina-unit="partial:ds.x" class="a">\n  <p>x</p>\n</section>\n<DIV data-prina-unit="partial:ds.x" id=b>y</DIV>text`,
    );
  });
  it("an element that already belongs to a unit gets the name added; marking twice changes nothing", () => {
    const inner = markUnit(`<div class="card"></div>`, "partial:ds.card");
    const both = markUnit(inner, "type:page");
    expect(both).toBe(`<div data-prina-unit="partial:ds.card type:page" class="card"></div>`);
    expect(markUnit(both, "type:page")).toBe(both);
  });
  it("styles, scripts and links are not blocks; void and self-closing elements are", () => {
    expect(markUnit(`<style>a{}</style><link rel="stylesheet" href="x"><img src="a"><br/><svg viewBox="0 0 1 1"/>`, "type:t")).toBe(
      `<style>a{}</style><link rel="stylesheet" href="x"><img data-prina-unit="type:t" src="a"><br data-prina-unit="type:t"/><svg data-prina-unit="type:t" viewBox="0 0 1 1"/>`,
    );
  });
  it("nothing to mark → unchanged", () => {
    expect(markUnit("just text", "type:t")).toBe("just text");
    expect(markUnit("", "type:t")).toBe("");
  });
});

describe("the script as the page receives it", () => {
  const JS = `document.querySelectorAll('[data-component="X"]').forEach(function (r) { r.dataset.ready = "1"; }); var s = "</script>";`;
  it("enforce: queued for the runner — the code itself is a string, nothing of it runs on the page", () => {
    const policy = scriptPolicySchema.parse({ mode: "enforce", allow: ["page.scroll"], grants: { "partial:ds.x": ["nav"] }, origins: { net: ["https://api.example.com"] } });
    const out = wrapUnitScript("partial:ds.x", JS, policy);
    expect(out).not.toContain("</script>");
    const page = { PrinaScripts: undefined as unknown, document: { querySelectorAll: () => { throw new Error("the page ran the script"); } } };
    vm.runInNewContext(out, { window: page });
    expect(page.PrinaScripts).toEqual([{ unit: "partial:ds.x", mode: "enforce", scope: "block", grants: ["page.scroll", "nav"], origins: { net: ["https://api.example.com"], embed: [] }, src: JS }]);
  });
  it("report: to the runner when there is one, otherwise it runs as before", () => {
    const out = wrapUnitScript("type:t", `ran.push("plain")`, scriptPolicySchema.parse({ mode: "report" }));
    const ran: string[] = [];
    vm.runInNewContext(out, { window: {}, ran });
    expect(ran).toEqual(["plain"]);
    const seen: Array<{ unit: string; mode: string; src: string }> = [];
    vm.runInNewContext(out, { window: { PrinaScripts: { run: (i: { unit: string; mode: string; src: string }) => seen.push(i) } }, ran });
    expect(ran).toEqual(["plain"]);
    expect(seen[0]).toMatchObject({ unit: "type:t", mode: "report", src: `ran.push("plain")` });
  });
  it("an empty script is nothing", () => {
    expect(wrapUnitScript("type:t", "  ", scriptPolicySchema.parse({ mode: "enforce" }))).toBe("");
  });
});

describe("the runner bundle", () => {
  it("is what scripts/build-script-runner.mjs makes from its source", async () => {
    const { buildScriptRunner } = (await import("../scripts/build-script-runner.mjs" as string)) as { buildScriptRunner(): Promise<string> };
    const fresh = await buildScriptRunner();
    expect(fresh).toContain(`SCRIPT_RUNNER_HASH = ${JSON.stringify(SCRIPT_RUNNER_HASH)}`);
    expect(fresh).toContain(JSON.stringify(SCRIPT_RUNNER_JS));
  });
});

describe("on the delivery plane", () => {
  let t: TestContext;
  let app: FastifyInstance;
  let id: string;
  const policy = (scripts: Record<string, unknown>) => workspaceUpdateSettings.run({ settings: { scripts } }, t.ctx);
  const embed = async () => (await app.inject({ method: "GET", url: `/delivery/su_page/${id}?format=html&embed=1&ws=${t.workspaceSlug}` })).json() as { html: string; js: string; scriptRunner?: string };
  const page = async () => (await app.inject({ method: "GET", url: `/delivery/su_page/${id}?format=html&ws=${t.workspaceSlug}` })).body;
  const CARD_JS = `document.querySelectorAll('[data-component="CARD"]').forEach(function (r) { r.dataset.ready = "1"; });`;
  const PAGE_JS = `history.replaceState(null, "", "#x");`;

  beforeAll(async () => {
    t = await setupTestContext();
    const { db } = createDb(process.env.TEST_DATABASE_URL!);
    app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
    await componentCreate.run({ uid: "su.card", name: "Card", options: { markup: true }, definition: { fields: [{ name: "title", type: "text" }] } }, t.ctx);
    await componentCreate.run({ uid: "su.plain", name: "Plain", options: { markup: true }, definition: { fields: [{ name: "title", type: "text" }] } }, t.ctx);
    await contentTypeCreate.run(
      { uid: "su_page", name: "Page", definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "cards", type: "component", component: "su.card", repeatable: true }, { name: "note", type: "component", component: "su.plain" }] } },
      t.ctx,
    );
    await partialSave.run({ name: "su.card", liquid: `<article data-component="CARD"><h3>{{ blk.title }}</h3></article>`, js: CARD_JS }, t.ctx);
    await partialSave.run({ name: "su.plain", liquid: `<p class="plain">{{ blk.title }}</p>` }, t.ctx);
    await templateSave.run(
      { typeUid: "su_page", liquid: `<main class="page"><h1>{{ values.title }}</h1>{% for c in values.cards %}{% render 'su.card' with c as blk %}{% endfor %}{% render 'su.plain' with values.note as blk %}</main>`, css: "", js: PAGE_JS },
      t.ctx,
    );
    const { entry } = await entryCreate.run({ typeUid: "su_page", values: { title: "T", cards: [{ title: "One" }, { title: "Two" }], note: { title: "N" } } }, t.ctx);
    id = entry.id;
    await publishEntry(t.ctx, "su_page", id);
  });
  afterAll(async () => {
    await app.close();
    await t.cleanup();
  });

  it("off (the default): markup and scripts go out as they always did", async () => {
    const e = await embed();
    expect(e.html).not.toContain("data-prina-unit");
    expect(e.js).toBe(`${PAGE_JS}\n;\n${CARD_JS}`);
    expect(e).not.toHaveProperty("scriptRunner");
    const html = await page();
    expect(html).not.toContain("script-runner");
    expect(html).toMatch(/<script defer src="\/delivery\/templates\/su_page\/v1\/script\.js"><\/script>/);
  });

  it("the policy on, running as before (the default): the check is at save — what goes out does not change", async () => {
    await policy({ mode: "enforce", grants: { "type:su_page": ["nav"] } });
    const e = await embed();
    expect(e.html).not.toContain("data-prina-unit");
    expect(e.js).toBe(`${PAGE_JS}\n;\n${CARD_JS}`);
    expect(e).not.toHaveProperty("scriptRunner");
    expect(await page()).not.toContain("script-runner");
  });

  it("enforce under the runner: blocks are marked, scripts are handed to the runner with their grants", async () => {
    await policy({ mode: "enforce", run: "runner", grants: { "type:su_page": ["nav"] } });
    const e = await embed();
    // the page template's root belongs to the type's script; each card to the card's; a partial without a script is not a unit
    expect(e.html).toBe(
      `<main data-prina-unit="type:su_page" class="page"><h1>T</h1>` +
        `<article data-prina-unit="partial:su.card" data-component="CARD"><h3>One</h3></article>` +
        `<article data-prina-unit="partial:su.card" data-component="CARD"><h3>Two</h3></article>` +
        `<p class="plain">N</p></main>`,
    );
    expect(e.scriptRunner).toBe(`/delivery/script-runner.js?v=${SCRIPT_RUNNER_HASH}`);
    const win: { PrinaScripts?: Array<{ unit: string; grants: string[]; mode: string; src: string }> } = {};
    vm.runInNewContext(e.js, { window: win });
    expect(win.PrinaScripts!.map((i) => [i.unit, i.mode, i.grants, i.src])).toEqual([
      ["type:su_page", "enforce", ["nav"], PAGE_JS],
      ["partial:su.card", "enforce", [], CARD_JS],
    ]);
  });

  it("the page loads the runner first, then each script from a URL that carries the policy", async () => {
    const html = await page();
    const runner = html.indexOf(`<script defer src="/delivery/script-runner.js?v=${SCRIPT_RUNNER_HASH}"></script>`);
    const own = html.search(/<script defer src="\/delivery\/templates\/su_page\/v1\/script\.js\?p=[0-9a-f]{10}"><\/script>/);
    const card = html.search(/<script defer src="\/delivery\/templates\/partials\/su\.card\/v1\/script\.js\?p=[0-9a-f]{10}"><\/script>/);
    expect(runner).toBeGreaterThan(0);
    expect(own).toBeGreaterThan(runner);
    expect(card).toBeGreaterThan(own);
    const src = /src="(\/delivery\/templates\/partials\/su\.card\/v1\/script\.js\?p=[0-9a-f]{10})"/.exec(html)![1]!;
    const served = (await app.inject({ method: "GET", url: `${src}&ws=${t.workspaceSlug}` })).body;
    expect(served.startsWith("(window.PrinaScripts=window.PrinaScripts||[]).push({unit:\"partial:su.card\"")).toBe(true);
    // without the policy tag the file is the script itself, as before
    expect((await app.inject({ method: "GET", url: `/delivery/templates/partials/su.card/v1/script.js?ws=${t.workspaceSlug}` })).body).toBe(CARD_JS);
  });

  it("the runner is served to anyone, and cached for good under its version", async () => {
    const res = await app.inject({ method: "GET", url: `/delivery/script-runner.js?v=${SCRIPT_RUNNER_HASH}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("javascript");
    expect(res.headers["cache-control"]).toContain("immutable");
    expect(res.body).toBe(SCRIPT_RUNNER_JS);
    expect((await app.inject({ method: "GET", url: "/delivery/script-runner.js" })).headers["cache-control"]).toBe("public, max-age=300");
  });

  it("a list drawn by a card partial marks each card", async () => {
    const res = (await app.inject({ method: "GET", url: `/delivery/su_page?format=html&embed=1&partial=su.card&ws=${t.workspaceSlug}` })).json() as { html: string };
    expect(res.html).toContain(`<article data-prina-unit="partial:su.card" data-component="CARD">`);
  });

  it("report: the same hand-over, and the script still runs on a page without the runner", async () => {
    await policy({ mode: "report", run: "runner" });
    const e = await embed();
    expect(e.html).toContain(`data-prina-unit="partial:su.card"`);
    const calls: string[] = [];
    const doc = { querySelectorAll: () => { calls.push("card ran"); return []; } };
    vm.runInNewContext(e.js, { window: {}, document: doc, history: { replaceState: () => calls.push("page ran") } });
    expect(calls).toEqual(["page ran", "card ran"]);
  });
});
