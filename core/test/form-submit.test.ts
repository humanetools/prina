/**
 * Public form submission (76-IMPL F2) — POST /delivery/forms/:typeUid.
 * Anyone can call it, so each test is a way a stranger could try to get more than a submission in.
 * (The `form.submitted` webhook is tested in webhooks.test.ts, whose rounds own the shared delivery queue.)
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { entries } from "../src/db/schema/index.js";
import { contentTypeCreate, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { entryList } from "../src/modules/entry/commands.js";
import { workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { resetFormRateLimitForTests } from "../src/http/routes/forms.js";
import { ValidationError } from "../src/lib/errors.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let ws: string;

const definition = {
  displayField: "name",
  fields: [
    { name: "name", type: "text", label: "Your name", required: true, maxLength: 40 },
    { name: "email", type: "text", format: "email", required: true },
    { name: "message", type: "text", multiline: true },
    { name: "people", type: "number", integer: true, min: 1, max: 10 },
    { name: "visit", type: "date" },
    { name: "topics", type: "enum", options: ["sales", "support", "press"], multiple: true },
    { name: "plan", type: "enum", options: ["free", "pro"] },
    { name: "agree", type: "boolean", required: true },
    { name: "status", type: "enum", options: ["new", "done"], default: "new", internal: true },
    { name: "note", type: "text", internal: true },
  ],
};
const good = { name: "Ada", email: "ada@example.com", agree: true };

const post = (uid: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/delivery/forms/${uid}?ws=${ws}`, payload: payload as never, headers });
const urlencoded = (uid: string, body: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/delivery/forms/${uid}?ws=${ws}`, payload: body, headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
const stored = async (uid = "contact") => (await entryList.run({ typeUid: uid, pageSize: 100 } as never, t.ctx)).items;
const settings = (uid: string, form: Record<string, unknown>) => contentTypeUpdate.run({ uid, options: { form } } as never, t.ctx);

beforeAll(async () => {
  t = await setupTestContext();
  ws = t.workspaceSlug;
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" }, db, services: t.services });
  await contentTypeCreate.run({ uid: "contact", name: "Contact", kind: "form", definition, options: { form: { enabled: true } } } as never, t.ctx);
  await contentTypeCreate.run({ uid: "closed", name: "Closed", kind: "form", definition } as never, t.ctx);
  await contentTypeCreate.run({ uid: "article", name: "Article", definition: { fields: [{ name: "title", type: "text" }] } } as never, t.ctx);
});
beforeEach(() => resetFormRateLimitForTests());
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("which forms answer", () => {
  it("only an enabled form type — a closed form, another kind of type and a missing type are the same 404", async () => {
    for (const uid of ["closed", "article", "nope"]) {
      expect((await post(uid, good)).statusCode, uid).toBe(404);
      expect((await app.inject({ method: "GET", url: `/delivery/forms/${uid}?ws=${ws}` })).statusCode, uid).toBe(404);
    }
    expect(await stored("closed")).toHaveLength(0);
    expect((await entryList.run({ typeUid: "article" } as never, t.ctx)).items).toHaveLength(0);
  });

  it("form settings are for form types, and are checked", async () => {
    await expect(contentTypeUpdate.run({ uid: "article", options: { form: { enabled: true } } } as never, t.ctx)).rejects.toBeInstanceOf(ValidationError);
    await expect(settings("closed", { allowedOrigins: ["not a site"] })).rejects.toBeInstanceOf(ValidationError);
    await expect(settings("closed", { redirectUrl: "javascript:alert(1)" })).rejects.toBeInstanceOf(ValidationError);
    await expect(settings("closed", { surprise: true })).rejects.toBeInstanceOf(ValidationError);
  });

  it("GET describes the visitor's fields — the internal ones are not named", async () => {
    const res = await app.inject({ method: "GET", url: `/delivery/forms/contact?ws=${ws}` });
    expect(res.statusCode).toBe(200);
    const def = res.json();
    expect(def.fields.map((f: { name: string }) => f.name)).toEqual(["name", "email", "message", "people", "visit", "topics", "plan", "agree"]);
    expect(def.fields[0]).toEqual({ name: "name", type: "text", label: "Your name", required: true, maxLength: 40 });
    expect(def.fields[5]).toMatchObject({ options: ["sales", "support", "press"], multiple: true });
    expect(res.body).not.toMatch(/status|note|internal/);
    expect(def.honeypot).toBe("_gotcha");
  });
});

describe("what gets stored", () => {
  it("JSON: the visitor's fields, shaped — internal fields start at their defaults", async () => {
    const res = await post("contact", { ...good, message: "  hello\r\nthere  ", people: "3", visit: "2027-01-15", topics: ["press", "sales"], plan: "pro" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ ok: true }); // no id of what was created
    const [entry] = await stored();
    expect(entry!.status).toBe("draft");
    expect(entry!.values).toEqual({
      name: "Ada", email: "ada@example.com", message: "hello\nthere", people: 3, visit: "2027-01-15",
      topics: ["sales", "press"], plan: "pro", agree: true, status: "new",
    });
  });

  it("what is not a visitor's field is dropped: internal fields, unknown keys, system fields", async () => {
    const before = (await stored()).length;
    const res = await post("contact", { ...good, name: "Mallory", status: "done", note: "approved by admin", id: "11111111-1111-4111-8111-111111111111", locale: "fr", documentId: "x", publishedAt: "2020-01-01", role: "admin", _anything: 1 });
    expect(res.statusCode, res.body).toBe(201);
    const all = await stored();
    expect(all).toHaveLength(before + 1);
    const mine = all.find((e) => e.values.name === "Mallory")!;
    expect(mine.values).toEqual({ name: "Mallory", email: "ada@example.com", agree: true, status: "new" });
    expect(mine.status).toBe("draft");
  });

  it("an HTML form: repeated keys make a list, a ticked box says 'on', and the answer is a page", async () => {
    const res = await urlencoded("contact", "name=Grace&email=grace%40example.com&agree=on&topics=sales&topics=support&people=2&message=line+one");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.body).toMatch(/Thank you/);
    const mine = (await stored()).find((e) => e.values.name === "Grace")!;
    expect(mine.values).toMatchObject({ topics: ["sales", "support"], people: 2, agree: true, message: "line one" });
  });

  it("an HTML form goes to the address in the settings — never to one the request names", async () => {
    await settings("contact", { enabled: true, redirectUrl: "https://www.example.com/thanks" });
    const res = await urlencoded("contact", "name=Redir&email=r%40example.com&agree=on&redirectUrl=https%3A%2F%2Fevil.example&_redirect=https%3A%2F%2Fevil.example&next=https%3A%2F%2Fevil.example");
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe("https://www.example.com/thanks");
    await settings("contact", { enabled: true });
  });

  it("the admin's session plays no part: a request carrying its cookie stores the same thing", async () => {
    const res = await post("contact", { ...good, name: "Cookie", status: "done" }, { cookie: "prina_session=anything" });
    expect(res.statusCode).toBe(201);
    expect((await stored()).find((e) => e.values.name === "Cookie")!.values.status).toBe("new");
  });
});

describe("values that do not fit", () => {
  it("each field says what is wrong, in words for the person filling it in; nothing is stored", async () => {
    const before = (await stored()).length;
    const res = await post("contact", { name: "x".repeat(41), email: "not-an-address", people: "12", visit: "tomorrow", topics: ["sales", "gossip"], plan: "gold", agree: false });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.details.fields).toEqual({
      name: "Use at most 40 characters",
      email: "Enter a valid email address",
      people: "Enter 10 or less",
      visit: "Enter a date as YYYY-MM-DD",
      topics: "Choose from the options",
      plan: "Choose one of the options",
      agree: "This has to be ticked",
    });
    expect(await stored()).toHaveLength(before);
  });

  it("required fields: missing, empty and whitespace-only are all missing", async () => {
    for (const body of [{}, { name: "", email: "   ", agree: "" }, { name: null, email: null }]) {
      const res = await post("contact", body);
      expect(res.statusCode).toBe(422);
      expect(res.json().error.details.fields).toEqual({ name: "This is required", email: "This is required", agree: "This has to be ticked" });
    }
  });

  it("wrong shapes are refused, not coerced: an object for text, a list for a single choice", async () => {
    const res = await post("contact", { ...good, name: { $ne: null }, plan: ["free", "pro"], people: [1, 2] });
    expect(res.statusCode).toBe(422);
    expect(Object.keys(res.json().error.details.fields).sort()).toEqual(["name"]);
    // a single field takes the last of repeated keys, as a browser's form would mean it
    const ok = await post("contact", { ...good, name: "Last", plan: ["free", "pro"] });
    expect(ok.statusCode).toBe(201);
    expect((await stored()).find((e) => e.values.name === "Last")!.values.plan).toBe("pro");
  });

  it("an HTML form gets the problems as a page", async () => {
    const res = await urlencoded("contact", "name=&email=nope");
    expect(res.statusCode).toBe(422);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.body).toMatch(/Your name: This is required/);
    expect(res.body).toMatch(/Enter a valid email address/);
  });

  it("markup in a value is stored as the text it is, and the error page escapes what it prints", async () => {
    const res = await post("contact", { ...good, name: "<script>alert(1)</script>" });
    expect(res.statusCode).toBe(201);
    expect((await stored()).find((e) => String(e.values.name).includes("script"))!.values.name).toBe("<script>alert(1)</script>");
    await contentTypeCreate.run(
      { uid: "tricky", name: "Tricky", kind: "form", options: { form: { enabled: true } }, definition: { fields: [{ name: "q", type: "text", label: "<img src=x onerror=alert(1)>", required: true }] } } as never,
      t.ctx,
    );
    const page = await urlencoded("tricky", "q=");
    expect(page.body).not.toMatch(/<img/);
    expect(page.body).toMatch(/&lt;img/);
  });
});

describe("who may send", () => {
  it("a browser on another site is refused unless its origin is allowed; no Origin (a server) is taken", async () => {
    const from = (origin: string) => post("contact", { ...good, name: `from ${origin}` }, { origin });
    expect((await from("https://evil.example")).statusCode).toBe(403);
    expect((await from("null")).statusCode).toBe(403);
    expect((await post("contact", { ...good, name: "no origin" })).statusCode).toBe(201);
    // the project's own address
    expect((await post("contact", { ...good, name: "same host" }, { origin: "https://cms.example.test", host: "cms.example.test" })).statusCode).toBe(201);
    // a host header cannot be borrowed from a forwarding header
    expect((await post("contact", good, { origin: "https://evil.example", "x-forwarded-host": "evil.example" })).statusCode).toBe(403);
    // the form's own list
    await settings("contact", { enabled: true, allowedOrigins: ["https://www.partner.example/some/page"] });
    expect((await from("https://www.partner.example")).statusCode).toBe(201);
    expect((await from("https://partner.example")).statusCode).toBe(403);
    expect((await from("http://www.partner.example")).statusCode).toBe(403);
    await settings("contact", { enabled: true });
    // the workspace's site address
    await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: "https://site.example/" } } } as never, t.ctx);
    expect((await from("https://site.example")).statusCode).toBe(201);
    const names = (await stored()).map((e) => String(e.values.name));
    expect(names.filter((n) => n.includes("evil") || n.includes("null"))).toEqual([]);
  });

  it("a form its site redirected here (307) arrives with Origin null — the page it came from stands in", async () => {
    resetFormRateLimitForTests();
    await settings("contact", { enabled: true, allowedOrigins: ["https://www.partner.example"] });
    const redirected = (headers: Record<string, string>) => urlencoded("contact", "name=Redirected&email=r%40example.com&agree=on", { origin: "null", ...headers });
    // a browser's default referrer policy sends the origin only; a stricter page may send the full address
    expect((await redirected({ referer: "https://www.partner.example/" })).statusCode).toBe(200);
    expect((await redirected({ referer: "https://www.partner.example/contact?x=1" })).statusCode).toBe(200);
    // from a page that is not allowed, from no page at all, or with something that is not an address
    expect((await redirected({ referer: "https://evil.example/" })).statusCode).toBe(403);
    expect((await redirected({})).statusCode).toBe(403);
    expect((await redirected({ referer: "www.partner.example" })).statusCode).toBe(403);
    // the page it came from is asked only when the origin is hidden: a named origin is not overruled by it
    expect((await urlencoded("contact", "name=Named&email=n%40example.com&agree=on", { origin: "https://evil.example", referer: "https://www.partner.example/" })).statusCode).toBe(403);
    await settings("contact", { enabled: true });
  });

  it("the preflight a JSON post needs is answered", async () => {
    const res = await app.inject({ method: "OPTIONS", url: `/delivery/forms/contact?ws=${ws}`, headers: { origin: "https://site.example", "access-control-request-method": "POST" } });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-methods"]).toMatch(/POST/);
    expect(res.headers["access-control-allow-headers"]).toMatch(/content-type/);
  });
});

describe("limits", () => {
  it("a filled honeypot is answered as if it worked and stores nothing", async () => {
    const before = (await stored()).length;
    const res = await post("contact", { ...good, name: "Bot", _gotcha: "http://spam.example" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ ok: true });
    expect(await stored()).toHaveLength(before);
  });

  it("a caller is limited per minute", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await post("contact", { ...good, name: `burst ${i}` })).statusCode);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429, 429]);
    expect((await post("contact", good)).json().error.code).toBe("RATE_LIMITED");
  });

  it("a form takes its daily number and no more — counted in the database", async () => {
    await contentTypeCreate.run({ uid: "capped", name: "Capped", kind: "form", options: { form: { enabled: true, dailyLimit: 2 } }, definition: { fields: [{ name: "q", type: "text" }] } } as never, t.ctx);
    expect((await post("capped", { q: "1" })).statusCode).toBe(201);
    expect((await post("capped", { q: "2" })).statusCode).toBe(201);
    const third = await post("capped", { q: "3" });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe("FORM_LIMIT_REACHED");
    expect(await stored("capped")).toHaveLength(2);
    // yesterday's do not count
    await t.ctx.db.update(entries).set({ createdAt: new Date(Date.now() - 36 * 3_600_000) }).where(eq(entries.id, (await stored("capped"))[0]!.id));
    expect((await post("capped", { q: "4" })).statusCode).toBe(201);
  });

  it("the host's monthly ceiling covers every form of the install — and is absent unless the host sets it", async () => {
    const { formSubmissionsThisMonth, maxFormSubmissionsPerMonth } = await import("../src/modules/form/limits.js");
    expect(maxFormSubmissionsPerMonth()).toBeNull();
    const now = await formSubmissionsThisMonth(t.ctx.db);
    process.env.PRINA_MAX_FORM_SUBMISSIONS = String(now + 1);
    try {
      expect((await post("contact", { ...good, name: "last of the month" })).statusCode).toBe(201);
      const over = await post("contact", { ...good, name: "one too many" });
      expect(over.statusCode).toBe(429);
      expect(over.json().error).toMatchObject({ code: "FORM_LIMIT_REACHED", message: expect.stringMatching(/this month/) });
      // another form of the same install is under the same ceiling (one with room left in its own day)
      const elsewhere = await post("tricky", { q: "x" });
      expect(elsewhere.statusCode).toBe(429);
      expect(elsewhere.json().error.message).toMatch(/this month/);
    } finally {
      delete process.env.PRINA_MAX_FORM_SUBMISSIONS;
    }
    for (const bad of ["0", "-3", "many", "1.5"]) {
      process.env.PRINA_MAX_FORM_SUBMISSIONS = bad;
      expect(maxFormSubmissionsPerMonth(), bad).toBeNull();
    }
    delete process.env.PRINA_MAX_FORM_SUBMISSIONS;
  });

  it("a body larger than a form is refused", async () => {
    const res = await post("contact", { ...good, message: "x".repeat(70_000) });
    expect(res.statusCode).toBe(413);
  });
});

describe("working through what came in (the admin list)", () => {
  it("narrows by the type's fields — choices, a list of choices, text, and when it was received", async () => {
    await contentTypeCreate.run(
      {
        uid: "inbox", name: "Inbox", kind: "form",
        definition: { fields: [
          { name: "name", type: "text" },
          { name: "topics", type: "enum", options: ["sales", "support", "press"], multiple: true },
          { name: "urgent", type: "boolean" },
          { name: "status", type: "enum", options: ["new", "done"], default: "new", internal: true },
        ] },
      } as never,
      t.ctx,
    );
    const { entryCreate, entryUpdate } = await import("../src/modules/entry/commands.js");
    const mk = async (values: Record<string, unknown>) => (await entryCreate.run({ typeUid: "inbox", values }, t.ctx)).entry.id;
    const a = await mk({ name: "a", topics: ["sales"], urgent: true });
    await mk({ name: "b", topics: ["support", "press"], urgent: false });
    const c = await mk({ name: "c", topics: ["press"] });
    await entryUpdate.run({ typeUid: "inbox", id: c, values: { status: "done" } } as never, t.ctx);
    await t.ctx.db.update(entries).set({ createdAt: new Date("2020-01-05T10:00:00Z") }).where(eq(entries.id, a));

    const names = async (query: Record<string, unknown>) =>
      (await entryList.run({ typeUid: "inbox", sort: "createdAt:asc", ...query } as never, t.ctx)).items.map((e) => e.values.name).sort();
    expect(await names({})).toEqual(["a", "b", "c"]);
    expect(await names({ filters: [{ field: "status", op: "$in", raw: "done" }] })).toEqual(["c"]);
    expect(await names({ filters: [{ field: "status", op: "$in", raw: "new,done" }] })).toEqual(["a", "b", "c"]);
    expect(await names({ filters: [{ field: "topics", op: "$in", raw: "press,sales" }] })).toEqual(["a", "b", "c"]);
    expect(await names({ filters: [{ field: "topics", op: "$in", raw: "support" }] })).toEqual(["b"]);
    expect(await names({ filters: [{ field: "urgent", op: "$eq", raw: "true" }] })).toEqual(["a"]);
    expect(await names({ filters: [{ field: "topics", op: "$in", raw: "press" }, { field: "status", op: "$in", raw: "new" }] })).toEqual(["b"]);
    expect(await names({ createdTo: "2020-12-31T23:59:59.999Z" })).toEqual(["a"]);
    expect(await names({ createdFrom: "2021-01-01T00:00:00.000Z" })).toEqual(["b", "c"]);
    await expect(names({ filters: [{ field: "nope", op: "$eq", raw: "x" }] })).rejects.toBeInstanceOf(ValidationError);
  });

  it("the same filters arrive over HTTP in the public list's grammar", async () => {
    const { mcpTokenCreate } = await import("../src/modules/mcp/tokens.js");
    const { ApiGrantItem, ApiGrantLevel, McpPlane } = await import("@prina/shared");
    await contentTypeCreate.run({ uid: "note", name: "Note", definition: { fields: [{ name: "title", type: "text" }, { name: "tags", type: "enum", options: ["x", "y"], multiple: true }] } } as never, t.ctx);
    const { entryCreate } = await import("../src/modules/entry/commands.js");
    await entryCreate.run({ typeUid: "note", values: { title: "one", tags: ["x"] } }, t.ctx);
    await entryCreate.run({ typeUid: "note", values: { title: "two", tags: ["y"] } }, t.ctx);
    const token = (await mcpTokenCreate.run({ name: "f-list", plane: McpPlane.Management, grants: [{ item: ApiGrantItem.Entries, level: ApiGrantLevel.Read }] }, t.ctx)).token;
    const res = await app.inject({ method: "GET", url: `/api/content/note?${encodeURI("filters[tags][$in]=y")}`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().items.map((e: { values: { title: string } }) => e.values.title)).toEqual(["two"]);
  });
});

