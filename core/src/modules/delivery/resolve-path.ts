/**
 * Which entry lives at this path? (71-IMPL-cloud-sites §6-1)
 *
 * A content type says where its entries live on the site (`seo.urlPattern`, e.g. "/products/{slug}"), and
 * delivery has always turned an entry into its URL. This is the way back: a front end that receives a
 * request for a path asks which entry to show — it no longer has to keep its own table of routes.
 *
 * Only published entries are found (drafts with a draft token, like the rest of delivery), and only through
 * types whose SEO is switched on. The most specific pattern wins: "/products/sale" before "/products/{slug}".
 */
import { and, eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { contentTypes, entries, locales } from "../../db/schema/index.js";
import { localeFromSegment, resolveOwnUrl, seoTypeOptions, workspaceSeoSettings } from "../../delivery/seo.js";
import { ValidationError } from "../../lib/errors.js";
import type { FilterSpec } from "./filters.js";
import { deliveryList, type DeliveryCtx } from "./service.js";
import { notFormKind } from "../content-type/kinds.js";
import { canReadProtected, isProtectedType } from "./access.js";

const TOKEN = /\{([a-zA-Z0-9_-]+)\}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ResolvedPath {
  type: string;
  id: string;
  documentId: string;
  locale: string;
  /** The entry's own absolute URL — null until the workspace has a site address */
  url: string | null;
  /**
   * Every language version of the same document that delivery would serve (this one included), with its
   * own URL — what a front end needs for hreflang without resolving the path once per language.
   * Versions without a URL are left out.
   */
  alternates: Array<{ locale: string; url: string }>;
}

/** "/a/b/" and "/a/b?x=1#y" are the same place as "/a/b"; anything not starting with "/" is not a path */
export function normalizePath(raw: string): string | null {
  const path = raw.split(/[?#]/)[0] ?? "";
  if (!path.startsWith("/") || path.includes("//")) return null;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

interface Compiled {
  regex: RegExp;
  tokens: string[];
  /** How much of the pattern is fixed text — more of it means a more specific pattern */
  literal: number;
}

export function compileUrlPattern(pattern: string): Compiled {
  const tokens: string[] = [];
  let literal = 0;
  let source = "";
  let last = 0;
  const clean = pattern.length > 1 ? pattern.replace(/\/+$/, "") : pattern;
  for (const m of clean.matchAll(TOKEN)) {
    const text = clean.slice(last, m.index);
    literal += text.length;
    source += text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^/]+?)";
    tokens.push(m[1]!);
    last = m.index + m[0].length;
  }
  const tail = clean.slice(last);
  literal += tail.length;
  source += tail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { regex: new RegExp(`^${source}$`), tokens, literal };
}

const decode = (v: string): string | null => {
  try {
    return decodeURIComponent(v);
  } catch {
    return null;
  }
};

export async function resolveDeliveryPath(ctx: DeliveryCtx, rawPath: string, preferredLocale?: string): Promise<ResolvedPath | null> {
  const path = normalizePath(rawPath);
  if (path === null) throw new ValidationError("`path` must be a site path starting with / (e.g. /products/blue-chair)");

  const types = await ctx.db
    .select({ uid: contentTypes.uid, options: contentTypes.options })
    .from(contentTypes)
    .where(and(eq(contentTypes.workspaceId, ctx.workspace.id), notFormKind));

  const candidates = types
    // a path of a protected type resolves only for a request that may read it (79-IMPL) — to anyone else
    // it is a path where nothing lives
    .filter((t) => canReadProtected(ctx) || !isProtectedType(ctx.workspace.settings, t.options))
    .map((t) => {
      const seo = seoTypeOptions(t.options);
      if (!seo?.enabled || !seo.urlPattern) return null;
      const compiled = compileUrlPattern(seo.urlPattern);
      const match = compiled.regex.exec(path);
      return match ? { uid: t.uid, seo, compiled, match } : null;
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .sort((a, b) => b.compiled.literal - a.compiled.literal || a.uid.localeCompare(b.uid));
  if (candidates.length === 0) return null;

  const workspaceSeo = workspaceSeoSettings(ctx.workspace.settings);
  let defaultLocale: string | null | undefined;

  for (const c of candidates) {
    let locale = preferredLocale;
    const filters: FilterSpec[] = [];
    const extra: SQL[] = [];
    let usable = true;
    c.compiled.tokens.forEach((token, i) => {
      const value = decode(c.match[i + 1]!);
      if (value === null) usable = false;
      // a site path may spell the language its own way ("/kr/…" for ko — workspace seo.localePaths)
      else if (token === "locale") locale = localeFromSegment(workspaceSeo, value);
      else if (token === "id" || token === "documentId") {
        if (!UUID.test(value)) usable = false;
        else extra.push(eq(token === "id" ? entries.id : entries.documentId, value));
      } else filters.push({ field: token, op: "$eq", raw: value });
    });
    if (!usable) continue;

    let found;
    try {
      found = await deliveryList(ctx, c.uid, locale, { page: 1, pageSize: 20 }, filters, undefined, extra);
    } catch (e) {
      // a pattern naming a field that cannot be matched on (or no longer exists) finds nothing — it is not the caller's mistake
      if (e instanceof ValidationError) continue;
      throw e;
    }
    if (found.items.length === 0) continue;

    let item = found.items[0]!;
    if (found.items.length > 1 && !locale) {
      // the same path in several languages (a pattern without {locale}): the workspace's default language answers
      if (defaultLocale === undefined) {
        const [d] = await ctx.db
          .select({ code: locales.code })
          .from(locales)
          .where(and(eq(locales.workspaceId, ctx.workspace.id), eq(locales.isDefault, true)))
          .limit(1);
        defaultLocale = d?.code ?? null;
      }
      item = found.items.find((x) => x.locale === defaultLocale) ?? item;
    }
    const urlOf = (e: typeof item): string | null =>
      resolveOwnUrl({
        seo: e.seo,
        typeOptions: c.seo,
        workspaceSeo,
        entry: { id: e.id, documentId: e.documentId, locale: e.locale },
        values: e.values as Record<string, unknown>,
      } as Parameters<typeof resolveOwnUrl>[0]);
    // The same document in every language delivery serves (published only — or drafts with a draft token)
    const versions = await deliveryList(ctx, c.uid, undefined, { page: 1, pageSize: 100 }, [], undefined, [eq(entries.documentId, item.documentId)]);
    const alternates = versions.items
      .map((v) => ({ locale: v.locale, url: urlOf(v) }))
      .filter((a): a is { locale: string; url: string } => a.url !== null)
      .sort((a, b) => a.locale.localeCompare(b.locale));
    return {
      type: c.uid,
      id: item.id,
      documentId: item.documentId,
      locale: item.locale,
      url: urlOf(item),
      alternates,
    };
  }
  return null;
}
