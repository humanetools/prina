/** Entry CRUD commands (T1.4) — shared by UI and MCP. Transition/version commands live in separate files */
import { afterDelete, dismiss, hasOpenChange, openCount, sourceChangesOf, type SourceChanges } from "./source-changes.js";
import { z } from "zod";
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { buildFilterConditions } from "../delivery/filters.js";
import { EntryStatus, FieldType, PermissionAction, contentSubject } from "@prina/shared";
import { entries } from "../../db/schema/index.js";
import { isExact, parseTaxonomyParams, taxonomyLinkConditions } from "../taxonomy/filter.js";
import { loadEntryAttachments, type EntryTaxonomyAttachment } from "./taxonomy-read.js";
import { findRemovedFieldValues, schemaIssuesOf } from "./schema-issues.js";
import { defineCommand } from "../../commands/define.js";
import { ConflictError, ValidationError } from "../../lib/errors.js";
import { getContentTypeByUid, loadComponentMap } from "../content-type/repo.js";
import { assertNotFormType, isFormType } from "../content-type/kinds.js";
import { assertLocaleExists } from "../locale/commands.js";
import { assertPermissionInExecute, maskReadableValues } from "../rbac/service.js";
import { computeCompleteness } from "./completeness.js";
import { applyDefaults } from "./defaults.js";
import { computeAltAdvisories, computePublishAdvisories } from "./advisories.js";
import { loadWorkspaceSeo } from "./seo.js";
import { displayValueOf, seoTypeOptions } from "../../delivery/seo.js";
import {
  defaultLocale,
  getEntryRaw,
  getEntryScoped,
  loadParent,
  persistEntryValues,
} from "./save-helpers.js";
import { workingCopy } from "./revision.js";
import { entryTransition } from "./transition-commands.js";
import { resolveEffectiveValues } from "./variants.js";
import { emitEntryEvent } from "../../commands/context.js";

const typeUid = z.string().min(1);
const valuesSchema = z.record(z.unknown());

