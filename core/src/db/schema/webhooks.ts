/**
 * Webhooks (70-IMPL-webhooks): tell a system outside Prina that an entry went live, was taken down,
 * changed while live or was deleted — what a front end needs to refresh what it has cached or built.
 *
 *  - webhooks: where to send, which events, optionally which content types.
 *  - webhook_deliveries: one row per (webhook, event) — the queue and, afterwards, the record a person
 *    reads to see whether the other side answered. Written in the transaction of the change itself,
 *    so an event exists exactly when its change does.
 */
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { workspaces } from "./identity.js";

export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    /** Signing secret — sealed under PRINA_SECRET_KEY when the install has one (lib/secret-box) */
    secret: text("secret").notNull(),
    /** Event names this webhook wants (modules/webhook/events.ts) */
    events: jsonb("events").$type<string[]>().notNull(),
    /** Content type uids it is limited to — null = every type */
    typeUids: jsonb("type_uids").$type<string[] | null>(),
    enabled: boolean("enabled").default(true).notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("webhooks_ws_idx").on(t.workspaceId)],
);

/** What a delivery says in its body, besides the envelope added when it is sent */
export interface WebhookEventData {
  entry?: { id: string; typeUid: string; locale?: string };
}

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    data: jsonb("data").$type<WebhookEventData>().notNull(),
    /** pending | delivered | failed (gave up after the last retry) */
    status: text("status").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
    /** HTTP status of the last attempt — null when the request never got an answer */
    responseStatus: integer("response_status"),
    /** Why the last attempt failed — shown to the person who set the webhook up */
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    index("webhook_deliveries_due_idx").on(t.status, t.nextAttemptAt),
    index("webhook_deliveries_hook_idx").on(t.webhookId, t.createdAt),
  ],
);
