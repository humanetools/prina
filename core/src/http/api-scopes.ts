/**
 * REST access-token scopes (20-IMPL-access-token-scopes).
 *
 * A management token (pmt_mgmt_*) reaches `/api/*` only inside the resource groups it was issued
 * for, at the granted level. This table is the single place that says which path belongs to which
 * group and which requests count as reads. Everything not listed is closed to tokens — identity,
 * setup, users/roles — by design (default deny).
 *
 * Four surfaces are opt-in (59-IMPL): the knowledge surface and chatbot, AI provider settings, delivery
 * token issuance and workspace settings. A token reaches them only when it was issued with that scope;
 * no existing token gains anything.
 *
 * The scope is the surface; the token's role is the right. Both must allow a request.
 */
import { ApiScope, ApiScopeLevel, type ApiScopes } from "@prina/shared";

/** Path prefix → scope. Order matters only for overlapping prefixes (none today). */
const SCOPE_PREFIXES: ReadonlyArray<readonly [string, ApiScope]> = [
  ["/api/content/", ApiScope.Content],
  ["/api/import/", ApiScope.Content],
  ["/api/content-types", ApiScope.Schema],
  ["/api/components", ApiScope.Schema],
  ["/api/schema-org", ApiScope.Schema],
  ["/api/assets", ApiScope.Assets],
  ["/api/locales", ApiScope.Locales],
  ["/api/templates/", ApiScope.Templates],
  ["/api/taxonomies", ApiScope.Taxonomies],
  ["/api/taxonomy-nodes", ApiScope.Taxonomies],
  ["/api/knowledge", ApiScope.Knowledge],
  ["/api/ee/chatbot", ApiScope.Knowledge],
  // the knowledge base (82-IMPL): sources in, statements and entities out, questions
  ["/api/kb", ApiScope.Knowledge],
  ["/api/ai/settings", ApiScope.Ai],
  ["/api/ai/test", ApiScope.Ai],
  ["/api/ai/models", ApiScope.Ai],
  // the translation glossary — an outside system keeps it in step with its own term list
  ["/api/ai/glossary", ApiScope.Ai],
  ["/api/mcp/tokens", ApiScope.Tokens],
  ["/api/workspace-settings", ApiScope.Settings],
  // webhooks are a workspace setting: where change notifications go (70-IMPL)
  ["/api/webhooks", ApiScope.Settings],
  // rebuilding the search index is workspace upkeep
  ["/api/search/reindex", ApiScope.Settings],
  ["/api/search/status", ApiScope.Settings],
];

/**
 * POST routes that only read (the body is a query or a document to render, nothing is stored).
 * Matched on the path with `:param` segments replaced by `*`.
 */
const READ_POST_PATTERNS: ReadonlyArray<RegExp> = [
  /^\/api\/templates\/[^/]+\/preview$/,
  // 84-IMPL: checking a script changes nothing
  /^\/api\/templates\/script-check$/,
  /^\/api\/templates\/partials\/[^/]+\/render$/,
  /^\/api\/import\/parse$/,
  /^\/api\/import\/validate$/,
  /^\/api\/content\/[^/]+\/[^/]+\/traverse$/,
  // 59-IMPL: a trial question, a trial chat, a dry run of an action
  /^\/api\/knowledge\/preview$/,
  /^\/api\/ee\/chatbot\/preview$/,
  // 82-IMPL: asking and searching the knowledge base change nothing a reader sees
  /^\/api\/kb\/ask$/,
  /^\/api\/kb\/search$/,
  /^\/api\/ee\/chatbot\/actions\/[^/]+\/execute$/,
  // a spreadsheet read into glossary rows — nothing is saved
  /^\/api\/ai\/glossary\/parse$/,
];

/** The same list, for the grant mapping — one answer to "does this POST only read?" */
export const isReadPost = (path: string): boolean => READ_POST_PATTERNS.some((re) => re.test(path));

export interface RequiredScope {
  scope: ApiScope;
  level: ApiScopeLevel;
}

const pathOf = (url: string): string => {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
};

/** Which scope + level a request needs; null = the path is closed to tokens */
export function requiredScopeFor(method: string, url: string): RequiredScope | null {
  const path = pathOf(url);
  const hit = SCOPE_PREFIXES.find(([prefix]) => path === prefix.replace(/\/$/, "") || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`) || path === prefix);
  if (!hit) return null;
  const m = method.toUpperCase();
  const read = m === "GET" || m === "HEAD" || (m === "POST" && READ_POST_PATTERNS.some((re) => re.test(path)));
  return { scope: hit[1], level: read ? ApiScopeLevel.Read : ApiScopeLevel.Edit };
}

const RANK: Record<ApiScopeLevel, number> = { [ApiScopeLevel.Read]: 1, [ApiScopeLevel.Edit]: 2 };

/** Does the granted scope set cover the requirement? */
export function scopeAllows(granted: ApiScopes, required: RequiredScope): boolean {
  const level = granted[required.scope];
  return level !== undefined && RANK[level] >= RANK[required.level];
}

/** For OpenAPI (`x-prina-scope`) and tests — the same answer as the hook */
export const API_SCOPE_PREFIXES = SCOPE_PREFIXES;