export const entryCreate = defineCommand({
  name: "entry.create",
  resource: "entry",
  input: z.object({
    typeUid,
    values: valuesSchema.default({}),
    locale: z.string().min(2).max(20).optional(),
    /** Specify when adding another locale's entry to an existing document (§2.3 document-level i18n) */
    documentId: z.string().uuid().optional(),
  }),
  permission: (i) => ({
    action: PermissionAction.Create,
    subject: contentSubject(i.typeUid),
    locale: i.locale,
    fields: Object.keys(i.values),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const locale = input.locale ?? (await defaultLocale(ctx));
    if (isFormType(contentType) && (input.documentId || locale !== (await defaultLocale(ctx)))) {
      // a submission is in the language it was sent in — there is no second-language copy of it
      assertNotFormType(contentType, "has one language: its entries have no other-locale versions");
    }
    await assertLocaleExists(ctx, locale); // T2.4: only registered locales are allowed
    if (!input.locale) {
      // When the default locale was resolved, re-verify locale-dimension permission
      await assertPermissionInExecute(ctx, {
        action: PermissionAction.Create,
        subject: contentSubject(input.typeUid),
        locale,
      });
    }

    if (contentType.kind === "single") {
      const countRows = await ctx.db
        .select({ value: count() })
        .from(entries)
        .where(
          and(
            eq(entries.contentTypeId, contentType.id),
            eq(entries.locale, locale),
            isNull(entries.parentEntryId),
          ),
        );
      if ((countRows[0]?.value ?? 0) > 0) {
        throw new ConflictError(`A single type ('${input.typeUid}') allows only one entry per locale`);
      }
    }
    if (input.documentId) {
      const [dup] = await ctx.db
        .select({ id: entries.id })
        .from(entries)
        .where(and(eq(entries.documentId, input.documentId), eq(entries.locale, locale)))
        .limit(1);
      if (dup) throw new ConflictError(`This document already has a '${locale}' entry`);
    }

    const [created] = await ctx.db
      .insert(entries)
      .values({
        workspaceId: ctx.workspaceId,
        contentTypeId: contentType.id,
        ...(input.documentId ? { documentId: input.documentId } : {}),
        locale,
        values: {},
        createdBy: ctx.actor.type === "human" ? (ctx.actor.id ?? null) : null,
      })
      .returning();

    // a new entry starts from the definition's defaults where no value was given
    const defaultsComponents = await loadComponentMap(ctx.db, ctx.workspaceId);
    const initial = applyDefaults(contentType.definition, input.values, (uid) => defaultsComponents.get(uid));
    const saved = await persistEntryValues(ctx, contentType, created!, initial);
    return saved;
  },
  resourceId: (_i, o) => o.entry.id,
  auditPayload: (i, o) => ({
    typeUid: i.typeUid,
    locale: o.entry.locale,
    documentId: o.entry.documentId,
    variantsDerived: o.variants.created,
  }),
});

export const entryUpdate = defineCommand({
  name: "entry.update",
  resource: "entry",
  input: z.object({
    typeUid,
    id: z.string().uuid(),
    /** Partial patch — merged into existing values. Explicit null clears the field */
    values: valuesSchema.default({}),
    /**
     * Confirms the removal of values left behind by fields that are no longer in the type (or in a
     * component it uses). Without it those values stay stored and the entry keeps listing them (56-IMPL).
     */
    dropRemovedFields: z.boolean().optional(),
    /**
     * Save and publish in one call (78-IMPL): after the save the entry is moved to `published` — a draft is
     * published, a published entry's saved changes go live. It is the ordinary transition (the Publish
     * permission, the workflow and its role rules, required fields); when that is refused nothing is saved.
     */
    publish: z.boolean().optional(),
  }),
  permission: (i) => ({
    action: PermissionAction.Update,
    subject: contentSubject(i.typeUid),
    fields: Object.keys(i.values),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const entry = await getEntryScoped(ctx, contentType, input.id);
    // Locale is finalized from the DB, so re-verify locale-dimension permission here (T2.2 locale)
    await assertPermissionInExecute(ctx, {
      action: PermissionAction.Update,
      subject: contentSubject(input.typeUid),
      locale: entry.locale,
      fields: Object.keys(input.values),
    });
    const merged = { ...entry.values, ...input.values };
    const saved = await persistEntryValues(ctx, contentType, entry, merged, { dropRemovedFields: input.dropRemovedFields });
    // nothing to publish: it is published and the save left no difference from what is live
    if (!input.publish || (saved.entry.status === EntryStatus.Published && !saved.entry.draftStatus)) return saved;
    const out = await entryTransition.run({ typeUid: input.typeUid, id: input.id, to: EntryStatus.Published }, ctx);
    return { ...saved, entry: out.entry, version: out.version };
  },
  resourceId: (i) => i.id,
  auditPayload: (i, o) => ({
    typeUid: i.typeUid,
    changedFields: Object.keys(i.values),
    ...(i.dropRemovedFields ? { droppedRemovedFields: true } : {}),
    ...(i.publish ? { publish: true } : {}),
    // saved as changes to a published entry — not on the site yet (78-IMPL)
    ...(o.entry.status === EntryStatus.Published && o.entry.draftStatus ? { pending: true } : {}),
    variants: o.variants,
  }),
});

export const entryGet = defineCommand({
  name: "entry.get",
  resource: "entry",
  skipAudit: true,
  input: z.object({
    typeUid,
    id: z.string().uuid(),
    /**
     * `1` = what is on the site instead of the working copy — differs only for a published entry with saved
     * changes (`draftStatus` set). The result's `entry.draftStatus` still says that changes are waiting.
     */
    published: z.union([z.boolean(), z.enum(["0", "1", "false", "true"])]).optional(),
  }),
  permission: (i) => ({
    action: PermissionAction.Read,
    subject: contentSubject(i.typeUid),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    let entry = await getEntryScoped(ctx, contentType, input.id);
    if (isExact(input.published)) {
      // the stored row without its revision payload — `values`/`seo`/`updatedAt` are the live ones
      const { draftValues: _v, draftSeo: _s, sourceChanges: _c, ...liveRow } = await getEntryRaw(ctx, contentType, input.id);
      entry = liveRow as typeof entry;
    }
    const parent = await loadParent(ctx, entry);
    const effectiveValues = resolveEffectiveValues(contentType.definition, entry, parent);
    // required fields are looked for inside components and blocks too
    const completenessComponents = await loadComponentMap(ctx.db, ctx.workspaceId);
    const completeness = computeCompleteness(
      ctx.services.registry,
      contentType.definition,
      effectiveValues,
      (uid) => completenessComponents.get(uid),
    );
    const children = await ctx.db
      .select({
        id: entries.id,
        variantValues: entries.variantValues,
        status: entries.status,
        values: entries.values,
      })
      .from(entries)
      .where(eq(entries.parentEntryId, entry.id))
      .orderBy(asc(entries.createdAt));

    // Taxonomy attach + entry components (T2.5) — same loader the list uses, so both return one shape
    const attached = (await loadEntryAttachments(ctx, [entry.id])).get(entry.id) ?? [];

    // Publish-readiness advisories (§0.11): SEO checks when the type opted in + alt checks always
    const seoOpts = seoTypeOptions(contentType.options);
    const advisories = [
      ...(seoOpts?.enabled
        ? computePublishAdvisories({
            typeOptions: seoOpts,
            workspaceSeo: await loadWorkspaceSeo(ctx),
            entry: { id: entry.id, documentId: entry.documentId, locale: entry.locale },
            values: effectiveValues,
            seo: entry.seo ?? null,
            displayValue: displayValueOf(contentType.definition, effectiveValues),
          })
        : []),
      ...(await computeAltAdvisories(
        ctx.db,
        ctx.workspaceId,
        contentType.definition,
        effectiveValues,
      )),
      // Unreviewed AI translation (IMPL-ai-locale-translation) — cleared by any human save/transition
      ...(entry.aiDraft
        ? [
            {
              code: "ai-draft-unreviewed",
              severity: "warn" as const,
              message: `AI-translated draft (from '${entry.aiDraft.sourceLocale}') — review before publishing`,
            },
          ]
        : []),
    ];

    // Response masking (T2.2): strip non-readable fields
    const subject = contentSubject(input.typeUid);
    const maskedEntry = {
      ...entry,
      values: await maskReadableValues(ctx, subject, entry.values, entry.locale),
    };
    return {
      entry: maskedEntry,
      effectiveValues: await maskReadableValues(ctx, subject, effectiveValues, entry.locale),
      completeness,
      advisories,
      /** Fields whose stored value no longer fits the schema (56-IMPL) — fixed before the entry can be published */
      schemaIssues: await schemaIssuesOf(ctx, contentType, (entry.values ?? {}) as Record<string, unknown>),
      /** Values still stored for fields that were removed from the schema — kept until their removal is confirmed */
      removedFields: findRemovedFieldValues(contentType.definition, (entry.values ?? {}) as Record<string, unknown>, await loadComponentMap(ctx.db, ctx.workspaceId)),
      /** Child SKU list — values contain only overrides */
      variants: await Promise.all(
        children.map(async (c) => ({
          ...c,
          values: await maskReadableValues(ctx, subject, c.values, entry.locale),
        })),
      ),
      overriddenFields: parent ? Object.keys(entry.values) : null,
      taxonomies: attached,
      /**
       * Fields whose source — the default-language version — was published with another value since this
       * version was last in step with it (87-IMPL), with the text before and now. Null when there are none
       */
      sourceChanges: await sourceChangesOf(ctx, contentType, await getEntryRaw(ctx, contentType, input.id), (values, locale) => maskReadableValues(ctx, subject, values, locale)),
    };
  },
});

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** What `entry.list` can add to each item on request (`include=`) */
const LIST_INCLUDES = ["taxonomies"];

export const entryList = defineCommand({
  name: "entry.list",
  resource: "entry",
  skipAudit: true,
  input: z.object({
    typeUid,
    locale: z.string().optional(),
    status: z.string().optional(),
    /** Full-list text search over search_text (extracted display/body text incl. richtext) */
    search: z.string().max(200).optional(),
    /** values JSONB equality filter: { field: value } */
    filter: z.record(z.string()).optional(),
    /**
     * The public list's filter grammar (`filters[field][$op]=value`: $eq $ne $in $notIn $contains $lt $gte
     * $null …, ANDed) — the same operators per field type, here over drafts too. What a list of
     * submissions is narrowed by (76-IMPL).
     */
    filters: z.array(z.object({ field: z.string().max(64), op: z.string().max(20), raw: z.string().max(2000) })).max(40).optional(),
    /** created at or after / at or before this instant (ISO date-time) */
    createdFrom: z.string().datetime({ offset: true }).optional(),
    createdTo: z.string().datetime({ offset: true }).optional(),
    includeVariants: z.boolean().default(false),
    ids: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("Only these entries — ids, comma-separated or repeated, at most 200. Whatever their language, variants included; ids that do not exist here are left out."),
    documents: z
      .union([z.boolean(), z.enum(["0", "1", "false", "true"])])
      .optional()
      .describe("`1` = one row per document instead of one per language version: the default-locale version, or the oldest version when the document has none. Each item gets `locales[]` — every language the document has. Ignored when `locale` is given."),
    taxonomy: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("`<taxonomyUid>:<node.path>` — entries attached under that node, descendants included. Repeatable, ANDed with each other and with every other filter; `pagination.total` follows."),
    taxonomyExact: z
      .union([z.boolean(), z.enum(["0", "1", "false", "true"])])
      .optional()
      .describe("`1` = only the node itself, not its descendants"),
    include: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("Extra data per item, comma-separated or repeated. `taxonomies` adds `taxonomies[]` in the shape of the single-entry read — one query for the page, so no request per row."),
    page: z.coerce.number().int().min(1).default(1),
    /** ≤ 200 — the admin list offers 30 · 50 · 100 · 200 rows */
    pageSize: z.coerce.number().int().min(1).max(200).default(20),
    /** field:direction — display sorts by the type's displayField value, completeness by score */
    sort: z
      .enum([
        "createdAt:asc", "createdAt:desc",
        "updatedAt:asc", "updatedAt:desc",
        "status:asc", "status:desc",
        "locale:asc", "locale:desc",
        "display:asc", "display:desc",
        "completeness:asc", "completeness:desc",
      ])
      .default("updatedAt:desc"),
  }),
  permission: (i) => ({
    action: PermissionAction.Read,
    subject: contentSubject(i.typeUid),
    locale: i.locale,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const conds = [
      eq(entries.workspaceId, ctx.workspaceId),
      eq(entries.contentTypeId, contentType.id),
    ];
    if (input.locale) conds.push(eq(entries.locale, input.locale));
    // `modified` = published with saved changes waiting (78-IMPL)
    if (input.status === "modified") conds.push(eq(entries.status, EntryStatus.Published), sql`${entries.draftStatus} IS NOT NULL`);
    // `source_changed` = the source was published with other values since (87-IMPL)
    else if (input.status && input.status !== "source_changed") conds.push(eq(entries.status, input.status));
    if (input.search?.trim()) {
      // ILIKE over search_text — pg_trgm makes this indexable; scope stays one type.
      // search_text is the live text; saved changes are found through their own values
      const term = `%${input.search.trim().replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
      conds.push(sql`(${entries.searchText} ILIKE ${term} OR ${entries.draftValues}::text ILIKE ${term})`);
    }
    const ids = [input.ids ?? []].flat().flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
    if (ids.length > 200) throw new ValidationError("At most 200 ids at once");
    const badId = ids.find((v) => !UUID.test(v));
    if (badId) throw new ValidationError(`'${badId.slice(0, 40)}' is not an entry id`);
    if (input.ids !== undefined) conds.push(ids.length ? inArray(entries.id, ids) : sql`false`);
    if (!input.includeVariants && input.ids === undefined) conds.push(isNull(entries.parentEntryId));
    // One row per document (the admin list — other languages are reached from the entry's locale switcher):
    // a row is dropped when a sibling of its document ranks first — default locale, then oldest, then id
    const byDocument = !input.locale && isExact(input.documents);
    if (byDocument) {
      const def = await defaultLocale(ctx);
      conds.push(sql`NOT EXISTS (
        SELECT 1 FROM entries e2
        WHERE e2.workspace_id = ${entries.workspaceId}
          AND e2.content_type_id = ${entries.contentTypeId}
          AND e2.document_id = ${entries.documentId}
          AND e2.id <> ${entries.id}
          AND e2.parent_entry_id IS NULL
          AND (CASE WHEN e2.locale = ${def} THEN 0 ELSE 1 END, e2.created_at, e2.id)
            < (CASE WHEN ${entries.locale} = ${def} THEN 0 ELSE 1 END, ${entries.createdAt}, ${entries.id})
      )`);
    }
    if (input.status === "source_changed") {
      conds.push(byDocument
        ? sql`EXISTS (SELECT 1 FROM entries e3 WHERE e3.document_id = ${entries.documentId} AND e3.content_type_id = ${entries.contentTypeId} AND ${hasOpenChange(sql.raw("e3.source_changes"))})`
        : hasOpenChange(entries.sourceChanges));
    }
    for (const [field, value] of Object.entries(input.filter ?? {})) {
      if (!contentType.definition.fields.some((f) => f.name === field)) {
        throw new ValidationError(`Filter field '${field}' is not in the type definition`);
      }
      conds.push(sql`COALESCE(${entries.draftValues}, ${entries.values})->>${field} = ${value}`);
    }
    if (input.filters?.length) conds.push(...buildFilterConditions(contentType.definition, input.filters));
    if (input.createdFrom) conds.push(gte(entries.createdAt, new Date(input.createdFrom)));
    if (input.createdTo) conds.push(lte(entries.createdAt, new Date(input.createdTo)));
    conds.push(
      ...(await taxonomyLinkConditions(ctx, parseTaxonomyParams(input.taxonomy), isExact(input.taxonomyExact), {
        table: "entry_taxonomy_nodes", fk: "entry_id", id: entries.id,
      })),
    );
    // A typo here must not pass silently — the caller would fall back to one request per row
    const includes = new Set([input.include ?? []].flat().flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean));
    const unknownInclude = [...includes].filter((v) => !LIST_INCLUDES.includes(v));
    if (unknownInclude.length > 0) {
      throw new ValidationError(`Unknown include '${unknownInclude.join(", ")}' — supported: ${LIST_INCLUDES.join(", ")}`);
    }

    const [sortField, sortDir] = input.sort.split(":") as [string, "asc" | "desc"];
    const dirFn = sortDir === "asc" ? asc : desc;
    let orderBy;
    if (sortField === "display") {
      // Sort by the human title: the type's displayField value (nulls trail either way)
      const df = contentType.definition.displayField ?? contentType.definition.fields[0]?.name ?? "";
      orderBy =
        sortDir === "asc"
          ? sql`COALESCE(${entries.draftValues}, ${entries.values})->>${df} ASC NULLS LAST`
          : sql`COALESCE(${entries.draftValues}, ${entries.values})->>${df} DESC NULLS LAST`;
    } else if (sortField === "completeness") {
      orderBy =
        sortDir === "asc"
          ? sql`(${entries.completeness}->>'score')::numeric ASC NULLS LAST`
          : sql`(${entries.completeness}->>'score')::numeric DESC NULLS LAST`;
    } else if (sortField === "status") orderBy = dirFn(entries.status);
    else if (sortField === "locale") orderBy = dirFn(entries.locale);
    else if (sortField === "createdAt") orderBy = dirFn(entries.createdAt);
    // "last saved" — a published entry's saved changes count
    else orderBy = sortDir === "asc" ? sql`COALESCE(${entries.draftUpdatedAt}, ${entries.updatedAt}) ASC` : sql`COALESCE(${entries.draftUpdatedAt}, ${entries.updatedAt}) DESC`;

    const where = and(...conds);
    const totalRows = await ctx.db
      .select({ value: count() })
      .from(entries)
      .where(where);
    const total = totalRows[0]?.value ?? 0;
    const storedRows = await ctx.db
        .select()
        .from(entries)
        .where(where)
        // id tiebreaker: bulk imports share created/updated timestamps — without it, rows
        // shuffle between pages on every request
        .orderBy(orderBy, dirFn(entries.id))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize);
    // the list shows what the editors are working on (78-IMPL)
    const rows = storedRows.map(workingCopy);

    const subject = contentSubject(input.typeUid);
    const masked = await Promise.all(
      rows.map(async (r) => ({
        ...r,
        values: await maskReadableValues(ctx, subject, r.values, r.locale),
      })),
    );
    const attachments = includes.has("taxonomies") ? await loadEntryAttachments(ctx, masked.map((r) => r.id)) : null;
    // Every language each listed document has — what the collapsed row stands for
    const docLocales = new Map<string, string[]>();
    // …and which of them still have source changes to look at (87-IMPL); by row when rows are not documents
    const toCheck = new Map<string, Array<{ id: string; locale: string; fields: number }>>();
    const noteOpen = (key: string, r: { id: string; locale: string; sourceChanges: SourceChanges | null }) => {
      const fields = openCount(r);
      if (fields) toCheck.set(key, [...(toCheck.get(key) ?? []), { id: r.id, locale: r.locale, fields }]);
    };
    if (!byDocument) for (const r of storedRows) noteOpen(r.id, r);
    if (byDocument && rows.length > 0) {
      const sibs = await ctx.db
        .select({ id: entries.id, documentId: entries.documentId, locale: entries.locale, sourceChanges: entries.sourceChanges })
        .from(entries)
        .where(and(
          eq(entries.workspaceId, ctx.workspaceId),
          eq(entries.contentTypeId, contentType.id),
          isNull(entries.parentEntryId),
          inArray(entries.documentId, [...new Set(rows.map((r) => r.documentId))]),
        ))
        .orderBy(asc(entries.createdAt));
      for (const s of sibs) {
        docLocales.set(s.documentId, [...(docLocales.get(s.documentId) ?? []), s.locale]);
        noteOpen(s.documentId, s);
      }
    }
    // Rows whose stored values no longer fit the schema (56-IMPL) — shape only, judged on the unmasked values
    const componentMap = await loadComponentMap(ctx.db, ctx.workspaceId);
    const needsFix = new Set<string>();
    for (const r of rows) {
      const issues = await schemaIssuesOf(ctx, contentType, (r.values ?? {}) as Record<string, unknown>, { componentMap, references: false });
      if (issues.length > 0) needsFix.add(r.id);
    }
    return {
      // `taxonomies` is present only when asked for, `needsFix` only when true — the plain list keeps its shape
      items: masked.map((r): typeof r & { taxonomies?: EntryTaxonomyAttachment[]; needsFix?: true; locales?: string[]; sourceChanged?: Array<{ id: string; locale: string; fields: number }> } => ({
        ...r,
        ...(byDocument ? { locales: docLocales.get(r.documentId) ?? [r.locale] } : {}),
        ...(attachments ? { taxonomies: attachments.get(r.id) ?? [] } : {}),
        ...(needsFix.has(r.id) ? { needsFix: true as const } : {}),
        ...(toCheck.has(byDocument ? r.documentId : r.id) ? { sourceChanged: toCheck.get(byDocument ? r.documentId : r.id)! } : {}),
      })),
      pagination: {
        page: input.page,
        pageSize: input.pageSize,
        total,
        pageCount: Math.ceil(total / input.pageSize),
      },
    };
  },
});

export const entryDuplicate = defineCommand({
  name: "entry.duplicate",
  resource: "entry",
  input: z.object({ typeUid, id: z.string().uuid() }),
  permission: (i) => ({
    action: PermissionAction.Create,
    subject: contentSubject(i.typeUid),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const source = await getEntryScoped(ctx, contentType, input.id);
    if (source.parentEntryId) {
      throw new ValidationError("Variant children cannot be duplicated — duplicate the parent");
    }
    if (contentType.kind === "single") {
      throw new ConflictError(`A single type ('${input.typeUid}') allows only one entry per locale`);
    }

    // The copy avoids uniqueness conflicts: uid is cleared for re-derivation, unique values are cleared
    const values: Record<string, unknown> = { ...source.values };
    for (const field of contentType.definition.fields) {
      const isUid = field.type === FieldType.Uid;
      const isUnique = (field as { unique?: boolean }).unique === true;
      if (isUid || isUnique) delete values[field.name];
    }

    const [created] = await ctx.db
      .insert(entries)
      .values({
        workspaceId: ctx.workspaceId,
        contentTypeId: contentType.id,
        locale: source.locale,
        values: {},
        createdBy: ctx.actor.type === "human" ? (ctx.actor.id ?? null) : null,
      })
      .returning();
    const saved = await persistEntryValues(ctx, contentType, created!, values);
    return saved;
  },
  resourceId: (_i, o) => o.entry.id,
  auditPayload: (i, o) => ({ typeUid: i.typeUid, sourceId: i.id, newId: o.entry.id }),
});

/** Dismisses source change notices of one language version — its values and status stay as they are (87-IMPL) */
export const entryDismissSourceChanges = defineCommand({
  name: "entry.dismiss_source_changes",
  resource: "entry",
  input: z.object({
    typeUid,
    id: z.string().uuid(),
    /** field names (`$seo.<key>` for the SEO record) — omitted = every open notice of the entry */
    fields: z.array(z.string().min(1).max(200)).max(300).optional(),
    /** bring back notices that were dismissed and not settled since */
    undo: z.boolean().optional(),
  }),
  permission: (i) => ({ action: PermissionAction.Update, subject: contentSubject(i.typeUid) }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const raw = await getEntryRaw(ctx, contentType, input.id);
    await assertPermissionInExecute(ctx, {
      action: PermissionAction.Update,
      subject: contentSubject(input.typeUid),
      locale: raw.locale,
      ...(input.fields ? { fields: input.fields.filter((f) => !f.startsWith("$")) } : {}),
    });
    return { id: raw.id, fields: await dismiss(ctx, raw, input.fields, input.undo === true) };
  },
  resourceId: (i) => i.id,
  auditPayload: (i, o) => ({ typeUid: i.typeUid, fields: o.fields, ...(i.undo ? { undo: true } : {}) }),
});

export const entryDelete = defineCommand({
  name: "entry.delete",
  resource: "entry",
  input: z.object({ typeUid, id: z.string().uuid() }),
  permission: (i) => ({
    action: PermissionAction.Delete,
    subject: contentSubject(i.typeUid),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const entry = await getEntryScoped(ctx, contentType, input.id);
    await ctx.db.delete(entries).where(eq(entries.id, entry.id));
    await afterDelete(ctx, entry);
    // Entry lifecycle fan-out (EE chatbot knowledge, C0) — errors are logged, never thrown
    await emitEntryEvent(ctx, {
      kind: "deleted",
      entryId: entry.id,
      workspaceId: ctx.workspaceId,
      typeUid: input.typeUid,
      locale: entry.locale,
      wasPublished: entry.status === EntryStatus.Published,
    });
    return { id: entry.id };
  },
  resourceId: (i) => i.id,
  auditPayload: (i) => ({ typeUid: i.typeUid }),
});
