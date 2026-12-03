/**
 * Operation declarations — the opt-in surfaces (59-IMPL): AI providers, delivery tokens, workspace settings.
 * A token reaches these only when it was issued with the matching scope / grant.
 */
import { aiModelsList, aiRoutingTest, aiSettingsSet } from "../../modules/ai/commands.js";
import { mcpTokenCreate } from "../../modules/mcp/tokens.js";
import { workspaceUpdateSettings } from "../../modules/workspace/commands.js";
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
];
