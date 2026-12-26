/**
 * Webhook events (70-IMPL-webhooks) — the names a webhook subscribes to and a receiver switches on.
 *
 * An entry event follows what the public (delivery) surface shows: published = it appeared, unpublished =
 * it went away, updated = it changed while live, deleted = it is gone for good. Draft edits are not events.
 */
import type { EntryEvent } from "../../commands/context.js";

/**
 * `form.submitted` (76-IMPL): a visitor sent a form. Like every event it carries identifiers only — what
 * was sent stays in Prina, to be read there by someone allowed to.
 */
export const WEBHOOK_EVENTS = ["entry.published", "entry.unpublished", "entry.updated", "entry.deleted", "form.submitted"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Sent by "Send test" — never subscribed to, always accepted */
export const PING_EVENT = "ping";

export const eventOfEntry = (ev: EntryEvent): WebhookEvent => `entry.${ev.kind}`;
