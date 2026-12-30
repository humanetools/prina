/**
 * Delivery service (T5.2) — lookup/render for the public serving path.
 * Read-only public plane outside the command pipeline (published only; draft via token).
 */
import { createHash } from "node:crypto";
import { and, desc, eq, isNull, count, sql, type SQL } from "drizzle-orm";
import { ContentTypeKind, EntryStatus, FieldType, type ContentTypeDefinition } from "@prina/shared";
import {
  contentTypes,
  entries,
  locales,
  templatePartials,
  templates,
  workspaces,
} from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";
import type { Services } from "../../commands/context.js";
import { NotFoundError } from "../../lib/errors.js";
import { notFormKind } from "../content-type/kinds.js";
import { buildFilterConditions, type FilterSpec } from "./filters.js";
import { renderLiquid } from "../../delivery/liquid.js";
import { addImageSrcsets } from "./srcset.js";
import { populateValuesList } from "./populate.js";
import { scopeCss } from "../../delivery/css-scope.js";
import { interpolateUrlPattern, localePathsOf, seoTypeOptions, workspaceSeoSettings } from "../../delivery/seo.js";
import { buildGaListPayloads, buildGaPayloads, resolveMarket, ga4ConfigSchema, usesItemSources, type GaRuntimePayload } from "../../delivery/ga4.js";
import { embedGaHtml, embedGaRuntime, fragmentRuntime } from "../../delivery/runtime.js";
import { resolveEffectiveValues, findVariantAxisField } from "../entry/variants.js";
import { workingCopy } from "../entry/revision.js";
import { assertTypeReadable, protectedLocaleScope } from "./access.js";
import { loadCurrentPartials, partialSourceMap, usedPartialCss } from "../template/partial-commands.js";
import { runsUnderRunner, scriptPolicyOf, unitKey } from "../../content/script-contract.js";
import { markUnit, policyTag, scriptRunnerUrl, wrapUnitScript } from "../../delivery/script-units.js";
import { hasRawFrames, RAW_FRAME_RUNTIME } from "../../content/raw-output.js";

export interface DeliveryCtx {
  db: Db;
  services: Services;
  workspace: { id: string; slug: string; settings: Record<string, unknown> };
  includeDraft: boolean;
  /**
   * The request carried a valid delivery token of this workspace, or the caller is trusted by construction
   * (the admin preview, the token-authenticated MCP plane) — it may read protected content (79-IMPL).
   * Absent = an anonymous public request.
   */
  authorized?: boolean;
  /** the delivery token's locale scope — protected content in other languages stays closed to it */
  localeScope?: string | null;
}

export async function resolveWorkspace(db: Db, slug: string): Promise<DeliveryCtx["workspace"]> {
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
  if (!ws) throw new NotFoundError(`Workspace '${slug}' not found`);
  return { id: ws.id, slug: ws.slug, settings: ws.settings };
}

/**
 * With a valid draft token a published entry shows its saved changes (78-IMPL) — what the editors are
 * previewing. Without one the row is returned as stored: `values` is what is live. Filters and sorting always
 * run over the live values.
 */
export function previewRow<T extends typeof entries.$inferSelect>(ctx: DeliveryCtx, row: T): T {
  return ctx.includeDraft ? workingCopy(row) : row;
}

export async function getDeliveryType(ctx: DeliveryCtx, typeUid: string) {
  return getType(ctx, typeUid);
}

/**
 * The type behind every request for content by type — list, single entry, render, field file. A protected
 * type answers 401 here unless the request may read it (79-IMPL), so none of those paths can forget to ask.
 */
async function getType(ctx: DeliveryCtx, typeUid: string) {
  const type = await findType(ctx, typeUid);
  assertTypeReadable(ctx, type);
  return type;
}

/** The type itself, whoever asks — only for what is not content (a template's stylesheet and script) */
async function findType(ctx: DeliveryCtx, typeUid: string) {
  const [type] = await ctx.db
    .select()
    .from(contentTypes)
    // A form type does not exist on the public plane — not for a draft token either (76-IMPL)
    .where(and(eq(contentTypes.workspaceId, ctx.workspace.id), eq(contentTypes.uid, typeUid), notFormKind))
    .limit(1);
  if (!type) throw new NotFoundError(`Type '${typeUid}' not found`);
  return type;
}

