/**
 * Operation declarations — the opt-in surfaces (59-IMPL): AI providers, delivery tokens, workspace settings.
 * A token reaches these only when it was issued with the matching scope / grant.
 */
import { aiModelsList, aiRoutingTest, aiSettingsSet } from "../../modules/ai/commands.js";
import { aiGlossaryParse, aiGlossarySet } from "../../modules/ai/glossary-commands.js";
import { mcpTokenCreate } from "../../modules/mcp/tokens.js";
import { webhookCreate, webhookUpdate } from "../../modules/webhook/commands.js";
import { workspaceUpdateSettings } from "../../modules/workspace/commands.js";
import { searchReindex } from "../../modules/entry/reindex.js";
import type { OpDecl } from "./types.js";

const AI = "ai";
const TOK = "tokens";
const SET = "settings";

export const OPERATIONS_OPS: OpDecl[] = [
  {
    method: "GET", path: "/api/ai/settings", tag: AI, summary: "Get AI provider settings",
    description: "Opt-in surface: the token needs the `ai` scope (or the `ai_settings` grant). A key's value is never returned — only a masked hint of it (`apiKeyMasked`).",
    returns: "{ lm: chain[], ss: chain[], … } — providers in order with their models and health",
  },
  {
    method: "PUT", path: "/api/ai/settings", tag: AI, summary: "Set AI providers", input: aiSettingsSet.input,
    description: "Language-model and embedding providers and their keys. Keys are write-only. Switching the embedding provider re-indexes the knowledge.",
    returns: "The settings as GET returns them",
  },
  {
    method: "POST", path: "/api/ai/test", tag: AI, summary: "Test the provider order", input: aiRoutingTest.input,
    returns: "Which providers answered, in order, with latency or the error",
  },
  {
    method: "POST", path: "/api/ai/models", tag: AI, summary: "List a provider's models", input: aiModelsList.input,
    description: "Asked with the key in the body, or with the stored key of a connected entry. Part of setting a provider up — edit level.",
    returns: "{ models[] }",
  },
  {
    method: "GET", path: "/api/ai/glossary", tag: AI, summary: "Get the translation glossary",
    description: "Opt-in surface: the token needs the `ai` scope (or the `ai_settings` grant). One row is one concept worded per locale; AI translation uses the pairs whose source wording appears in the text.",
    returns: "{ locales: [{ code, name }], rows: [{ id, terms: { <localeCode>: wording } }] } — rows in order",
  },
  {
    method: "PUT", path: "/api/ai/glossary", tag: AI, summary: "Replace the translation glossary", input: aiGlossarySet.input,
    description: "The whole glossary is replaced by the rows sent, in that order (a row sent with its `id` keeps it). Wordings for locales the workspace does not have, and rows left with no wording, are dropped. A term kept as it is in another language is a row with the same wording in both locales.",
    returns: "{ rows[] } as stored",
  },
  {
    method: "GET", path: "/api/ai/glossary/export", tag: AI, summary: "Download the glossary as a spreadsheet",
    returns: "An .xlsx file — the header row is the locale codes, one row per glossary row",
  },
  {
    method: "POST", path: "/api/ai/glossary/parse", tag: AI, summary: "Read a spreadsheet into glossary rows", input: aiGlossaryParse.input,
    description: "Nothing is saved — the rows come back to be sent with PUT. Counts as a read.",
    returns: "{ rows[], … } parsed from the file",
  },
  {
    method: "GET", path: "/api/mcp/tokens", tag: TOK, summary: "List tokens",
    description: "Opt-in surface: the token needs the `tokens` scope (or grant). Token values are never returned.",
    returns: "Tokens with plane, name, role, scopes / grants, locale and knowledge scope, last use, revocation",
  },
  {
    method: "POST", path: "/api/mcp/tokens", tag: TOK, summary: "Issue a delivery token", input: mcpTokenCreate.input, status: 201,
    description:
      "Called with a token, only `plane: delivery` is accepted — a credential cannot mint a stronger one; management tokens are issued by a signed-in user. " +
      "`knowledgeScope` limits the new token to entries filed at or under taxonomy nodes (knowledge workspaces).",
    returns: "{ token, record } — the token value appears here once and never again",
  },
  {
    method: "DELETE", path: "/api/mcp/tokens/:id", tag: TOK, summary: "Revoke a token",
    description: "Called with a token, only delivery tokens can be revoked.",
    returns: "{ id, name }",
  },
  {
    method: "GET", path: "/api/workspace-settings", tag: SET, summary: "Get workspace settings",
    description: "Opt-in surface: the token needs the `settings` scope (or the `workspace_settings` grant).",
    returns: "{ id, slug, name, settings }",
  },
  {
    method: "PUT", path: "/api/workspace-settings", tag: SET, summary: "Update workspace settings", input: workspaceUpdateSettings.input,
    description: "Merge patch at the top level — a nested object you send replaces the stored one.",
    returns: "{ id, settings }",
  },
  {
    method: "POST", path: "/api/search/reindex", tag: SET, summary: "Rebuild the search text of existing entries", input: searchReindex.input,
    description:
      "Opt-in surface: the token needs the `settings` scope (or the `workspace_settings` grant). Search text (full-text and " +
      "semantic search) is written when an entry is saved; run this after changing what goes into it (a field's `searchable`). " +
      "Values, versions and updatedAt are untouched; published entries whose text changed are queued for re-embedding. " +
      "Apart from that, published entries whose vector is missing, failed or made by another model than the current one are queued again (`embeddingsRetried`).",
    returns: "{ types, scanned, changed, embeddingsQueued, embeddingsRetried }",
  },
  {
    method: "GET", path: "/api/search/status", tag: SET, summary: "Semantic index progress",
    description:
      "Opt-in surface: the token needs the `settings` scope (or the `workspace_settings` grant, read). Counts over the workspace's " +
      "published entries: pending · ready · failed · missing (never queued) · otherModel (ready but from another model).",
    returns: "{ embeddings: { available, model, published, pending, ready, failed, missing, otherModel } }",
  },
  {
    method: "GET", path: "/api/webhooks", tag: SET, summary: "List webhooks",
    description: "Opt-in surface: the token needs the `settings` scope (or the `workspace_settings` grant). A webhook is where Prina sends a signed POST when an entry is published, unpublished, updated while published or deleted.",
    returns: "{ webhooks: [{ id, name, url, events, typeUids, enabled, lastDelivery, failedLastDay }], events: string[] } — the secret is never returned",
  },
  {
    method: "POST", path: "/api/webhooks", tag: SET, summary: "Add a webhook", input: webhookCreate.input,
    description: "The request Prina sends: JSON `{ id, event, createdAt, workspace, entry: { id, typeUid, locale } }` with `X-Prina-Event`, `X-Prina-Delivery` and `X-Prina-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of \"<t>.<raw body>\">`. Anything but a 2xx answer is retried (30 s, 2 min, 10 min, 1 h, 6 h). Addresses on a private network are refused unless the install sets PRINA_WEBHOOK_ALLOW_PRIVATE=true.",
    returns: "{ webhook, secret } — the signing secret appears here once and never again",
  },
  {
    method: "PATCH", path: "/api/webhooks/:id", tag: SET, summary: "Change a webhook", input: webhookUpdate.input,
    description: "Only the fields sent change. `enabled: false` stops deliveries without losing the setup.",
    returns: "{ webhook }",
  },
  {
    method: "DELETE", path: "/api/webhooks/:id", tag: SET, summary: "Remove a webhook",
    returns: "{ deleted, name }",
  },
  {
    method: "POST", path: "/api/webhooks/:id/secret", tag: SET, summary: "Replace a webhook's signing secret",
    returns: "{ webhook, secret } — the new secret, once; the old one stops verifying at once",
  },
  {
    method: "POST", path: "/api/webhooks/:id/test", tag: SET, summary: "Send a test event",
    description: "Sends a `ping` event now and waits for the answer.",
    returns: "{ ok, responseStatus, error }",
  },
  {
    method: "GET", path: "/api/webhooks/:id/deliveries", tag: SET, summary: "Recent deliveries of a webhook",
    returns: "{ deliveries: [{ id, event, data, status, attempts, nextAttemptAt, responseStatus, error, createdAt, deliveredAt }] } — newest first (`?limit=`, default 50)",
  },
  {
    method: "POST", path: "/api/webhooks/:id/deliveries/:deliveryId/redeliver", tag: SET, summary: "Send a failed delivery again",
    returns: "{ queued }",
  },
];
