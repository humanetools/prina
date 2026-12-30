/**
 * Webhook commands (70-IMPL-webhooks) — the one implementation behind the admin screen, REST and MCP.
 * Managing webhooks is a workspace setting (system:settings). The signing secret leaves the system twice
 * only: in the answer to create and to roll_secret.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { PermissionAction, SystemSubject } from "@prina/shared";
import { z } from "zod";
import { defineCommand } from "../../commands/define.js";
import type { CommandCtx } from "../../commands/context.js";
import { webhookDeliveries, webhooks, workspaces } from "../../db/schema/index.js";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import { assertPublicUrl } from "../../lib/outbound-url.js";
import { allowPrivateTargets, sendWebhook, WEBHOOKS_PENDING } from "./delivery.js";
import { PING_EVENT, WEBHOOK_EVENTS } from "./events.js";
import { newWebhookSecret, storeSecret } from "./secret.js";

/** A workspace needs a handful — the cap keeps one change from fanning out without bound */
export const MAX_WEBHOOKS = 20;

const read = () => ({ action: PermissionAction.Read, subject: SystemSubject.Settings });
const write = () => ({ action: PermissionAction.Update, subject: SystemSubject.Settings });

const name = z.string().trim().min(1).max(80);
const url = z.string().trim().min(1).max(2000);
const events = z.array(z.enum(WEBHOOK_EVENTS)).min(1).transform((v) => [...new Set(v)]);
/** null (or an empty list) = every content type */
const typeUids = z
  .array(z.string().trim().min(1).max(120))
  .max(200)
  .nullable()
  .transform((v) => (v && v.length > 0 ? [...new Set(v)] : null));

type WebhookRow = typeof webhooks.$inferSelect;

/** A webhook as it is shown — everything but the secret */
const view = (w: WebhookRow) => ({
  id: w.id,
  name: w.name,
  url: w.url,
  events: w.events,
  typeUids: w.typeUids,
  enabled: w.enabled,
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

async function owned(ctx: CommandCtx, id: string): Promise<WebhookRow> {
  const [row] = await ctx.db
    .select()
    .from(webhooks)
    .where(and(eq(webhooks.id, id), eq(webhooks.workspaceId, ctx.workspaceId)))
    .limit(1);
  if (!row) throw new NotFoundError("Webhook not found");
  return row;
}

const checkUrl = (raw: string) => assertPublicUrl(raw, { what: "webhook", allowPrivate: allowPrivateTargets() });

export const webhookList = defineCommand({
  name: "webhook.list",
  resource: "webhook",
  skipAudit: true,
  input: z.object({}).default({}),
  permission: read,
  async execute(_input, ctx) {
    const rows = await ctx.db.select().from(webhooks).where(eq(webhooks.workspaceId, ctx.workspaceId)).orderBy(webhooks.createdAt);
    if (rows.length === 0) return { webhooks: [], events: [...WEBHOOK_EVENTS] };
    // the latest delivery of each — what the list shows as "is it working"
    const latest = await ctx.db.execute<{ webhook_id: string; status: string; response_status: number | null; error: string | null; created_at: Date; failing: string }>(sql`
      SELECT DISTINCT ON (d.webhook_id) d.webhook_id, d.status, d.response_status, d.error, d.created_at,
             (SELECT count(*) FROM webhook_deliveries f WHERE f.webhook_id = d.webhook_id AND f.status = 'failed' AND f.created_at > now() - interval '24 hours') AS failing
        FROM webhook_deliveries d
       WHERE d.workspace_id = ${ctx.workspaceId}
       ORDER BY d.webhook_id, d.created_at DESC`);
    const byHook = new Map(latest.rows.map((r) => [r.webhook_id, r]));
    return {
      webhooks: rows.map((w) => {
        const l = byHook.get(w.id);
        return {
          ...view(w),
          lastDelivery: l ? { status: l.status, responseStatus: l.response_status, error: l.error, at: new Date(l.created_at) } : null,
          failedLastDay: l ? Number(l.failing) : 0,
        };
      }),
      events: [...WEBHOOK_EVENTS],
    };
  },
});

export const webhookCreate = defineCommand({
  name: "webhook.create",
  resource: "webhook",
  input: z.object({ name, url, events, typeUids: typeUids.default(null), enabled: z.boolean().default(true) }),
  permission: write,
  async execute(input, ctx) {
    const [count] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(webhooks)
      .where(eq(webhooks.workspaceId, ctx.workspaceId));
    if ((count?.n ?? 0) >= MAX_WEBHOOKS) throw new ConflictError(`A workspace can have at most ${MAX_WEBHOOKS} webhooks`);
    await checkUrl(input.url);
    const secret = newWebhookSecret();
    const [row] = await ctx.db
      .insert(webhooks)
      .values({
        workspaceId: ctx.workspaceId,
        name: input.name,
        url: input.url,
        secret: storeSecret(secret),
        events: input.events,
        typeUids: input.typeUids,
        enabled: input.enabled,
        createdBy: ctx.actor.label ?? ctx.actor.id ?? null,
      })
      .returning();
    // the only time the secret is shown, besides roll_secret
    return { webhook: view(row!), secret };
  },
  resourceId: (_i, o) => o.webhook.id,
  auditPayload: (i) => ({ name: i.name, url: i.url, events: i.events, typeUids: i.typeUids }),
});

export const webhookUpdate = defineCommand({
  name: "webhook.update",
  resource: "webhook",
  input: z.object({
    id: z.string().uuid(),
    name: name.optional(),
    url: url.optional(),
    events: events.optional(),
    typeUids: typeUids.optional(),
    enabled: z.boolean().optional(),
  }),
  permission: write,
  async execute(input, ctx) {
    await owned(ctx, input.id);
    if (input.url !== undefined) await checkUrl(input.url);
    const [row] = await ctx.db
      .update(webhooks)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.events !== undefined ? { events: input.events } : {}),
        ...(input.typeUids !== undefined ? { typeUids: input.typeUids } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        updatedAt: new Date(),
      })
      .where(eq(webhooks.id, input.id))
      .returning();
    return { webhook: view(row!) };
  },
  resourceId: (i) => i.id,
  auditPayload: (i) => {
    const { id: _id, ...changed } = i;
    return changed;
  },
});