/** JSON mode ①: list (published only; everything with a draft token) */
export interface DeliveryListPage {
  /** 1-based */
  page: number;
  /** capped at 100 per request */
  pageSize: number;
}

/** Sort key (18-IMPL GraphQL orderBy) — meta columns or a top-level value field */
export interface DeliverySort {
  field: string;
  dir: "asc" | "desc";
  /** number fields sort numerically (jsonb_typeof guard — non-numbers sort last) */
  numeric?: boolean;
}

export async function deliveryList(
  ctx: DeliveryCtx,
  typeUid: string,
  locale?: string,
  paging?: DeliveryListPage,
  filters?: FilterSpec[],
  sort?: DeliverySort[],
  /** Conditions built elsewhere over `entries` (taxonomy membership — 22-IMPL) */
  extraConds?: SQL[],
) {
  const type = await getType(ctx, typeUid);
  const conds: SQL[] = [
    eq(entries.contentTypeId, type.id),
    isNull(entries.parentEntryId),
  ];
  if (!ctx.includeDraft) conds.push(eq(entries.status, EntryStatus.Published));
  if (locale) conds.push(eq(entries.locale, locale));
  // a token held to one language reads a protected type in that language only (79-IMPL)
  const scope = protectedLocaleScope(ctx, type);
  if (scope) conds.push(eq(entries.locale, scope));
  if (filters?.length) {
    conds.push(...buildFilterConditions(type.definition as ContentTypeDefinition, filters));
  }
  if (extraConds?.length) conds.push(...extraConds);
  const where = and(...conds);
  const page = Math.max(1, paging?.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, paging?.pageSize ?? 100));
  const [totalRow] = await ctx.db
    .select({ value: count() })
    .from(entries)
    .where(where);
  const fieldNames = new Set((type.definition as ContentTypeDefinition).fields.map((f) => f.name));
  const orderExprs: SQL[] = (sort ?? [])
    .filter((s) => s.field === "publishedAt" || s.field === "updatedAt" || fieldNames.has(s.field))
    .map((s) => {
      const dir = s.dir === "asc" ? sql`ASC` : sql`DESC`;
      if (s.field === "publishedAt") return sql`${entries.publishedAt} ${dir} NULLS LAST`;
      if (s.field === "updatedAt") return sql`${entries.updatedAt} ${dir}`;
      const node = sql`${entries.values} -> ${s.field}`;
      return s.numeric
        ? sql`(CASE WHEN jsonb_typeof(${node}) = 'number' THEN (${node})::numeric END) ${dir} NULLS LAST`
        : sql`(${entries.values} ->> ${s.field}) ${dir} NULLS LAST`;
    });
  const rows = (
    await ctx.db
      .select()
      .from(entries)
      .where(where)
      // id tiebreaker keeps pages stable when publishedAt ties (bulk publishes share a timestamp)
      .orderBy(...orderExprs, desc(entries.publishedAt), desc(entries.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize)
  ).map((r) => previewRow(ctx, r));
  const items = rows.map((e) => ({
    id: e.id,
    documentId: e.documentId,
    locale: e.locale,
    status: e.status,
    publishedAt: e.publishedAt,
    updatedAt: e.updatedAt,
    values: e.values,
    /** SEO record — public metadata; canonical overrides feed list url resolution */
    seo: e.seo ?? null,
  }));
  return { items, total: totalRow?.value ?? 0, page, pageSize };
}

export interface ResolvedEntry {
  type: typeof contentTypes.$inferSelect;
  entry: typeof entries.$inferSelect;
  values: Record<string, unknown>;
}

