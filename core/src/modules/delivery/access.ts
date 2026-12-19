/**
 * Who may read what on the delivery plane (79-IMPL).
 *
 * Published content is public by default. A workspace, or a single type, can ask for a token instead:
 *   workspaces.settings.delivery.access      "public" (default) | "token"
 *   content_types.options.delivery.access    absent = follows the workspace | "token" | "public"
 * A type that asks for a token is "protected": its entries leave the delivery plane only for a request that
 * carries a delivery token of the workspace (`Authorization: Bearer …`) or a valid draft token.
 *
 * EVERY rule lives in this file. A public reader that forgets to ask here serves protected content to
 * anyone, so readers never look at the settings themselves:
 *   - a request for one type          → assertTypeReadable(ctx, type)
 *   - a query over several types      → readableTypeCond(ctx) (drizzle) / readableTypeSql(ctx, …) (raw SQL)
 *   - a workspace-wide answer         → assertWorkspaceReadable(ctx)
 *   - a surface for public crawlers   → crawlerTypeCond(settings) (sitemap.xml, llms.txt): public types, and
 *                                       protected types that ask to be listed (options.delivery.listed)
 *   - anything else for the open web  → publicTypeCond(settings): protected types never appear, token or not
 * test/delivery-access-leak.test.ts calls every public route without a token and fails when protected
 * content shows up anywhere — a new route is covered without anyone remembering to add it.
 */
import { sql, type SQL } from "drizzle-orm";
import { contentTypes, entries } from "../../db/schema/index.js";
import { AppError } from "../../lib/errors.js";

export type DeliveryAccess = "public" | "token";
export const DELIVERY_ACCESS = ["public", "token"] as const;

/** What a reader needs to be judged: the workspace's settings and what the request proved */
export interface AccessCtx {
  workspace: { settings: Record<string, unknown> | null | undefined };
  /** a valid draft token — sees drafts, so it sees protected content too */
  includeDraft: boolean;
  /** a valid delivery token of this workspace (or a caller that is trusted by construction, e.g. the admin preview) */
  authorized?: boolean;
  /** the token's locale scope: protected content in other languages stays closed to it */
  localeScope?: string | null;
}

const accessOf = (v: unknown): DeliveryAccess | null => (v === "token" || v === "public" ? v : null);

/** The workspace's rule — public unless it says otherwise */
export const workspaceDeliveryAccess = (settings: unknown): DeliveryAccess =>
  accessOf((settings as { delivery?: { access?: unknown } } | null | undefined)?.delivery?.access) ?? "public";

/** The type's own rule — null when it follows the workspace */
export const typeDeliveryAccess = (options: unknown): DeliveryAccess | null =>
  accessOf((options as { delivery?: { access?: unknown } } | null | undefined)?.delivery?.access);

/**
 * A protected type whose pages are public on the site all the same (the site's server reads them with a
 * token and shows them to everyone): `content_types.options.delivery.listed`. Its entries are then named in
 * sitemap.xml and llms.txt — the page's address, title and description, nothing of the entry's values and
 * no API address. Everything else about the type stays closed.
 */
export const typeListed = (options: unknown): boolean =>
  (options as { delivery?: { listed?: unknown } } | null | undefined)?.delivery?.listed === true;

/** A type whose entries need a token */
export const isProtectedType = (workspaceSettings: unknown, typeOptions: unknown): boolean =>
  (typeDeliveryAccess(typeOptions) ?? workspaceDeliveryAccess(workspaceSettings)) === "token";

/** The request may read protected content */
export const canReadProtected = (ctx: AccessCtx): boolean => ctx.authorized === true || ctx.includeDraft === true;

export class DeliveryTokenRequired extends AppError {
  constructor(what: string) {
    super(
      "DELIVERY_TOKEN_REQUIRED",
      `${what} is not public — send a delivery token of this workspace as 'Authorization: Bearer <token>'`,
      401,
    );
  }
}

