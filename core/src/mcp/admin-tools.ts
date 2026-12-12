/**
 * Management-plane tools for what used to need the admin screens (59-IMPL):
 *
 *  - taxonomies and filing an entry under their nodes — on a knowledge workspace that filing is
 *    "who may read this", so an agent that writes knowledge has to be able to set it;
 *  - AI provider settings (language model, embeddings) — opt-in;
 *  - delivery tokens (issue / list / revoke) — opt-in, and never a management token.
 *
 * The two opt-in groups are offered only to a session whose token was issued with the matching scope
 * (`ai`, `tokens`) — the same choice that opens the REST routes. Read level offers the reads only.
 */
import { ApiScope, ApiScopeLevel, McpPlane, type ApiScopes } from "@prina/shared";
import type { CommandCtx } from "../commands/context.js";
import { aiModelsList, aiRoutingTest, aiSettingsGet, aiSettingsSet } from "../modules/ai/commands.js";
import { entrySetTaxonomies } from "../modules/entry/document-commands.js";
import { mcpTokenCreate, mcpTokenList, mcpTokenRevoke } from "../modules/mcp/tokens.js";
import { taxonomyCreate, taxonomyList, taxonomyNodeCreate, taxonomyNodeDelete, taxonomyNodeReorder, taxonomyNodeUpdate, taxonomyTree } from "../modules/taxonomy/commands.js";
import { addCommandTool, inputSchemaOf, type AddTool } from "./command-tool.js";

/** What the session may reach of the opt-in groups: "all" for the admin's tool viewer, else the token's scopes */
export type OptInAccess = "all" | ApiScopes;

const levelOf = (access: OptInAccess, scope: ApiScope): ApiScopeLevel | null =>
  access === "all" ? ApiScopeLevel.Edit : (access[scope] ?? null);

export function addAdminTools(add: AddTool, ctx: CommandCtx, access: OptInAccess): void {
  // ── Taxonomies ──
  addCommandTool(add, ctx, "taxonomy_list", "List the workspace's taxonomies (classification trees).", taxonomyList);
  addCommandTool(add, ctx, "taxonomy_tree", "One taxonomy with its node tree — ids, names, slugs and paths. A node's path is what scopes are written with (`<taxonomyUid>:<path>`).", taxonomyTree);
  addCommandTool(add, ctx, "taxonomy_create", "Create a taxonomy.", taxonomyCreate);
  addCommandTool(add, ctx, "taxonomy_node_create", "Add a node to a taxonomy (parentId null = top level).", taxonomyNodeCreate);
  addCommandTool(add, ctx, "taxonomy_node_update", "Rename a node or change its slug, attributes or position among its siblings.", taxonomyNodeUpdate);
  addCommandTool(add, ctx, "taxonomy_node_reorder", "Set the order of all children of one parent (parentId null = top level): nodeIds in the new order.", taxonomyNodeReorder);
  addCommandTool(add, ctx, "taxonomy_node_delete", "Delete a node (its children and attachments go with it; entries stay).", taxonomyNodeDelete);
  addCommandTool(
    add, ctx, "entry_set_taxonomies",
    "Replace the taxonomy nodes an entry is filed under (send the full list). On a knowledge workspace this decides who may read the entry: a scoped token reads only entries filed at or under its nodes.",
    entrySetTaxonomies,
  );

  // ── AI providers (opt-in: scope `ai`) ──
  const ai = levelOf(access, ApiScope.Ai);
  if (ai) {
    addCommandTool(add, ctx, "ai_settings_get", "The language-model and embedding providers in use, their order and health. A key's value is never returned — only a masked hint.", aiSettingsGet);
  }
  if (ai === ApiScopeLevel.Edit) {
    // asking a provider with a key is part of setting it up — the command takes the settings update right
    addCommandTool(add, ctx, "ai_models", "The models a provider offers, asked with a key you pass or one already stored.", aiModelsList);
    addCommandTool(add, ctx, "ai_settings_update", "Set the language-model / embedding providers and their keys. Keys are stored and never read back in full; switching the embedding provider re-indexes the knowledge.", aiSettingsSet);
    addCommandTool(add, ctx, "ai_test", "Call the configured providers in order and report which answered.", aiRoutingTest);
  }

  // ── Delivery tokens (opt-in: scope `tokens`) ──
  const tokens = levelOf(access, ApiScope.Tokens);
  if (tokens) {
    addCommandTool(add, ctx, "delivery_token_list", "List the workspace's tokens (name, plane, scopes, last use). Token values are never returned.", mcpTokenList);
  }
  if (tokens === ApiScopeLevel.Edit) {
    add(
      {
        name: "delivery_token_create",
        description:
          "Issue a delivery (read-only) token. `knowledgeScope` limits it to entries filed at or under taxonomy nodes (`<taxonomyUid>:<path>`; same taxonomy = either, different taxonomies = all) — knowledge workspaces only. " +
          "The token value is in this response and is never shown again. A session cannot issue management tokens.",
        inputSchema: inputSchemaOf(mcpTokenCreate as never, ["plane", "roleId", "scopes", "grants"]),
      },
      (args) => mcpTokenCreate.run({ name: args.name, localeScope: args.localeScope, knowledgeScope: args.knowledgeScope, plane: McpPlane.Delivery }, ctx),
    );
    addCommandTool(add, ctx, "delivery_token_revoke", "Revoke a delivery token by id. It stops working at once.", mcpTokenRevoke);
  }
}
