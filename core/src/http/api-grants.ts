/**
 * REST access-token grants (20-IMPL-access-token-scopes).
 *
 * A management token issued as an access token carries `grants` — area ▸ item ▸ read|edit,
 * optionally narrowed to content types. This module is the single source for:
 *  - which route needs which item/level (and, for content routes, which type)      → the hook
 *  - which permission rows a grant list amounts to                                    → RBAC
 * Everything not listed is closed to tokens by design (identity, setup, users/roles). The knowledge
 * surface, AI settings, delivery tokens and workspace settings are opt-in items (59-IMPL).
 */
import {
  ApiGrantItem,
  ApiGrantLevel,
  PermissionAction,
  SystemSubject,
  type ApiGrant,
} from "@prina/shared";
import { isReadPost } from "./api-scopes.js";

export interface GrantRequirement {
  item: ApiGrantItem;
  level: ApiGrantLevel;
  /** content routes: the type in the path, matched against a grant's `types` */
  typeUid?: string;
}

const pathOf = (url: string) => { const q = url.indexOf("?"); return q === -1 ? url : url.slice(0, q); };
const isRead = (m: string) => m === "GET" || m === "HEAD";

/** Which item + level a request needs; null = the path is closed to tokens */
export function requiredGrantFor(method: string, url: string): GrantRequirement | null {
  const path = pathOf(url);
  const m = method.toUpperCase();
  const rw = isRead(m) ? ApiGrantLevel.Read : ApiGrantLevel.Edit;

  // CTB — content types (+ schema.org vocabulary lookups) and components
  if (/^\/api\/content-types(\/|$)/.test(path) || /^\/api\/schema-org(\/|$)/.test(path)) {
    return { item: ApiGrantItem.ContentTypes, level: rw };
  }
  if (/^\/api\/components(\/|$)/.test(path)) return { item: ApiGrantItem.Components, level: rw };

  // Content — entries per type; transition is its own item; draft preview links read entries
  const content = /^\/api\/content\/([^/]+)(\/[^/]+)?(\/[^/]+)?/.exec(path);
  if (content) {
    const typeUid = decodeURIComponent(content[1]!);
    if (path.endsWith("/transition")) return { item: ApiGrantItem.Publish, level: ApiGrantLevel.Edit, typeUid };
    return { item: ApiGrantItem.Entries, level: rw, typeUid };
  }
  if (path === "/api/delivery/draft-token") return { item: ApiGrantItem.Entries, level: ApiGrantLevel.Read };
  if (/^\/api\/import(\/|$)/.test(path)) return { item: ApiGrantItem.Import, level: ApiGrantLevel.Edit };

  if (/^\/api\/assets(\/|$)/.test(path)) return { item: ApiGrantItem.Assets, level: rw };
  if (/^\/api\/templates\//.test(path)) {
    // preview only renders — a read
    return { item: ApiGrantItem.Templates, level: path.endsWith("/preview") || path.endsWith("/script-check") ? ApiGrantLevel.Read : rw };
  }
  if (/^\/api\/locales(\/|$)/.test(path)) return { item: ApiGrantItem.Locales, level: rw };
  if (/^\/api\/taxonomies(\/|$)/.test(path) || /^\/api\/taxonomy-nodes(\/|$)/.test(path)) return { item: ApiGrantItem.Taxonomies, level: rw };

  // Opt-in surfaces (59-IMPL). A POST that only reads (a trial question, a dry run) is a read here too.
  const opsLevel = m === "POST" && isReadPost(path) ? ApiGrantLevel.Read : rw;
  if (/^\/api\/knowledge(\/|$)/.test(path) || /^\/api\/ee\/chatbot(\/|$)/.test(path) || /^\/api\/kb(\/|$)/.test(path)) return { item: ApiGrantItem.Knowledge, level: opsLevel };
  if (/^\/api\/ai\/(settings|test|models|glossary)(\/|$)/.test(path)) return { item: ApiGrantItem.AiSettings, level: opsLevel };
  if (/^\/api\/mcp\/tokens(\/|$)/.test(path)) return { item: ApiGrantItem.Tokens, level: rw };
  if (path === "/api/workspace-settings" || path === "/api/search/reindex" || path === "/api/search/status" || /^\/api\/webhooks(\/|$)/.test(path)) return { item: ApiGrantItem.WorkspaceSettings, level: rw };
  return null;
}

