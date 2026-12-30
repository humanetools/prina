/**
 * Webhooks (70-IMPL-webhooks): a signed POST to a system outside Prina when an entry is published,
 * unpublished, updated while published or deleted — queued with the change, sent by one instance, retried.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { ApiGrantItem, ApiGrantLevel, ApiScope, ApiScopeLevel, DefaultRole, EntryStatus, McpPlane, type ApiScopes } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { webhookDeliveries, webhooks } from "../src/db/schema/index.js";
import { requiredGrantFor } from "../src/http/api-grants.js";
import { requiredScopeFor } from "../src/http/api-scopes.js";
import { buildManagementTools } from "../src/mcp/tools.js";
import { contentTypeCreate, contentTypeGet } from "../src/modules/content-type/commands.js";
import { storeSubmission, SubmissionRejected } from "../src/modules/form/submit.js";
import { entryCreate, entryDelete, entryUpdate } from "../src/modules/entry/commands.js";
import { localeCreate } from "../src/modules/locale/commands.js";
import { entrySetSeo } from "../src/modules/entry/seo.js";
import { entryTransition } from "../src/modules/entry/transition-commands.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import {
  MAX_WEBHOOKS,
  webhookCreate,
  webhookDelete,
  webhookDeliveriesList,
  webhookList,
  webhookRedeliver,
  webhookRollSecret,
  webhookTest,
  webhookUpdate,
} from "../src/modules/webhook/commands.js";
import { RETRY_DELAYS_SEC, webhookWorkerRound, webhookWorkerTick, setWebhookFetchForTests } from "../src/modules/webhook/delivery.js";
import { signWebhookBody, verifyWebhookSignature } from "../src/modules/webhook/secret.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;
let n = 0;

/** A receiver standing in for the other side: remembers what it was sent, answers what it is told to */
function receiver(answer: () => number | Error = () => 200) {
  const got: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    got.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) });
    const a = answer();
    if (a instanceof Error) throw a;
    return new Response(a === 204 ? null : "ok", { status: a, ...(a >= 300 && a < 400 ? { headers: { location: "http://127.0.0.1/elsewhere" } } : {}) });
  }) as typeof fetch;
  return { got, fetchImpl };
}

const hook = async (over: Record<string, unknown> = {}) =>
  webhookCreate.run({ name: `hook-${++n}`, url: "https://hooks.example.invalid/hooks/prina", events: ["entry.published", "entry.unpublished", "entry.updated", "entry.deleted"], ...over }, t.ctx);
const queued = async (webhookId: string) =>
  t.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, webhookId)).orderBy(webhookDeliveries.createdAt);
const article = async (title: string) => (await entryCreate.run({ typeUid: "wh_article", locale: "en", values: { title } }, t.ctx)).entry;
/**
 * The test database is shared with other test files, and some of them start an app whose workers run for real.
 * So nothing here is ever due in real time: what a test queued is moved far ahead, and the test's own rounds
 * run "then" (the same way the schedule tests keep the real worker's hands off their rows).
 */
const THEN = new Date(Date.now() + 10 * 24 * 3600 * 1000);
const park = async () => {
  await t.db
    .update(webhookDeliveries)
    .set({ nextAttemptAt: THEN })
    .where(and(eq(webhookDeliveries.workspaceId, t.ctx.workspaceId), eq(webhookDeliveries.status, "pending")));
};
const tick = (fetchImpl: typeof fetch, now: Date = THEN) => webhookWorkerTick(t.db, { fetchImpl, allowPrivate: true, now });
/** Everything that is waiting goes — each test starts from an empty queue */
const drain = async () => {
  await t.db.delete(webhookDeliveries).where(eq(webhookDeliveries.workspaceId, t.ctx.workspaceId));
};
const dropHooks = async () => {
  await t.db.delete(webhooks).where(eq(webhooks.workspaceId, t.ctx.workspaceId));
};