export async function deliveryGet(
  ctx: DeliveryCtx,
  typeUid: string,
  entryId: string,
): Promise<ResolvedEntry> {
  const type = await getType(ctx, typeUid);
  const [stored] = await ctx.db
    .select()
    .from(entries)
    .where(and(eq(entries.contentTypeId, type.id), eq(entries.id, entryId)))
    .limit(1);
  if (!stored) throw new NotFoundError("Entry not found");
  const entry = previewRow(ctx, stored);
  if (!ctx.includeDraft && entry.status !== EntryStatus.Published) {
    // Avoid revealing existence — respond 404
    throw new NotFoundError("Entry not found");
  }
  const scope = protectedLocaleScope(ctx, type);
  if (scope && entry.locale !== scope) throw new NotFoundError("Entry not found");
  let parent = null;
  if (entry.parentEntryId) {
    const [p] = await ctx.db
      .select()
      .from(entries)
      .where(eq(entries.id, entry.parentEntryId))
      .limit(1);
    parent = p ?? null;
  }
  const values = resolveEffectiveValues(type.definition, entry, parent);
  const axis = findVariantAxisField(type.definition);
  if (axis) delete values[axis.name];
  return { type, entry, values };
}

export interface RenderedFragment {
  /** Mode ②: finished fragment for SSR (links + runtime included) */
  fragment: string;
  /** Mode ③: raw materials for embed */
  html: string;
  css: string;
  js: string;
  ga: ReturnType<typeof buildGaPayloads>;
  templateVersion: number;
  /** Partials the render used that carry script.js (39-IMPL) — served version-pinned like template assets */
  partials: Array<{ name: string; version: number }>;
  /** Script policy on (84-IMPL): `js` hands the scripts to this runner — the page loads it once */
  scriptRunner?: string;
}