/**
 * A request for the entries of a form type asks for `forms`, not for what the path says (76-IMPL).
 * The path alone cannot tell — `isForm` answers for the type in it (the auth hook looks it up).
 */
export function requirementForKind(req: GrantRequirement | null, isForm: (typeUid: string) => boolean): GrantRequirement | null {
  if (!req?.typeUid || !isForm(req.typeUid)) return req;
  if (req.item !== ApiGrantItem.Entries && req.item !== ApiGrantItem.Publish && req.item !== ApiGrantItem.Import) return req;
  return { item: ApiGrantItem.Forms, level: req.item === ApiGrantItem.Entries ? req.level : ApiGrantLevel.Edit, typeUid: req.typeUid };
}

/** What a token's grants let it do with form entries — the strongest `forms` grant, or nothing */
export function formsAccessOfGrants(grants: ApiGrant[]): { level: "read" | "edit"; types?: string[] } | undefined {
  const mine = grants.filter((g) => g.item === ApiGrantItem.Forms);
  if (mine.length === 0) return undefined;
  const best = mine.find((g) => g.level === ApiGrantLevel.Edit) ?? mine[0]!;
  return { level: best.level, ...(best.types && best.types.length > 0 ? { types: best.types } : {}) };
}

const RANK: Record<ApiGrantLevel, number> = { [ApiGrantLevel.Read]: 1, [ApiGrantLevel.Edit]: 2 };

/** The grant that satisfies the requirement, or null */
export function matchGrant(grants: ApiGrant[], req: GrantRequirement): ApiGrant | null {
  return (
    grants.find(
      (g) =>
        g.item === req.item &&
        RANK[g.level] >= RANK[req.level] &&
        (!req.typeUid || !g.types || g.types.includes(req.typeUid)),
    ) ?? null
  );
}

export interface GrantPermissionRow { action: string; subject: string; fields: null; locales: null }
const row = (action: string, subject: string): GrantPermissionRow => ({ action, subject, fields: null, locales: null });
const CRUD = [PermissionAction.Create, PermissionAction.Read, PermissionAction.Update, PermissionAction.Delete];

/** Concrete actions a grant confers (used both to build rows and to check the issuer's ceiling) */
export function actionsOf(g: ApiGrant): string[] {
  switch (g.item) {
    case ApiGrantItem.Publish: return [PermissionAction.Transition, PermissionAction.Publish];
    case ApiGrantItem.Import: return [PermissionAction.Create];
    default: return g.level === ApiGrantLevel.Read ? [PermissionAction.Read] : CRUD;
  }
}

/** Subjects a grant covers */
export function subjectsOf(g: ApiGrant): string[] {
  switch (g.item) {
    case ApiGrantItem.ContentTypes: return [SystemSubject.ContentTypeBuilder];
    case ApiGrantItem.Components: return [SystemSubject.Components];
    case ApiGrantItem.Entries:
    case ApiGrantItem.Publish:
    case ApiGrantItem.Import:
      return g.types && g.types.length > 0 ? g.types.map((t) => `content:${t}`) : ["content:*"];
    case ApiGrantItem.Assets: return [SystemSubject.Media];
    case ApiGrantItem.Templates:
      return g.level === ApiGrantLevel.Edit ? [SystemSubject.Templates, SystemSubject.TemplateScript] : [SystemSubject.Templates];
    case ApiGrantItem.Locales: return [SystemSubject.Locales];
    case ApiGrantItem.Taxonomies: return [SystemSubject.Taxonomy];
    // The operations items share the Settings subject; which routes each reaches is decided by the path above.
    // Knowledge also carries the console subject: its preview runs as a reader would.
    case ApiGrantItem.Knowledge: return [SystemSubject.Settings, SystemSubject.McpConsole];
    case ApiGrantItem.AiSettings: return [SystemSubject.Settings];
    case ApiGrantItem.Tokens: return [SystemSubject.McpConsole];
    case ApiGrantItem.WorkspaceSettings: return [SystemSubject.Settings];
    // no permission rows: the right to form entries is the grant itself, checked where it is used (rbac formGate)
    case ApiGrantItem.Forms: return [];
  }
}

/** Grants → permission rows the RBAC matcher understands — the token's whole right set */
export function permissionsFromGrants(grants: ApiGrant[]): GrantPermissionRow[] {
  const out: GrantPermissionRow[] = [];
  for (const g of grants) for (const subject of subjectsOf(g)) for (const action of actionsOf(g)) out.push(row(action, subject));
  return out;
}