beforeAll(async () => {
  // the addresses in this file do not exist (.invalid) — saving one skips the lookup the way a private-network install does
  process.env.PRINA_WEBHOOK_ALLOW_PRIVATE = "true";
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" } as Parameters<typeof buildApp>[0]["env"],
    db,
    services: t.services,
  });
  await app.ready();
  await localeCreate.run({ code: "en", name: "English" }, t.ctx);
  const def = { fields: [{ name: "title", type: "text", label: "Title", required: true }] };
  await contentTypeCreate.run({ uid: "wh_article", name: "Article", kind: "collection", definition: def }, t.ctx);
  await contentTypeCreate.run({ uid: "wh_note", name: "Note", kind: "collection", definition: def }, t.ctx);
});
afterAll(async () => {
  delete process.env.PRINA_WEBHOOK_ALLOW_PRIVATE;
  await app.close();
  await t.cleanup();
});

describe("the signature", () => {
  it("is over the time and the exact body, and a receiver can check it", () => {
    const at = new Date("2026-12-12T00:00:00Z");
    const header = signWebhookBody("whsec_test", '{"a":1}', at);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature("whsec_test", header, '{"a":1}', { now: at })).toBe(true);
    expect(verifyWebhookSignature("whsec_other", header, '{"a":1}', { now: at })).toBe(false);
    expect(verifyWebhookSignature("whsec_test", header, '{"a":2}', { now: at })).toBe(false);
  });

  it("stops verifying once the request is old — a captured one cannot be replayed", () => {
    const at = new Date("2026-12-12T00:00:00Z");
    const header = signWebhookBody("whsec_test", "{}", at);
    expect(verifyWebhookSignature("whsec_test", header, "{}", { now: new Date(at.getTime() + 4 * 60_000) })).toBe(true);
    expect(verifyWebhookSignature("whsec_test", header, "{}", { now: new Date(at.getTime() + 6 * 60_000) })).toBe(false);
  });
});

describe("setting a webhook up", () => {
  it("shows the secret once — on create and on roll — and never in a list", async () => {
    await dropHooks();
    const made = await hook({ name: "Storefront" });
    expect(made.secret).toMatch(/^whsec_/);
    expect(made.webhook).not.toHaveProperty("secret");

    const listed = await webhookList.run({}, t.ctx);
    expect(JSON.stringify(listed)).not.toContain(made.secret);
    expect(listed.webhooks[0]).toMatchObject({ name: "Storefront", enabled: true, lastDelivery: null, failedLastDay: 0 });
    expect(listed.events).toContain("entry.published");

    const rolled = await webhookRollSecret.run({ id: made.webhook.id }, t.ctx);
    expect(rolled.secret).toMatch(/^whsec_/);
    expect(rolled.secret).not.toBe(made.secret);
  });

  it("refuses an address on this machine or a private network", async () => {
    delete process.env.PRINA_WEBHOOK_ALLOW_PRIVATE;
    try {
      for (const url of ["http://127.0.0.1:3100/x", "http://10.0.0.5/hook", "http://169.254.169.254/latest/meta-data", "http://[::1]/x", "https://hooks.example.invalid/x"]) {
        await expect(hook({ url }), url).rejects.toThrow(/private network|does not resolve/);
      }
    } finally {
      process.env.PRINA_WEBHOOK_ALLOW_PRIVATE = "true";
    }
    // never an address, whatever the install allows
    for (const url of ["ftp://hooks.example.invalid/x", "not a url", "https://user:pw@hooks.example.invalid/x"]) {
      await expect(hook({ url }), url).rejects.toThrow();
    }
  });

  it("accepts a private address when the install says so", async () => {
    const made = await hook({ url: "http://10.0.0.5/hook" });
    expect(made.webhook.url).toBe("http://10.0.0.5/hook");
  });

  it("changes only what is sent; an empty type list means every type", async () => {
    const made = await hook({ typeUids: ["wh_article"] });
    const off = await webhookUpdate.run({ id: made.webhook.id, enabled: false }, t.ctx);
    expect(off.webhook).toMatchObject({ enabled: false, typeUids: ["wh_article"], name: made.webhook.name });
    const all = await webhookUpdate.run({ id: made.webhook.id, typeUids: [] }, t.ctx);
    expect(all.webhook.typeUids).toBeNull();
    await expect(webhookUpdate.run({ id: made.webhook.id, events: [] }, t.ctx)).rejects.toThrow();
    await expect(webhookUpdate.run({ id: made.webhook.id, events: ["entry.exploded"] }, t.ctx)).rejects.toThrow();
  });

  it("stops at the cap", async () => {
    await dropHooks();
    for (let i = 0; i < MAX_WEBHOOKS; i++) await hook();
    await expect(hook()).rejects.toThrow(/at most/);
    await dropHooks();
  });
});

