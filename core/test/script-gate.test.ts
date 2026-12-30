/**
 * 84-IMPL — where a script comes in: saving a template or a partial holds its script against the
 * workspace's script policy (off → nothing, report → says what it found, enforce → refuses).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { templateGet, templateSave } from "../src/modules/template/commands.js";
import { partialSave } from "../src/modules/template/partial-commands.js";
import { scriptCheck, scriptContract, scriptReport } from "../src/modules/template/script-gate.js";
import { workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { ValidationError } from "../src/lib/errors.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;

const OWN = `document.querySelectorAll('[data-component="SB"]').forEach((root) => { root.dataset.ready = '1'; });`;
const NAV = `${OWN}\nhistory.replaceState(null, '', '#a');`;
const BAD = `${OWN}\ndocument.cookie = 'a=1';`;

const refusal = async (fn: () => Promise<unknown>): Promise<{ message: string; issues: string[] } | null> => {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof ValidationError) return { message: e.message, issues: (e.details as { issues?: string[] })?.issues ?? [] };
    throw e;
  }
};
const policy = (scripts: Record<string, unknown>) => workspaceUpdateSettings.run({ settings: { scripts } }, t.ctx);

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
  await contentTypeCreate.run({ uid: "sb_page", name: "Page", definition: { displayField: "title", fields: [{ name: "title", type: "text" }] } }, t.ctx);
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("off — the default", () => {
  it("saving says nothing about the script", async () => {
    const saved = await templateSave.run({ typeUid: "sb_page", liquid: "<h1>{{ entry.title }}</h1>", css: "", js: BAD }, t.ctx);
    expect(saved).not.toHaveProperty("scriptCheck");
  });
  it("a check still answers — what turning it on would say", async () => {
    const v = await scriptCheck.run({ typeUid: "sb_page" }, t.ctx);
    expect(v).toMatchObject({ mode: "off", unit: "type:sb_page", ok: false });
    expect(v.forbidden.map((f) => f.rule)).toEqual(["cookies"]);
  });
});

describe("the policy is validated when it is set", () => {
  it("a misspelt capability, mode or script name is refused", async () => {
    expect((await refusal(() => policy({ mode: "enforce", allow: ["network"] })))?.message).toMatch(/not a valid script policy/);
    expect(await refusal(() => policy({ mode: "strict" }))).not.toBeNull();
    expect(await refusal(() => policy({ mode: "report", grants: { sb_page: ["nav"] } }))).not.toBeNull();
    expect(await refusal(() => policy({ mode: "report", unknown: true }))).not.toBeNull();
  });
  it("defaults are filled in; the contract reads it back", async () => {
    await policy({ mode: "report" });
    const c = await scriptContract.run({}, t.ctx);
    expect(c.policy).toEqual({ mode: "report", allow: [], grants: {}, origins: { net: [], embed: [] }, run: "page", scope: "block", strict: false, raw: "allow" });
    expect(Object.keys(c.capabilities)).toContain("page.query");
    expect(Object.keys(c.forbidden)).toContain("cookies");
  });
});

describe("report — saves, and says what it found", () => {
  it("the saved template carries the check", async () => {
    await policy({ mode: "report" });
    const saved = (await templateSave.run({ typeUid: "sb_page", liquid: "<h1>{{ entry.title }}</h1>", css: "", js: NAV }, t.ctx)) as { version: number; scriptCheck?: { ok: boolean; missing: string[]; issues: string[] } };
    expect(saved.scriptCheck).toMatchObject({ ok: false, missing: ["nav"] });
    expect(saved.scriptCheck!.issues[0]).toContain('needs the capability "nav"');
    expect((await templateGet.run({ typeUid: "sb_page" }, t.ctx)).current?.js).toBe(NAV);
  });
});

describe("enforce — a script that does not fit is not saved", () => {
  it("refuses, names the line, keeps the live version", async () => {
    await policy({ mode: "enforce" });
    const before = (await templateGet.run({ typeUid: "sb_page" }, t.ctx)).current!.version;
    const r = await refusal(() => templateSave.run({ typeUid: "sb_page", liquid: "<h1>x</h1>", css: "", js: `${NAV}\nfetch('/x');` }, t.ctx));
    expect(r?.message).toMatch(/does not fit the workspace's script policy/);
    expect(r?.issues).toEqual([
      'history.replaceState (line 2) needs the capability "nav" — the workspace\'s script policy has not opened it for type:sb_page',
      'fetch (line 3) needs the capability "net" — the workspace\'s script policy has not opened it for type:sb_page',
    ]);
    expect((await templateGet.run({ typeUid: "sb_page" }, t.ctx)).current!.version).toBe(before);
  });
  it("a script written before the policy does not block saving the markup — only changing the script is checked", async () => {
    // the live script (NAV) does not fit; the markup changes, the script is not passed
    const saved = (await templateSave.run({ typeUid: "sb_page", liquid: "<h1>{{ entry.title }}</h1><p>new</p>", css: "" }, t.ctx)) as { scriptCheck?: { ok: boolean } };
    expect(saved.scriptCheck?.ok).toBe(false);
  });
  it("a grant for that script opens it; another script does not get it", async () => {
    await policy({ mode: "enforce", grants: { "type:sb_page": ["nav"] } });
    const saved = (await templateSave.run({ typeUid: "sb_page", liquid: "<h1>x</h1>", css: "", js: `${NAV}\n// again` }, t.ctx)) as { scriptCheck?: { ok: boolean } };
    expect(saved.scriptCheck?.ok).toBe(true);
    const r = await refusal(() => partialSave.run({ name: "sb.card", liquid: "<div data-component=\"SB\"></div>", js: NAV }, t.ctx));
    expect(r?.issues[0]).toContain("for partial:sb.card");
  });
  it("what is forbidden stays forbidden whatever is opened", async () => {
    await policy({ mode: "enforce", allow: ["nav", "net", "html", "storage", "page.query"] });
    const r = await refusal(() => partialSave.run({ name: "sb.card", liquid: "<div></div>", js: BAD }, t.ctx));
    expect(r?.issues).toEqual(["document.cookie = (line 2) is never allowed in a script"]);
    // and a script inside its own block passes
    const ok = (await partialSave.run({ name: "sb.card", liquid: "<div data-component=\"SB\"></div>", js: OWN }, t.ctx)) as { scriptCheck?: { ok: boolean; needs: string[] } };
    expect(ok.scriptCheck).toMatchObject({ ok: true, needs: [] });
  });
  it("a script that does not parse is refused", async () => {
    const r = await refusal(() => partialSave.run({ name: "sb.card", liquid: "<div></div>", js: "function (" }, t.ctx));
    expect(r?.issues[0]).toMatch(/does not parse/);
  });
});

describe("the report of every script", () => {
  it("lists each script with what it uses; those that do not fit come first", async () => {
    await policy({ mode: "enforce" });
    const r = await scriptReport.run({}, t.ctx);
    expect(r.units.map((u) => [u.unit, u.ok, u.missing])).toEqual([
      ["type:sb_page", false, ["nav"]],
      ["partial:sb.card", true, []],
    ]);
    expect(r.units[0]).toMatchObject({ kind: "type", name: "sb_page", label: "Page", needs: ["nav"] });
    expect(r.policy.mode).toBe("enforce");
  });
});

describe("REST", () => {
  it("checks code without saving, and the live script of a type or a partial", async () => {
    await policy({ mode: "enforce", allow: ["storage"] });
    const headers = { cookie: `prina_session=${await t.createSession()}`, "x-prina-workspace": t.workspaceSlug };
    const auth = () => headers;
    const res = await app.inject({ method: "POST", url: "/api/templates/script-check", headers: auth(), payload: { js: "localStorage.getItem('a')", partial: "sb.card" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ unit: "partial:sb.card", needs: ["storage"], ok: true });
    expect((await app.inject({ method: "GET", url: "/api/templates/sb_page/script-check", headers: auth() })).json()).toMatchObject({ unit: "type:sb_page" });
    expect((await app.inject({ method: "GET", url: "/api/templates/partials/sb.card/script-check", headers: auth() })).json()).toMatchObject({ unit: "partial:sb.card", ok: true });
    expect((await app.inject({ method: "GET", url: "/api/templates/script-contract", headers: auth() })).json().policy.mode).toBe("enforce");
  });
});

describe("`| raw` output follows the policy on the delivery plane", () => {
  it("allow → as written; sanitize → nothing that runs; sandbox → a frame, and the script that sizes it", async () => {
    await contentTypeCreate.run({ uid: "sb_embed", name: "Embed", definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "code", type: "text" }] } }, t.ctx);
    await policy({ mode: "off" });
    await templateSave.run({ typeUid: "sb_embed", liquid: "<h1>{{ values.title }}</h1>{{ values.code | raw }}", css: "" }, t.ctx);
    const CODE = '<div class="w">widget</div><script>document.cookie = "a=1"</script>';
    const { entry } = await entryCreate.run({ typeUid: "sb_embed", values: { title: "T", code: CODE } }, t.ctx);
    await publishEntry(t.ctx, "sb_embed", entry.id);
    const get = async () => (await app.inject({ method: "GET", url: `/delivery/sb_embed/${entry.id}?format=html&embed=1&ws=${t.workspaceSlug}` })).json() as { html: string; js: string };

    expect((await get()).html).toBe(`<h1>T</h1>${CODE}`);

    await policy({ raw: "sanitize" });
    expect((await get()).html).toBe('<h1>T</h1><div class="w">widget</div>');

    await policy({ raw: "sandbox" });
    const framed = await get();
    expect(framed.html).toMatch(/^<h1>T<\/h1><iframe data-prina-raw sandbox="allow-scripts allow-popups allow-forms" srcdoc="/);
    expect(framed.html.replace(/srcdoc="[^"]*"/, "")).not.toContain("cookie");
    expect(framed.js).toContain("prinaRawHeight");
    const page = (await app.inject({ method: "GET", url: `/delivery/sb_embed/${entry.id}?format=html&ws=${t.workspaceSlug}` })).body;
    expect(page).toContain("__prinaRawFrames");
  });
});