/** `{% render %}` present — only then is the partial table read for a render */
const USES_PARTIALS = /\{%-?\s*render\b/;

export interface RenderOptions {
  /**
   * `?populate=1` on the render path — relations/media in the Liquid scope become inline objects
   * (relation targets carry `values`, depth 1) so a section template can draw a referenced list
   * without a consumer-side compose step. GA payloads still read the raw values.
   */
  populate?: boolean;
}

/** Shared render for modes ②③ */
export async function renderDelivery(
  ctx: DeliveryCtx,
  resolved: ResolvedEntry,
  /** ?market= — selects the currency/GTM container when the site serves markets separately */
  market?: string,
  options: RenderOptions = {},
): Promise<RenderedFragment> {
  const [template] = await ctx.db
    .select()
    .from(templates)
    .where(and(eq(templates.contentTypeId, resolved.type.id), eq(templates.isCurrent, true)))
    .limit(1);
  if (!template) {
    throw new NotFoundError(`Type '${resolved.type.uid}' has no published template`);
  }

  const scopeValues = options.populate
    ? (await populateValuesList(ctx, resolved.type.definition, [resolved.values], { withValues: true }))[0]!
    : resolved.values;
  // Partials (39-IMPL): the page template dispatches blocks to `{% render blk.__component %}`.
  // Only the partials a render actually touched contribute their script.js.
  const partialRows = USES_PARTIALS.test(template.liquid)
    ? await loadCurrentPartials(ctx.db, ctx.workspace.id)
    : [];
  const usedNames = new Set<string>();
  // Script policy (84-IMPL): on → each script is a unit; its markup is marked and the script goes to the runner
  const policy = scriptPolicyOf(ctx.workspace.settings);
  const sandboxed = runsUnderRunner(policy);
  const typeUnit = unitKey("type", resolved.type.uid);
  const rendered = await renderLiquid({
    liquid: template.liquid,
    scope: {
      entry: {
        id: resolved.entry.id,
        locale: resolved.entry.locale,
        status: resolved.entry.status,
      },
      values: scopeValues,
      type: { uid: resolved.type.uid, name: resolved.type.name },
    },
    storage: ctx.services.storage,
    partials: partialSourceMap(partialRows),
    onPartialUsed: (name) => usedNames.add(name),
    rawOutput: policy.raw,
    ...(sandboxed ? { unitPartials: new Set(partialRows.filter((p) => p.js.trim() !== "").map((p) => p.name)) } : {}),
  });
  // images at the rendered width get a srcset — the browser picks by displayed size and screen density
  const withSrcsets = await addImageSrcsets(ctx.db, ctx.workspace.id, rendered);
  const html = sandboxed && template.js.trim() ? markUnit(withSrcsets, typeUnit) : withSrcsets;
  // Used partials carry their own style.css / script.js (40-IMPL component markup): both are
  // version-pinned URLs in the fragment, and inlined after the template's own in embed mode.
  const usedPartials = partialRows
    .filter((p) => usedNames.has(p.name) && (p.js.trim() !== "" || p.css.trim() !== ""))
    .sort((a, b) => a.name.localeCompare(b.name));
  const partialBase = (name: string, version: number) => `/delivery/templates/partials/${name}/v${version}`;

  const gaConfig = ga4ConfigSchema.parse(template.events ?? {});
  // Per-market currency/GTM container (§ GA4 markets) — ?market= wins, else the entry locale
  const mk = resolveMarket(ctx.workspace.settings, market, resolved.entry.locale);
  // an event that takes its items from a relation field reads the related entries' values (83-IMPL)
  const gaPopulated = !usesItemSources(gaConfig)
    ? undefined
    : options.populate
      ? scopeValues
      : (await populateValuesList(ctx, resolved.type.definition, [resolved.values], { withValues: true }))[0]!;
  const ga = {
    ...buildGaPayloads(gaConfig, resolved.values, mk.currency, gaPopulated),
    market: mk.market,
    ...(mk.containerId ? { containerId: mk.containerId } : {}),
  };

  const hasScripts = template.js.trim() !== "" || usedPartials.some((p) => p.js.trim() !== "");
  const wrapped = sandboxed ? `?p=${policyTag(policy)}` : "";
  const scopeClass = `hub-${resolved.type.uid}`;
  const rootId = `prina-${resolved.entry.id}`;
  const base = `/delivery/templates/${resolved.type.uid}/v${template.version}`;
  const fragment = [
    `<div id="${rootId}" class="${scopeClass}" data-prina-entry="${resolved.entry.id}">`,
    `<link rel="stylesheet" href="${base}/style.css">`,
    ...usedPartials
      .filter((p) => p.css.trim() !== "")
      .map((p) => `<link rel="stylesheet" href="${partialBase(p.name, p.version)}/style.css">`),
    html,
    // frames made from `| raw` output (84-IMPL) report their height; this sizes them
    hasRawFrames(html) ? `<script>${RAW_FRAME_RUNTIME}</script>` : "",
    `<script type="application/json" class="prina-ga-config">${JSON.stringify(ga)}</script>`,
    `<script>${fragmentRuntime(rootId)}</script>`,
    // under the policy the runner comes first, and each script URL carries the policy it was wrapped for
    sandboxed && hasScripts ? `<script defer src="${scriptRunnerUrl()}"></script>` : "",
    template.js.trim() ? `<script defer src="${base}/script.js${wrapped}"></script>` : "",
    ...usedPartials
      .filter((p) => p.js.trim() !== "")
      .map((p) => `<script defer src="${partialBase(p.name, p.version)}/script.js${wrapped}"></script>`),
    `</div>`,
  ].join("\n");

  // A type that has events carries them inside the embed html too, with the runtime in `js` (hand-off-37):
  // a site that places the html itself never sees the `ga` field. No events → the html is as it was.
  const hasEvents = gaConfig.events.length > 0;
  return {
    fragment,
    html: hasEvents ? embedGaHtml(html, resolved.entry.id, ga) : html,
    // Mode ③ gets one stylesheet — template css first, then each used partial's css
    css: [template.css, usedPartialCss(partialRows, usedNames)].filter((s) => s.trim() !== "").join("\n"),
    // Mode ③ runs one script blob — template js first, then each used partial's js
    // Under the script policy each script is handed to the runner in place of the code itself.
    js: [
      hasRawFrames(html) ? RAW_FRAME_RUNTIME : "",
      hasEvents ? embedGaRuntime() : "",
      ...(sandboxed
        ? [wrapUnitScript(typeUnit, template.js, policy), ...usedPartials.map((p) => wrapUnitScript(unitKey("partial", p.name), p.js, policy))]
        : [template.js, ...usedPartials.map((p) => p.js)]),
    ].filter((s) => s.trim() !== "").join("\n;\n"),
    ...(sandboxed && hasScripts ? { scriptRunner: scriptRunnerUrl() } : {}),
    ga,
    templateVersion: template.version,
    partials: usedPartials.map((p) => ({
      name: p.name,
      version: p.version,
      hasCss: p.css.trim() !== "",
      hasJs: p.js.trim() !== "",
    })),
  };
}

/** One list item as the list render needs it — the shape deliveryList returns, plus its public url */
export interface ListRenderItem {
  id: string;
  documentId: string;
  locale: string;
  status: string;
  values: unknown;
  url?: string | null;
}

export interface ListRenderOptions {
  /** Draw each item with this partial (a card) instead of the type's own template */
  partial?: string;
  /** Relations/media inline with their values, depth 1 — same as the entry render's ?populate=1 */
  populate?: boolean;
}

/**
 * List as HTML (74-IMPL) — `GET /delivery/<type>?format=html[&partial=<name>]`. Each item is drawn
 * with the partial (a card) or the type's current template, with the entry render's scope
 * (`entry` · `values` · `type`; for SEO types `entry.path` is the item's site path from the URL
 * pattern — a card links with it on any domain — and `entry.url` the absolute URL), and the
 * pieces are joined inside one root. A frontend drops the result in as is — lists, cards and a
 * single type's own block (a GNB) all come from Prina without the frontend drawing anything.
 */
export async function renderDeliveryList(
  ctx: DeliveryCtx,
  type: { id: string; uid: string; definition: unknown; options?: unknown },
  items: ListRenderItem[],
  options: ListRenderOptions = {},
): Promise<{ fragment: string; html: string; css: string; ga: GaRuntimePayload | null }> {
  let source: string;
  let template: typeof templates.$inferSelect | undefined;
  let partialRows: Awaited<ReturnType<typeof loadCurrentPartials>> = [];
  if (options.partial) {
    partialRows = await loadCurrentPartials(ctx.db, ctx.workspace.id);
    const own = partialRows.find((p) => p.name === options.partial);
    if (!own) throw new NotFoundError(`Partial '${options.partial}' not found`);
    source = own.liquid;
  } else {
    [template] = await ctx.db
      .select()
      .from(templates)
      .where(and(eq(templates.contentTypeId, type.id), eq(templates.isCurrent, true)))
      .limit(1);
    if (!template) throw new NotFoundError(`Type '${type.uid}' has no published template`);
    source = template.liquid;
    if (USES_PARTIALS.test(source)) partialRows = await loadCurrentPartials(ctx.db, ctx.workspace.id);
  }
  const definition = type.definition as ContentTypeDefinition;
  const rawValues = items.map((i) => (i.values ?? {}) as Record<string, unknown>);
  const values = options.populate && items.length > 0
    ? await populateValuesList(ctx, definition, rawValues, { withValues: true })
    : rawValues;
  const usedNames = new Set<string>(options.partial ? [options.partial] : []);
  const partials = partialSourceMap(partialRows);
  const urlPattern = seoTypeOptions(type.options)?.enabled ? seoTypeOptions(type.options)?.urlPattern : undefined;
  const pieces: string[] = [];
  const policy = scriptPolicyOf(ctx.workspace.settings);
  const sandboxed = runsUnderRunner(policy);
  const rawOutput = policy.raw;
  const unitPartials = sandboxed ? new Set(partialRows.filter((p) => p.js.trim() !== "").map((p) => p.name)) : undefined;
  // what draws each item is itself a unit when it has a script: the type's template, or the card partial
  const ownJs = options.partial ? (partialRows.find((p) => p.name === options.partial)?.js ?? "") : (template?.js ?? "");
  const ownUnit = sandboxed && ownJs.trim() !== "" ? (options.partial ? unitKey("partial", options.partial) : unitKey("type", type.uid)) : null;
  for (const [i, item] of items.entries()) {
    const path = urlPattern
      ? interpolateUrlPattern(urlPattern, { id: item.id, documentId: item.documentId, locale: item.locale }, rawValues[i]!, localePathsOf(workspaceSeoSettings(ctx.workspace.settings)))
      : null;
    const piece = await renderLiquid({
      liquid: source,
      scope: {
        entry: { id: item.id, locale: item.locale, status: item.status, path, url: item.url ?? null },
        values: values[i],
        type: { uid: type.uid },
      },
      storage: ctx.services.storage,
      partials,
      onPartialUsed: (name) => usedNames.add(name),
      rawOutput,
      ...(unitPartials ? { unitPartials } : {}),
    });
    pieces.push(ownUnit ? markUnit(piece, ownUnit) : piece);
  }
  const html = await addImageSrcsets(ctx.db, ctx.workspace.id, pieces.join("\n"));
  const usedPartials = partialRows
    .filter((p) => usedNames.has(p.name) && (p.js.trim() !== "" || p.css.trim() !== ""))
    .sort((a, b) => a.name.localeCompare(b.name));
  const partialBase = (name: string, version: number) => `/delivery/templates/partials/${name}/v${version}`;
  const base = template ? `/delivery/templates/${type.uid}/v${template.version}` : null;

  // Analytics events on a list (83-IMPL): every listed entry is one item. The mapping is the type's own —
  // also when the cards are drawn by a partial. Nothing is added to the fragment when there is nothing to push.
  let eventsRow = template;
  if (!eventsRow && options.partial) {
    [eventsRow] = await ctx.db
      .select()
      .from(templates)
      .where(and(eq(templates.contentTypeId, type.id), eq(templates.isCurrent, true)))
      .limit(1);
  }
  const listGa = eventsRow && items.length > 0
    ? buildGaListPayloads(ga4ConfigSchema.parse(eventsRow.events ?? {}), rawValues, resolveMarket(ctx.workspace.settings, undefined, items[0]!.locale).currency)
    : null;
  const ga = listGa && (listGa.view || Object.keys(listGa.click).length > 0) ? listGa : null;
  const rootId = ga ? `prina-list-${type.uid}-${createHash("sha1").update(items.map((i) => i.id).join(",")).digest("hex").slice(0, 10)}` : null;

  const wrapped = sandboxed ? `?p=${policyTag(policy)}` : "";
  const fragment = [
    `<div${rootId ? ` id="${rootId}"` : ""} class="hub-${type.uid} prina-list" data-prina-list="${type.uid}">`,
    template && base && template.css.trim() ? `<link rel="stylesheet" href="${base}/style.css">` : "",
    ...usedPartials
      .filter((p) => p.css.trim() !== "")
      .map((p) => `<link rel="stylesheet" href="${partialBase(p.name, p.version)}/style.css">`),
    html,
    hasRawFrames(html) ? `<script>${RAW_FRAME_RUNTIME}</script>` : "",
    ga ? `<script type="application/json" class="prina-ga-config">${JSON.stringify(ga)}</script>` : "",
    ga && rootId ? `<script>${fragmentRuntime(rootId)}</script>` : "",
    sandboxed && ((template?.js ?? "").trim() !== "" || usedPartials.some((p) => p.js.trim() !== "")) ? `<script defer src="${scriptRunnerUrl()}"></script>` : "",
    template && base && template.js.trim() ? `<script defer src="${base}/script.js${wrapped}"></script>` : "",
    ...usedPartials
      .filter((p) => p.js.trim() !== "")
      .map((p) => `<script defer src="${partialBase(p.name, p.version)}/script.js${wrapped}"></script>`),
    `</div>`,
  ].filter((l) => l !== "").join("\n");
  const css = [template?.css ?? "", usedPartialCss(partialRows, usedNames)].filter((s) => s.trim() !== "").join("\n");
  return { fragment, html, css, ga };
}

/**
 * Version-pinned partial assets — /delivery/templates/partials/{name}/v{n}/script.js (39-IMPL)
 * and style.css (40-IMPL). A block always sits inside a page root, so the css is scoped to the
 * page type's class when `scopeTo` is given (fragment `<link>`s pass none: the page's own
 * stylesheet already scopes, and a partial is reused across page types).
 */
export async function getPartialAsset(
  ctx: DeliveryCtx,
  name: string,
  version: number,
  kind: "js" | "css" = "js",
  forRunner = false,
): Promise<string> {
  if (!Number.isSafeInteger(version) || version < 1) throw new NotFoundError("Partial version not found");
  const [row] = await ctx.db
    .select({ js: templatePartials.js, css: templatePartials.css })
    .from(templatePartials)
    .where(
      and(
        eq(templatePartials.workspaceId, ctx.workspace.id),
        eq(templatePartials.name, name),
        eq(templatePartials.version, version),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError("Partial version not found");
  if (kind === "css") return row.css;
  const policy = scriptPolicyOf(ctx.workspace.settings);
  return forRunner && runsUnderRunner(policy) ? wrapUnitScript(unitKey("partial", name), row.js, policy) : row.js;
}

/**
 * Field files (39-IMPL C4) — a text field of a single type served as a file:
 * GET /delivery/site_assets/common_css.css. Lets a page `<link>` design-system CSS that editors
 * maintain as content, with browser/CDN caching keyed on the entry's last change.
 */
export const FIELD_FILE_TYPES: Readonly<Record<string, string>> = {
  css: "text/css; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  svg: "image/svg+xml; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
};

export const FIELD_FILE_RE = /^([a-z][a-z0-9_]*)\.(css|js|svg|json|txt|html)$/;

export interface FieldFile {
  body: string;
  contentType: string;
  /** Weak validator — changes whenever the serving entry is saved again */
  etag: string;
}

export async function getFieldFile(
  ctx: DeliveryCtx,
  typeUid: string,
  field: string,
  ext: string,
  locale?: string,
): Promise<FieldFile> {
  const contentType = FIELD_FILE_TYPES[ext];
  if (!contentType) throw new NotFoundError("Unsupported file extension");
  const type = await getType(ctx, typeUid);
  if (type.kind !== ContentTypeKind.Single) {
    throw new NotFoundError("Field files are served from single types only");
  }
  const def = type.definition.fields.find((f) => f.name === field);
  const textLike = def?.type === FieldType.Text || (ext === "json" && def?.type === FieldType.Json);
  if (!def || !textLike) throw new NotFoundError(`Field '${field}' is not a text field`);

  const conds: SQL[] = [eq(entries.contentTypeId, type.id)];
  if (!ctx.includeDraft) conds.push(eq(entries.status, EntryStatus.Published));
  if (locale) conds.push(eq(entries.locale, locale));
  const fileScope = protectedLocaleScope(ctx, type);
  if (fileScope) conds.push(eq(entries.locale, fileScope));
  const rows = await ctx.db
    .select()
    .from(entries)
    .where(and(...conds))
    .orderBy(desc(entries.updatedAt))
    .limit(50);
  if (rows.length === 0) throw new NotFoundError("Entry not found");
  let entry = previewRow(ctx, rows[0]!);
  if (!locale && rows.length > 1) {
    // Several locales — prefer the workspace default
    const [dl] = await ctx.db
      .select({ code: locales.code })
      .from(locales)
      .where(and(eq(locales.workspaceId, ctx.workspace.id), eq(locales.isDefault, true)))
      .limit(1);
    const hit = dl ? rows.find((r) => r.locale === dl.code) : undefined;
    if (hit) entry = previewRow(ctx, hit);
  }
  const raw = (entry.values as Record<string, unknown>)[field];
  const body = ext === "json" && def.type === FieldType.Json
    ? JSON.stringify(raw ?? null)
    : typeof raw === "string" ? raw : "";
  return {
    body,
    contentType,
    etag: `W/"${entry.id.slice(0, 8)}-${entry.updatedAt.getTime()}"`,
  };
}

/** Version-pinned CSS/JS (T5.2: /templates/{type}/v{n}/style.css — CDN-cacheable) */
export async function getTemplateAsset(
  ctx: DeliveryCtx,
  typeUid: string,
  version: number,
  kind: "css" | "js",
  /** `?p=` on the URL (84-IMPL): the script as the script policy hands it to the runner */
  forRunner = false,
): Promise<string> {
  // versionTag comes off the public URL unvalidated — NaN/overflow must be a 404, not a PG error
  if (!Number.isSafeInteger(version) || version < 1) throw new NotFoundError("Template version not found");
  // a stylesheet or script is not content: browsers load it without a token (79-IMPL)
  const type = await findType(ctx, typeUid);
  const [template] = await ctx.db
    .select()
    .from(templates)
    .where(and(eq(templates.contentTypeId, type.id), eq(templates.version, version)))
    .limit(1);
  if (!template) throw new NotFoundError("Template version not found");
  if (kind === "css") return scopeCss(template.css, `.hub-${typeUid}`);
  const policy = scriptPolicyOf(ctx.workspace.settings);
  return forRunner && runsUnderRunner(policy) ? wrapUnitScript(unitKey("type", typeUid), template.js, policy) : template.js;
}