describe("what raises an event", () => {
  it("publishing, publishing changes, unpublishing and deleting — not saves", async () => {
    await dropHooks();
    const h = (await hook()).webhook;
    const e = await article("First");
    await entryUpdate.run({ typeUid: "wh_article", id: e.id, values: { title: "First, edited" } }, t.ctx);
    expect(await queued(h.id)).toHaveLength(0);

    await publishEntry(t.ctx, "wh_article", e.id);
    // saving a published entry changes nothing public (78-IMPL) — its saved changes go out when published
    await entryUpdate.run({ typeUid: "wh_article", id: e.id, values: { title: "First, live edit" } }, t.ctx);
    await entrySetSeo.run({ typeUid: "wh_article", id: e.id, seo: { metaTitle: "First" } }, t.ctx);
    expect((await queued(h.id)).map((r) => r.event)).toEqual(["entry.published"]);
    await publishEntry(t.ctx, "wh_article", e.id);
    await entryTransition.run({ typeUid: "wh_article", id: e.id, to: EntryStatus.Draft }, t.ctx);
    await publishEntry(t.ctx, "wh_article", e.id);
    await entryDelete.run({ typeUid: "wh_article", id: e.id }, t.ctx);

    const rows = await queued(h.id);
    expect(rows.map((r) => r.event)).toEqual(["entry.published", "entry.updated", "entry.unpublished", "entry.published", "entry.deleted"]);
    expect(rows[0]).toMatchObject({ status: "pending", attempts: 0, data: { entry: { id: e.id, typeUid: "wh_article", locale: "en" } } });
  });

  it("a draft that is deleted raises nothing", async () => {
    await dropHooks();
    const h = (await hook()).webhook;
    const e = await article("Never shown");
    await entryDelete.run({ typeUid: "wh_article", id: e.id }, t.ctx);
    expect(await queued(h.id)).toHaveLength(0);
  });

  it("goes only to webhooks that asked for that event and that content type, and not to one turned off", async () => {
    await dropHooks();
    const all = (await hook()).webhook;
    const publishOnly = (await hook({ events: ["entry.published"] })).webhook;
    const notesOnly = (await hook({ typeUids: ["wh_note"] })).webhook;
    const off = (await hook({ enabled: false })).webhook;

    const e = await article("Second");
    await publishEntry(t.ctx, "wh_article", e.id);
    await entryTransition.run({ typeUid: "wh_article", id: e.id, to: EntryStatus.Draft }, t.ctx);

    expect((await queued(all.id)).map((r) => r.event)).toEqual(["entry.published", "entry.unpublished"]);
    expect((await queued(publishOnly.id)).map((r) => r.event)).toEqual(["entry.published"]);
    expect(await queued(notesOnly.id)).toHaveLength(0);
    expect(await queued(off.id)).toHaveLength(0);
  });

  it("a change that does not happen leaves no event", async () => {
    await dropHooks();
    const h = (await hook()).webhook;
    // the required title is empty — publishing is refused, and with it everything in its transaction
    const e = (await entryCreate.run({ typeUid: "wh_article", locale: "en", values: {} }, t.ctx)).entry;
    await expect(publishEntry(t.ctx, "wh_article", e.id)).rejects.toThrow();
    expect(await queued(h.id)).toHaveLength(0);
  });
});

