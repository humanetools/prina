/**
 * Sending webhooks (70-IMPL-webhooks).
 *
 *  - enqueue: the entry-event hook writes one delivery per interested webhook, in the transaction of the
 *    change itself — an event is queued exactly when its change is committed.
 *  - the worker: one instance at a time (db/exclusive) takes what is due and sends it, oldest first.
 *    Anything but a 2xx answer is tried again later, a few times, further and further apart; then it is
 *    left as failed for a person to see.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { EventEmitter } from "node:events";
import type { EntryEvent } from "../../commands/context.js";
import type { Db } from "../../db/client.js";
import { runExclusive } from "../../db/exclusive.js";
import { webhookDeliveries, webhooks, workspaces, type WebhookEventData } from "../../db/schema/index.js";
import { assertPublicUrl, postOnce, publicOnlyLookup } from "../../lib/outbound-url.js";
import { CORE_VERSION } from "../../version.js";
import { eventOfEntry } from "./events.js";
import { readSecret, signWebhookBody } from "./secret.js";

/** Raised on the internal bus when a delivery was queued — the worker does not wait for its next round */
export const WEBHOOKS_PENDING = "webhooks-pending";

/** Wait before each retry: 30 s, 2 min, 10 min, 1 h, 6 h — then the delivery is left as failed */
export const RETRY_DELAYS_SEC = [30, 120, 600, 3600, 21600] as const;
const MAX_ATTEMPTS = RETRY_DELAYS_SEC.length + 1;
const SEND_TIMEOUT_MS = 10_000;
const BATCH = 25;
/** Deliveries are a short record, not an archive */
const KEEP_DAYS = 14;

export const allowPrivateTargets = (): boolean => process.env.PRINA_WEBHOOK_ALLOW_PRIVATE === "true";

/**
 * Entry-event hook. Runs in the caller's transaction, inside a savepoint: a failure here undoes only the
 * queueing, never the change that raised the event. Returns how many deliveries were queued.
 */
export async function enqueueEntryWebhooks(db: Db, ev: EntryEvent): Promise<number> {
  // a draft that is deleted was never on the public surface — nothing for a front end to refresh
  if (ev.kind === "deleted" && ev.wasPublished === false) return 0;
  return db.transaction(async (sp) => {
    const hooks = await sp
      .select({ id: webhooks.id, events: webhooks.events, typeUids: webhooks.typeUids })
      .from(webhooks)
      .where(and(eq(webhooks.workspaceId, ev.workspaceId), eq(webhooks.enabled, true)));
    if (hooks.length === 0) return 0;
    const event = eventOfEntry(ev);
    const wanted = hooks.filter((h) => h.events.includes(event) && (!h.typeUids || h.typeUids.includes(ev.typeUid)));
    if (wanted.length === 0) return 0;
    const data: WebhookEventData = { entry: { id: ev.entryId, typeUid: ev.typeUid, ...(ev.locale ? { locale: ev.locale } : {}) } };
    await sp.insert(webhookDeliveries).values(wanted.map((h) => ({ webhookId: h.id, workspaceId: ev.workspaceId, event, data })));
    return wanted.length;
  });
}

/**
 * Queue `form.submitted` for the webhooks that asked for it (76-IMPL). `db` is the caller's handle, so the
 * queue rows are written in the transaction that stores the submission. Returns how many were queued.
 */
export async function enqueueFormSubmitted(db: Db, ev: { workspaceId: string; typeUid: string; entryId: string }): Promise<number> {
  const hooks = await db
    .select({ id: webhooks.id, events: webhooks.events, typeUids: webhooks.typeUids })
    .from(webhooks)
    .where(and(eq(webhooks.workspaceId, ev.workspaceId), eq(webhooks.enabled, true)));
  const wanted = hooks.filter((h) => h.events.includes("form.submitted") && (!h.typeUids || h.typeUids.includes(ev.typeUid)));
  if (wanted.length === 0) return 0;
  const data: WebhookEventData = { entry: { id: ev.entryId, typeUid: ev.typeUid } };
  await db.insert(webhookDeliveries).values(wanted.map((h) => ({ webhookId: h.id, workspaceId: ev.workspaceId, event: "form.submitted" as const, data })));
  return wanted.length;
}

