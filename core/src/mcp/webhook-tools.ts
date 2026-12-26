/**
 * Webhook tools (management plane, 70-IMPL-webhooks) — telling a front end that content changed.
 * The same commands as the admin screen and REST; the session's role needs the workspace-settings right.
 */
import type { CommandCtx } from "../commands/context.js";
import {
  webhookCreate,
  webhookDelete,
  webhookDeliveriesList,
  webhookList,
  webhookRollSecret,
  webhookTest,
  webhookUpdate,
} from "../modules/webhook/commands.js";
import { WEBHOOK_EVENTS } from "../modules/webhook/events.js";
import type { McpToolDef } from "./tools.js";

type Json = Record<string, unknown>;
type Handler = (args: Json) => Promise<unknown>;

const ID = { type: "string", format: "uuid" };
const EVENTS = {
  type: "array",
  items: { type: "string", enum: [...WEBHOOK_EVENTS] },
  minItems: 1,
  description:
    "entry.published = it appeared on the public surface · entry.unpublished = it was taken down · " +
    "entry.updated = changes to a published entry were published (re-publish) · entry.deleted = it is gone. " +
    "Saving raises nothing — not for a draft, and not for a published entry, whose saved changes are not public until published.",
};
const TYPE_UIDS = {
  type: ["array", "null"],
  items: { type: "string" },
  description: "Limit to these content type uids. null or omitted = every type.",
};

export function addWebhookTools(add: (tool: McpToolDef, handler: Handler) => void, ctx: CommandCtx): void {
  add(
    {
      name: "webhook_list",
      description:
        "List the workspace's webhooks — where Prina sends a signed POST when an entry is published, unpublished, " +
        "updated while published or deleted (what a front end needs to refresh its cache or rebuild). Each comes " +
        "with its latest delivery and how many failed in the last day.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => webhookList.run({}, ctx),
  );

  add(
    {
      name: "webhook_create",
      description:
        "Add a webhook. Returns `secret` ONCE — the receiver needs it to verify `X-Prina-Signature` " +
        "(`t=<unix seconds>,v1=<hex HMAC-SHA256 of \"<t>.<raw body>\">`); pass it on to whoever sets up the receiving " +
        "side, it cannot be read again (only replaced with webhook_roll_secret). The body is JSON: " +
        "{ id, event, createdAt, workspace, entry: { id, typeUid, locale } } — identifiers only, the receiver reads " +
        "the content from the delivery API. Anything but a 2xx answer is retried for about seven hours.",
      inputSchema: {
        type: "object",
        required: ["name", "url", "events"],
        properties: {
          name: { type: "string", description: "A label for people, e.g. \"Storefront revalidate\"" },
          url: { type: "string", description: "https:// address that accepts a POST. Private-network addresses are refused unless the install allows them." },
          events: EVENTS,
          typeUids: TYPE_UIDS,
          enabled: { type: "boolean", description: "Default true" },
        },
        additionalProperties: false,
      },
    },
    (a) => webhookCreate.run(a, ctx),
  );

  add(
    {
      name: "webhook_update",
      description: "Change a webhook — only the fields you send. `enabled: false` stops deliveries without losing the setup.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: ID, name: { type: "string" }, url: { type: "string" }, events: EVENTS, typeUids: TYPE_UIDS, enabled: { type: "boolean" } },
        additionalProperties: false,
      },
    },
    (a) => webhookUpdate.run(a, ctx),
  );

  add(
    {
      name: "webhook_delete",
      description: "Remove a webhook and its delivery record.",
      inputSchema: { type: "object", required: ["id"], properties: { id: ID }, additionalProperties: false },
    },
    (a) => webhookDelete.run(a, ctx),
  );

  add(
    {
      name: "webhook_roll_secret",
      description: "Replace a webhook's signing secret. Returns the new `secret` ONCE; the old one stops verifying at once.",
      inputSchema: { type: "object", required: ["id"], properties: { id: ID }, additionalProperties: false },
    },
    (a) => webhookRollSecret.run(a, ctx),
  );

  add(
    {
      name: "webhook_test",
      description: "Send a `ping` event to the webhook now and report what came back ({ ok, responseStatus, error }) — use it right after creating one.",
      inputSchema: { type: "object", required: ["id"], properties: { id: ID }, additionalProperties: false },
    },
    (a) => webhookTest.run(a, ctx),
  );

  add(
    {
      name: "webhook_deliveries",
      description: "Recent deliveries of a webhook, newest first — event, status (pending · delivered · failed), attempts, HTTP status and the reason of a failure.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: ID, limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50" } },
        additionalProperties: false,
      },
    },
    (a) => webhookDeliveriesList.run(a, ctx),
  );
}