describe("a form submission", () => {
  it("raises form.submitted for the webhooks that asked for it — identifiers only, and nothing when it is refused", async () => {
    await dropHooks();
    await drain();
    await contentTypeCreate.run(
      { uid: "wh_contact", name: "Contact", kind: "form", options: { form: { enabled: true } }, definition: { fields: [{ name: "name", type: "text", required: true }, { name: "message", type: "text" }] } } as never,
      t.ctx,
    );
    const type = await contentTypeGet.run({ uid: "wh_contact" }, t.ctx);
    const asked = await hook({ events: ["form.submitted"] });
    const other = await hook({ events: ["entry.published"] });
    const narrowed = await hook({ events: ["form.submitted"], typeUids: ["wh_article"] });

    const { entryId } = await storeSubmission({ db: t.db, services: t.services }, t.ctx.workspaceId, type as never, { name: "Ada", message: "private words" });
    await park();
    const rows = await queued(asked.webhook.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "form.submitted", data: { entry: { id: entryId, typeUid: "wh_contact" } } });
    // what was sent stays in Prina — the event names the entry, it does not carry it
    expect(JSON.stringify(rows[0])).not.toMatch(/private words|Ada/);
    expect(await queued(other.webhook.id)).toHaveLength(0);
    expect(await queued(narrowed.webhook.id)).toHaveLength(0);

    await expect(storeSubmission({ db: t.db, services: t.services }, t.ctx.workspaceId, type as never, { name: "" })).rejects.toBeInstanceOf(SubmissionRejected);
    expect(await queued(asked.webhook.id)).toHaveLength(1);
    await drain();
  });
});