export interface SendResult {
  ok: boolean;
  /** HTTP status — null when no answer came back */
  status: number | null;
  error: string | null;
}

export interface SendDeps {
  fetchImpl?: typeof fetch;
  allowPrivate?: boolean;
  /** The moment the round runs at — a test moving time forward. Default: the database's clock. */
  now?: Date;
}

/** A stand-in for the network in tests of callers that pass no deps (the "send a test" command). null = the real sender. */
let testFetch: typeof fetch | null = null;
export function setWebhookFetchForTests(impl: typeof fetch | null): void {
  testFetch = impl;
}

/** The request a receiver gets: who it is from, what happened, and a signature over the exact body */
export function buildWebhookRequest(
  d: { id: string; event: string; data: WebhookEventData; createdAt: Date },
  workspaceSlug: string,
  secret: string,
  now: Date = new Date(),
): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify({ id: d.id, event: d.event, createdAt: d.createdAt.toISOString(), workspace: workspaceSlug, ...d.data });
  return {
    body,
    headers: {
      "content-type": "application/json",
      "user-agent": `Prina-Webhooks/${CORE_VERSION}`,
      "x-prina-event": d.event,
      "x-prina-delivery": d.id,
      "x-prina-signature": signWebhookBody(secret, body, now),
    },
  };
}

/** One attempt. Never throws — whatever goes wrong is the result. */
export async function sendWebhook(
  target: { url: string; secret: string },
  d: { id: string; event: string; data: WebhookEventData; createdAt: Date },
  workspaceSlug: string,
  deps: SendDeps = {},
): Promise<SendResult> {
  const secret = readSecret(target.secret);
  if (!secret) return { ok: false, status: null, error: "The signing secret cannot be read on this install (PRINA_SECRET_KEY changed) — roll the secret" };
  const allowPrivate = deps.allowPrivate ?? allowPrivateTargets();
  let url: URL;
  try {
    // checked at every send, not only when saved: the name may resolve somewhere else by now
    url = await assertPublicUrl(target.url, { what: "webhook", allowPrivate });
  } catch (e) {
    return { ok: false, status: null, error: e instanceof Error ? e.message : String(e) };
  }
  const { body, headers } = buildWebhookRequest(d, workspaceSlug, secret, deps.now);
  try {
    // redirects are not followed: the answer to "where may this go" was given for this address only
    let res: { status: number };
    const fetchImpl = deps.fetchImpl ?? testFetch;
    if (fetchImpl) {
      const r = await fetchImpl(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      await r.body?.cancel().catch(() => {});
      res = { status: r.status };
    } else {
      // The check above is the early, readable refusal. What decides is here: the connection resolves the name
      // itself and goes only to public addresses, so a name that answered "public" a moment ago and "private"
      // now (DNS rebinding) cannot carry the request inside.
      res = await postOnce(url, { headers, body, timeoutMs: SEND_TIMEOUT_MS, ...(allowPrivate ? {} : { lookup: publicOnlyLookup }) });
    }
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, error: null };
    const why = res.status >= 300 && res.status < 400 ? `Answered with a redirect (${res.status}) — redirects are not followed` : `Answered ${res.status}`;
    return { ok: false, status: res.status, error: why };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if ((e as { code?: string }).code === "EPRIVATEADDRESS") return { ok: false, status: null, error: "A webhook cannot point at this machine or a private network address" };
    const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : "";
    const why = name === "TimeoutError" || name === "AbortError" ? `No answer within ${SEND_TIMEOUT_MS / 1000} seconds` : `Could not be reached${cause || (e instanceof Error ? `: ${e.message}` : "")}`;
    return { ok: false, status: null, error: why };
  }
}