/** One type was asked for by name: 401 when it is protected and the request proved nothing */
export function assertTypeReadable(ctx: AccessCtx, type: { uid: string; options: unknown }): void {
  if (isProtectedType(ctx.workspace.settings, type.options) && !canReadProtected(ctx)) {
    throw new DeliveryTokenRequired(`'${type.uid}'`);
  }
}

/** A workspace-wide answer (search, GraphQL, taxonomies, sitemap …) in a workspace that asks for a token */
export function assertWorkspaceReadable(ctx: AccessCtx): void {
  if (workspaceDeliveryAccess(ctx.workspace.settings) === "token" && !canReadProtected(ctx)) {
    throw new DeliveryTokenRequired("This workspace's content");
  }
}

/**
 * The language a token is held to on protected content of this type — null when nothing narrows it
 * (public type, draft token, or a token without a locale scope).
 */
export function protectedLocaleScope(ctx: AccessCtx, type: { options: unknown }): string | null {
  if (!isProtectedType(ctx.workspace.settings, type.options) || ctx.includeDraft) return null;
  return ctx.localeScope ?? null;
}

/** SQL: "this type is public" for a content_types.options expression, under the workspace's rule */
function publicSql(workspaceSettings: unknown, options: SQL): SQL {
  return workspaceDeliveryAccess(workspaceSettings) === "token"
    ? sql`(${options} -> 'delivery' ->> 'access') = 'public'`
    : sql`COALESCE(${options} -> 'delivery' ->> 'access', 'public') <> 'token'`;
}

/**
 * Raw-SQL condition for a query over several types: keeps what this request may read. `options` is the
 * content_types.options column as the query names it, `locale` the entries.locale column.
 * Returns `TRUE` when nothing has to be held back.
 */
export function readableTypeSql(ctx: AccessCtx, options: SQL, locale: SQL): SQL {
  const pub = publicSql(ctx.workspace.settings, options);
  if (!canReadProtected(ctx)) return pub;
  if (ctx.includeDraft || !ctx.localeScope) return sql`TRUE`;
  return sql`(${pub} OR ${locale} = ${ctx.localeScope})`;
}

/** The same for drizzle queries that join `content_types` and `entries` — undefined when nothing is held back */
export function readableTypeCond(ctx: AccessCtx): SQL | undefined {
  if (canReadProtected(ctx) && (ctx.includeDraft || !ctx.localeScope)) return undefined;
  return readableTypeSql(ctx, sql`${contentTypes.options}`, sql`${entries.locale}`);
}

/**
 * Types that are public, whoever asks — for what is made for the open web (sitemap.xml, llms.txt, the
 * public chatbot's knowledge, Flow pages). A token does not put protected content there.
 */
export const publicTypeCond = (workspaceSettings: unknown): SQL => publicSql(workspaceSettings, sql`${contentTypes.options}`);

/**
 * Types a crawler surface names (sitemap.xml, llms.txt): the public ones, and protected ones that ask to be
 * listed. Whoever asks — a token adds nothing here.
 */
export const crawlerTypeCond = (workspaceSettings: unknown): SQL =>
  sql`(${publicSql(workspaceSettings, sql`${contentTypes.options}`)} OR (${contentTypes.options} -> 'delivery' ->> 'listed') = 'true')`;
export const publicTypeSql = (workspaceSettings: unknown, options: SQL): SQL => publicSql(workspaceSettings, options);

/**
 * SQL: "this type is protected", for queries that do not have the workspace's settings at hand (workers,
 * edition code that feeds public answers — the chatbot's knowledge, Flow pages). `ct` is the alias the
 * query gives `content_types`; the workspace's rule is read with a subquery.
 */
export function protectedTypeAliasSql(ct = "ct"): SQL {
  const a = sql.raw(ct);
  return sql`COALESCE(${a}.options -> 'delivery' ->> 'access', (SELECT w.settings -> 'delivery' ->> 'access' FROM workspaces w WHERE w.id = ${a}.workspace_id), 'public') = 'token'`;
}