describe("sending", () => {
  it("posts the event, signed with the webhook's secret, and records the answer", async () => {
    await dropHooks();
    const made = await hook({ url: "https://hooks.example.invalid/hooks/prina?site=1" });
    const e = await article("Third");
    await publishEntry(t.ctx, "wh_article", e.id);
    await park();

    const r = receiver(() => 204);
    expect(await tick(r.fetchImpl)).toBe(1);
    expect(r.got).toHaveLength(1);
    const sent = r.got[0]!;
    expect(sent.url).toBe("https://hooks.example.invalid/hooks/prina?site=1");
    const body = JSON.parse(sent.body);
    expect(body).toMatchObject({ event: "entry.published", entry: { id: e.id, typeUid: "wh_article", locale: "en" } });
    expect(body.workspace).toMatch(/^test-/);
    expect(body.id).toBe(sent.headers["x-prina-delivery"]);
    expect(sent.headers["x-prina-event"]).toBe("entry.published");
    expect(sent.headers["user-agent"]).toMatch(/^Prina-Webhooks\//);
    // signed at the moment the round ran
    expect(verifyWebhookSignature(made.secret, sent.headers["x-prina-signature"]!, sent.body, { now: THEN })).toBe(true);
    expect(verifyWebhookSignature(made.secret, sent.headers["x-prina-signature"]!, sent.body)).toBe(false);

    const [row] = await queued(made.webhook.id);
    expect(row).toMatchObject({ status: "delivered", attempts: 1, responseStatus: 204, error: null });
    // nothing left to send
    expect(await tick(r.fetchImpl)).toBe(0);

    const listed = await webhookList.run({}, t.ctx);
    expect(listed.webhooks[0]!.lastDelivery).toMatchObject({ status: "delivered", responseStatus: 204 });
  });

  it("tries again later, further apart each time, and gives up after the last retry", async () => {
    await dropHooks();
    const h = (await hook()).webhook;
    const e = await article("Fourth");
    await publishEntry(t.ctx, "wh_article", e.id);
    await park();

    const r = receiver(() => 503);
    let now = THEN;
    for (let attempt = 1; attempt <= RETRY_DELAYS_SEC.length; attempt++) {
      expect(await tick(r.fetchImpl, now)).toBe(1);
      const [row] = await queued(h.id);
      expect(row).toMatchObject({ status: "pending", attempts: attempt, responseStatus: 503, error: "Answered 503" });
      const wait = RETRY_DELAYS_SEC[attempt - 1]!;
      expect(Math.round((row!.nextAttemptAt.getTime() - now.getTime()) / 1000)).toBe(wait);
      // not due yet one second before its time
      expect(await tick(r.fetchImpl, new Date(now.getTime() + (wait - 1) * 1000))).toBe(0);
      now = new Date(now.getTime() + wait * 1000);
    }
    expect(await tick(r.fetchImpl, now)).toBe(1);
    const [last] = await queued(h.id);
    expect(last).toMatchObject({ status: "failed", attempts: RETRY_DELAYS_SEC.length + 1 });
    expect(r.got).toHaveLength(RETRY_DELAYS_SEC.length + 1);

    const listed = await webhookList.run({}, t.ctx);
    expect(listed.webhooks[0]).toMatchObject({ failedLastDay: 1, lastDelivery: { status: "failed" } });

    // a person sends it again: it goes back to the front with its retries
    await webhookRedeliver.run({ id: h.id, deliveryId: last!.id }, t.ctx);
    await park();
    const ok = receiver();
    expect(await tick(ok.fetchImpl)).toBe(1);
    expect((await queued(h.id))[0]).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("says why when the other side cannot be reached, redirects, or the address is private", async () => {
    await dropHooks();
    const h = (await hook()).webhook;
    const e = await article("Fifth");
    await publishEntry(t.ctx, "wh_article", e.id);
    await park();

    await tick(receiver(() => new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") })).fetchImpl);
    expect((await queued(h.id))[0]).toMatchObject({ status: "pending", responseStatus: null, error: "Could not be reached: connect ECONNREFUSED" });

    await park();
    const redirect = receiver(() => 302);
    await tick(redirect.fetchImpl);
    expect((await queued(h.id))[0]!.error).toMatch(/redirect \(302\)/);
    expect(redirect.got).toHaveLength(1);

    // the address was fine when saved and points inward now — checked again at every send
    await t.db.update(webhooks).set({ url: "http://127.0.0.1:9/hook" }).where(eq(webhooks.id, h.id));
    await park();
    const never = receiver();
    await webhookWorkerTick(t.db, { fetchImpl: never.fetchImpl, allowPrivate: false, now: THEN });
    expect(never.got).toHaveLength(0);
    expect((await queued(h.id))[0]!.error).toMatch(/private network/);
  });

  it("drops what was queued for a webhook that was turned off in the meantime", async () => {
    await dropHooks();
    const h = (await hook()).webhook;
    const e = await article("Sixth");
    await publishEntry(t.ctx, "wh_article", e.id);
    await webhookUpdate.run({ id: h.id, enabled: false }, t.ctx);
    await park();
    const r = receiver();
    await tick(r.fetchImpl);
    expect(r.got).toHaveLength(0);
    expect((await queued(h.id))[0]).toMatchObject({ status: "failed", error: "The webhook was turned off before this was sent" });
  });

  it("is done by one instance at a time", async () => {
    await dropHooks();
    await drain();
    const h = (await hook()).webhook;
    const e = await article("Seventh");
    await publishEntry(t.ctx, "wh_article", e.id);
    await park();

    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const slow = (async () => {
      await held;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const first = webhookWorkerRound(t.db, { fetchImpl: slow, allowPrivate: true, now: THEN, holder: "instance-a" });
    await new Promise((res) => setTimeout(res, 150));
    const other = receiver();
    expect(await webhookWorkerRound(t.db, { fetchImpl: other.fetchImpl, allowPrivate: true, now: THEN, holder: "instance-b" })).toBe(false);
    expect(other.got).toHaveLength(0);
    release();
    expect(await first).toBe(true);
    expect((await queued(h.id))[0]).toMatchObject({ status: "delivered" });
  });

  it("a test sends a ping now and is recorded; deleting the webhook takes its record with it", async () => {
    await dropHooks();
    const h = (await hook({ url: "https://hooks.example.invalid/hooks/ping" })).webhook;
    const r = receiver();
    setWebhookFetchForTests(r.fetchImpl);
    try {
      expect(await webhookTest.run({ id: h.id }, t.ctx)).toEqual({ ok: true, responseStatus: 200, error: null });
    } finally {
      setWebhookFetchForTests(null);
    }
    expect(JSON.parse(r.got[0]!.body)).toMatchObject({ event: "ping" });
    const { deliveries } = await webhookDeliveriesList.run({ id: h.id }, t.ctx);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ event: "ping", status: "delivered", attempts: 1 });

    await webhookDelete.run({ id: h.id }, t.ctx);
    expect(await t.db.select().from(webhookDeliveries).where(and(eq(webhookDeliveries.webhookId, h.id)))).toHaveLength(0);
  });
});

describe("from outside", () => {
  const token = async (scopes: ApiScopes) =>
    (await mcpTokenCreate.run({ name: `wh-${++n}-${Date.now().toString(36)}`, plane: McpPlane.Management, roleId: t.roleId(DefaultRole.Admin), scopes }, t.ctx)).token;
  const rest = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, bearer: string, body?: unknown) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, ...(body !== undefined ? { payload: body as object } : {}) });

  it("belongs to the opt-in settings surface", () => {
    expect(requiredScopeFor("GET", "/api/webhooks")).toEqual({ scope: ApiScope.Settings, level: ApiScopeLevel.Read });
    expect(requiredScopeFor("POST", "/api/webhooks")).toEqual({ scope: ApiScope.Settings, level: ApiScopeLevel.Edit });
    expect(requiredScopeFor("POST", "/api/webhooks/x/test")).toEqual({ scope: ApiScope.Settings, level: ApiScopeLevel.Edit });
    expect(requiredGrantFor("GET", "/api/webhooks/x/deliveries")).toMatchObject({ item: ApiGrantItem.WorkspaceSettings, level: ApiGrantLevel.Read });
    expect(requiredGrantFor("DELETE", "/api/webhooks/x")).toMatchObject({ item: ApiGrantItem.WorkspaceSettings, level: ApiGrantLevel.Edit });
  });

  it("is managed over REST by a token with the settings scope, and closed to one without", async () => {
    await dropHooks();
    const settings = await token({ [ApiScope.Settings]: ApiScopeLevel.Edit });
    const made = await rest("POST", "/api/webhooks", settings, { name: "From a token", url: "https://hooks.example.invalid/h", events: ["entry.published"] });
    expect(made.statusCode).toBe(201);
    const id = made.json().webhook.id as string;
    expect(made.json().secret).toMatch(/^whsec_/);

    const listed = await rest("GET", "/api/webhooks", settings);
    expect(listed.json().webhooks.map((w: { name: string }) => w.name)).toEqual(["From a token"]);
    expect((await rest("PATCH", `/api/webhooks/${id}`, settings, { enabled: false })).json().webhook.enabled).toBe(false);
    expect((await rest("GET", `/api/webhooks/${id}/deliveries?limit=5`, settings)).json().deliveries).toEqual([]);

    const readOnly = await token({ [ApiScope.Settings]: ApiScopeLevel.Read });
    expect((await rest("GET", "/api/webhooks", readOnly)).statusCode).toBe(200);
    expect((await rest("DELETE", `/api/webhooks/${id}`, readOnly)).statusCode).toBe(403);
    const contentOnly = await token({ [ApiScope.Content]: ApiScopeLevel.Edit });
    expect((await rest("GET", "/api/webhooks", contentOnly)).statusCode).toBe(403);

    expect((await rest("DELETE", `/api/webhooks/${id}`, settings)).statusCode).toBe(200);
  });

  it("is managed over MCP with the same commands", async () => {
    await dropHooks();
    const { tools, handlers } = await buildManagementTools(t.db, t.services, t.ctx);
    const names = tools.map((x) => x.name);
    for (const name of ["webhook_list", "webhook_create", "webhook_update", "webhook_delete", "webhook_roll_secret", "webhook_test", "webhook_deliveries"]) {
      expect(names, name).toContain(name);
    }
    const made = (await handlers.get("webhook_create")!({ name: "From an agent", url: "https://hooks.example.invalid/agent", events: ["entry.published", "entry.deleted"] })) as { webhook: { id: string }; secret: string };
    expect(made.secret).toMatch(/^whsec_/);
    const listed = (await handlers.get("webhook_list")!({})) as { webhooks: Array<{ id: string }> };
    expect(listed.webhooks.map((w) => w.id)).toEqual([made.webhook.id]);
  });
});