/** What is due, oldest first. Returns how many were attempted. */
export async function webhookWorkerTick(db: Db, deps: SendDeps = {}): Promise<number> {
  // "now" is the database's, like the lease's: the row's times were written by it, and this machine's clock
  // may be a little behind or ahead of it
  const now = deps.now ? sql`${deps.now.toISOString()}::timestamptz` : sql`now()`;
  const due = await db
    .select({
      id: webhookDeliveries.id,
      event: webhookDeliveries.event,
      data: webhookDeliveries.data,
      attempts: webhookDeliveries.attempts,
      createdAt: webhookDeliveries.createdAt,
      url: webhooks.url,
      secret: webhooks.secret,
      enabled: webhooks.enabled,
      workspace: workspaces.slug,
    })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .innerJoin(workspaces, eq(workspaces.id, webhookDeliveries.workspaceId))
    .where(and(eq(webhookDeliveries.status, "pending"), sql`${webhookDeliveries.nextAttemptAt} <= ${now}`))
    .orderBy(asc(webhookDeliveries.createdAt))
    .limit(BATCH);

  for (const row of due) {
    if (!row.enabled) {
      await db
        .update(webhookDeliveries)
        .set({ status: "failed", error: "The webhook was turned off before this was sent" })
        .where(eq(webhookDeliveries.id, row.id));
      continue;
    }
    const result = await sendWebhook({ url: row.url, secret: row.secret }, row, row.workspace, deps);
    const attempts = row.attempts + 1;
    if (result.ok) {
      await db
        .update(webhookDeliveries)
        .set({ status: "delivered", attempts, responseStatus: result.status, error: null, deliveredAt: new Date() })
        .where(eq(webhookDeliveries.id, row.id));
      continue;
    }
    const delay = RETRY_DELAYS_SEC[attempts - 1];
    await db
      .update(webhookDeliveries)
      .set({
        status: attempts >= MAX_ATTEMPTS || delay === undefined ? "failed" : "pending",
        attempts,
        responseStatus: result.status,
        error: result.error,
        ...(delay !== undefined ? { nextAttemptAt: sql`${now} + make_interval(secs => ${delay})` } : {}),
      })
      .where(eq(webhookDeliveries.id, row.id));
  }
  return due.length;
}

/** Old finished deliveries go — the record is for "did it arrive", not for history */
export async function pruneWebhookDeliveries(db: Db): Promise<void> {
  await db.execute(
    sql`DELETE FROM webhook_deliveries WHERE status <> 'pending' AND created_at < now() - make_interval(days => ${KEEP_DAYS})`,
  );
}

/** One round: one instance at a time (65-IMPL). Drains what is due in batches. Returns whether this instance ran. */
export async function webhookWorkerRound(db: Db, deps: SendDeps & { holder?: string } = {}): Promise<boolean> {
  return runExclusive(
    db,
    "webhooks",
    async () => {
      // a round ends when a batch comes back short; the cap keeps one endless source from holding the lease
      for (let i = 0; i < 20; i++) {
        if ((await webhookWorkerTick(db, deps)) < BATCH) break;
      }
    },
    { holder: deps.holder },
  );
}

/**
 * The worker: a round shortly after something was queued here, and a round every `intervalMs` for retries
 * and for what another instance queued.
 */
export function startWebhookWorker(db: Db, events: EventEmitter, intervalMs = 30_000): () => void {
  let running = false;
  let again = false;
  let lastPrune = 0;
  const round = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await webhookWorkerRound(db);
      if (Date.now() - lastPrune > 3_600_000) {
        lastPrune = Date.now();
        await pruneWebhookDeliveries(db);
      }
    } catch (err) {
      console.error("[webhooks] worker round failed:", err);
    } finally {
      running = false;
      if (again) {
        again = false;
        nudge();
      }
    }
  };
  let soon: NodeJS.Timeout | null = null;
  // the event is raised inside the transaction that queued the delivery — wait for it to commit
  const nudge = () => {
    if (soon) return;
    soon = setTimeout(() => {
      soon = null;
      void round();
    }, 1_000);
    soon.unref?.();
  };
  events.on(WEBHOOKS_PENDING, nudge);
  const timer = setInterval(() => void round(), intervalMs);
  timer.unref?.();
  return () => {
    events.off(WEBHOOKS_PENDING, nudge);
    clearInterval(timer);
    if (soon) clearTimeout(soon);
  };
}