export const webhookDelete = defineCommand({
  name: "webhook.delete",
  resource: "webhook",
  input: z.object({ id: z.string().uuid() }),
  permission: write,
  async execute(input, ctx) {
    const row = await owned(ctx, input.id);
    await ctx.db.delete(webhooks).where(eq(webhooks.id, row.id));
    return { deleted: true, name: row.name };
  },
  resourceId: (i) => i.id,
  auditPayload: (_i, o) => ({ name: o.name }),
});

export const webhookRollSecret = defineCommand({
  name: "webhook.roll_secret",
  resource: "webhook",
  input: z.object({ id: z.string().uuid() }),
  permission: write,
  async execute(input, ctx) {
    const row = await owned(ctx, input.id);
    const secret = newWebhookSecret();
    await ctx.db.update(webhooks).set({ secret: storeSecret(secret), updatedAt: new Date() }).where(eq(webhooks.id, row.id));
    return { webhook: view(row), secret };
  },
  resourceId: (i) => i.id,
});

/**
 * Sends a `ping` now and says what came back. Not a change (nothing is stored but the delivery record),
 * and it must not hold a transaction open while waiting for the other side — hence no audit transaction.
 */
export const webhookTest = defineCommand({
  name: "webhook.test",
  resource: "webhook",
  skipAudit: true,
  input: z.object({ id: z.string().uuid() }),
  permission: write,
  async execute(input, ctx) {
    const row = await owned(ctx, input.id);
    const [ws] = await ctx.db.select({ slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId)).limit(1);
    const delivery = { id: randomUUID(), event: PING_EVENT, data: {}, createdAt: new Date() };
    const result = await sendWebhook({ url: row.url, secret: row.secret }, delivery, ws?.slug ?? "");
    await ctx.db.insert(webhookDeliveries).values({
      id: delivery.id,
      webhookId: row.id,
      workspaceId: ctx.workspaceId,
      event: PING_EVENT,
      data: {},
      status: result.ok ? "delivered" : "failed",
      attempts: 1,
      responseStatus: result.status,
      error: result.error,
      deliveredAt: result.ok ? new Date() : null,
    });
    return { ok: result.ok, responseStatus: result.status, error: result.error };
  },
});

export const webhookDeliveriesList = defineCommand({
  name: "webhook.deliveries",
  resource: "webhook",
  skipAudit: true,
  input: z.object({ id: z.string().uuid(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
  permission: read,
  async execute(input, ctx) {
    await owned(ctx, input.id);
    const rows = await ctx.db
      .select({
        id: webhookDeliveries.id,
        event: webhookDeliveries.event,
        data: webhookDeliveries.data,
        status: webhookDeliveries.status,
        attempts: webhookDeliveries.attempts,
        nextAttemptAt: webhookDeliveries.nextAttemptAt,
        responseStatus: webhookDeliveries.responseStatus,
        error: webhookDeliveries.error,
        createdAt: webhookDeliveries.createdAt,
        deliveredAt: webhookDeliveries.deliveredAt,
      })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, input.id))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(input.limit);
    return { deliveries: rows };
  },
});

/** A failed (or still waiting) delivery goes to the front of the queue again, with its retries back */
export const webhookRedeliver = defineCommand({
  name: "webhook.redeliver",
  resource: "webhook",
  input: z.object({ id: z.string().uuid(), deliveryId: z.string().uuid() }),
  permission: write,
  async execute(input, ctx) {
    await owned(ctx, input.id);
    const [row] = await ctx.db
      .update(webhookDeliveries)
      .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(), error: null, responseStatus: null })
      .where(
        and(
          eq(webhookDeliveries.id, input.deliveryId),
          eq(webhookDeliveries.webhookId, input.id),
          inArray(webhookDeliveries.status, ["failed", "pending"]),
        ),
      )
      .returning({ id: webhookDeliveries.id, event: webhookDeliveries.event });
    if (!row) throw new ValidationError("Only a delivery that failed or is still waiting can be sent again");
    if (row.event === PING_EVENT) throw new ValidationError("A test is sent again with Send test");
    ctx.services.events.emit(WEBHOOKS_PENDING);
    return { queued: true };
  },
  resourceId: (i) => i.id,
  auditPayload: (i) => ({ deliveryId: i.deliveryId }),
});
