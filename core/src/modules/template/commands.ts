/** Template bundle commands (T5.1/T5.3/T5.4) — shared by editor UI and MCP */
import { z } from "zod";
import { and, desc, eq, max } from "drizzle-orm";
import { EntryStatus, FieldType, PermissionAction, SystemSubject, type ContentTypeDefinition } from "@prina/shared";
import { templates, workspaces } from "../../db/schema/index.js";
import { defineCommand } from "../../commands/define.js";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import type { CommandCtx } from "../../commands/context.js";
import { getContentTypeByUid } from "../content-type/repo.js";
import { assertNotFormType } from "../content-type/kinds.js";
import { assertPermissionInExecute, canActor } from "../rbac/service.js";
import { GA4_CATALOG, GA4_ITEM_PARAMS, MARKUP_ITEMS, ga4ConfigSchema, validateGa4Config, type Ga4Config } from "../../delivery/ga4.js";
import { renderLiquid } from "../../delivery/liquid.js";
import { auditRenderedHtml } from "../../delivery/audit.js";
import {
  buildHeadTags,
  displayValueOf,
  seoTypeOptions,
  serializeHeadTags,
} from "../../delivery/seo.js";
import type { AuditFinding } from "@prina/shared";
import { computeAltAdvisories, computePublishAdvisories } from "../entry/advisories.js";
import { loadWorkspaceSeo } from "../entry/seo.js";
import { getEntryScoped, loadParent } from "../entry/save-helpers.js";
import { resolveEffectiveValues } from "../entry/variants.js";
import { populateValuesList } from "../delivery/populate.js";
import { loadCurrentPartials, partialSourceMap, usedPartialCss } from "./partial-commands.js";
import { loadPreviewAssets } from "./preview-assets.js";
import { ensureBlockIds } from "../entry/block-ids.js";
import { loadComponentMap } from "../content-type/repo.js";
import { hasNestedFields } from "../../content/relation-paths.js";
import { unitKey } from "../../content/script-contract.js";
import { checkScriptOnSave, loadScriptPolicy } from "./script-gate.js";

const typeUid = z.string().min(1);

export async function workspaceCurrency(ctx: CommandCtx): Promise<string | undefined> {
  const [ws] = await ctx.db
    .select({ settings: workspaces.settings })
    .from(workspaces)
    .where(eq(workspaces.id, ctx.workspaceId))
    .limit(1);
  return (ws?.settings as { currency?: string } | undefined)?.currency;
}

export async function getCurrentTemplate(ctx: CommandCtx, contentTypeId: string) {
  const [row] = await ctx.db
    .select()
    .from(templates)
    .where(and(eq(templates.contentTypeId, contentTypeId), eq(templates.isCurrent, true)))
    .limit(1);
  return row;
}

/** The fields of a type an event can take its items from (83-IMPL): a relation or a component field */
const itemSourceFields = (definition: unknown) =>
  ((definition as ContentTypeDefinition | null)?.fields ?? []).filter((f) => f.type === FieldType.Relation || f.type === FieldType.Component);

/** `itemsFrom` must name a relation or component field of the type — anything else would push no items */
function assertItemSources(config: Ga4Config, definition: unknown): void {
  const ok = new Set(itemSourceFields(definition).map((f) => f.name));
  const issues = config.events
    .filter((e) => e.itemsFrom && e.itemsFrom !== MARKUP_ITEMS && !ok.has(e.itemsFrom))
    .map((e) => `${e.event}: itemsFrom '${e.itemsFrom}' is not a relation or component field of this type${ok.size ? ` (it has: ${[...ok].join(", ")})` : ""} — or "${MARKUP_ITEMS}" to read the items off the page`);
  if (issues.length > 0) throw new ValidationError("Invalid analytics event configuration", { issues });
}

/** Events as they are saved: the GA4 rules, then the type's own fields */
async function checkedEvents(ctx: CommandCtx, raw: unknown, definition: unknown): Promise<Ga4Config> {
  const config = validateGa4Config(raw, await workspaceCurrency(ctx));
  assertItemSources(config, definition);
  return config;
}

/**
 * Save = publish a new version (3-file bundle per version, §2.4).
 * js changes are developer-only — enforced by the API independent of UI lock (T5.3 DoD, absolute principle 6)
 */
export const templateSave = defineCommand({
  name: "template.save",
  resource: "template",
  input: z.object({
    typeUid,
    liquid: z.string().max(200_000),
    css: z.string().max(200_000),
    /** if omitted, previous version's js is kept — passing it requires template_script permission */
    js: z.string().max(200_000).optional(),
    events: z.unknown().optional(),
  }),
  permission: () => ({
    action: PermissionAction.Update,
    subject: SystemSubject.Templates,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: it has no template");
    const current = await getCurrentTemplate(ctx, contentType.id);

    let js = current?.js ?? "";
    if (input.js !== undefined && input.js !== js) {
      // Attempt to save script.js — developer role only (§2.4)
      await assertPermissionInExecute(ctx, {
        action: PermissionAction.Update,
        subject: SystemSubject.TemplateScript,
      });
      js = input.js;
    }

    // 84-IMPL: the script is held against the workspace's script policy (off unless someone turned it on)
    const scriptCheck = await checkScriptOnSave(ctx, unitKey("type", contentType.uid), js, js !== (current?.js ?? ""));

    const events =
      input.events !== undefined
        ? await checkedEvents(ctx, input.events, contentType.definition)
        : ((current?.events as Record<string, unknown>) ?? {});

    // one past the highest version there is — not past the live one: after going back to an earlier
    // version the live number is lower than the highest, and "live + 1" already exists
    const [top] = await ctx.db
      .select({ v: max(templates.version) })
      .from(templates)
      .where(eq(templates.contentTypeId, contentType.id));
    const version = (top?.v ?? 0) + 1;
    await ctx.db
      .update(templates)
      .set({ isCurrent: false })
      .where(and(eq(templates.contentTypeId, contentType.id), eq(templates.isCurrent, true)));
    const [row] = await ctx.db
      .insert(templates)
      .values({
        workspaceId: ctx.workspaceId,
        contentTypeId: contentType.id,
        name: "default",
        version,
        liquid: input.liquid,
        css: input.css,
        js,
        events: events as Record<string, unknown>,
        isCurrent: true,
      })
      .returning();
    return { ...row!, ...(scriptCheck ? { scriptCheck } : {}) };
  },
  resourceId: (_i, o) => o.id,
  auditPayload: (i, o) => ({
    typeUid: i.typeUid,
    version: o.version,
    jsChanged: i.js !== undefined,
  }),
});

/**
 * Analytics events of a type (GA4 dataLayer, T5.4) on their own — what is set, and what can be set:
 * the event catalog, the item parameters, the type's fields, and the fields items can come from with the
 * fields of what they hold. The same thing the editor's analytics tab works from.
 */
export const templateEventsGet = defineCommand({
  name: "template.events_get",
  resource: "template",
  skipAudit: true,
  input: z.object({ typeUid }),
  permission: () => ({
    action: PermissionAction.Read,
    subject: SystemSubject.Templates,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: it has no template");
    const current = await getCurrentTemplate(ctx, contentType.id);
    const definition = contentType.definition as ContentTypeDefinition;
    const components = await loadComponentMap(ctx.db, ctx.workspaceId);
    const itemSources = await Promise.all(
      itemSourceFields(definition).map(async (f) => {
        if (f.type === FieldType.Component) {
          const of = (f as { component: string }).component;
          return { field: f.name, kind: "component" as const, of, fields: (components.get(of)?.fields ?? []).map((x) => x.name) };
        }
        const of = (f as { target: string }).target;
        const target = await getContentTypeByUid(ctx.db, ctx.workspaceId, of).catch(() => null);
        return { field: f.name, kind: "relation" as const, of, fields: ((target?.definition as ContentTypeDefinition | undefined)?.fields ?? []).map((x) => x.name) };
      }),
    );
    return {
      typeUid: contentType.uid,
      /** false: the type has no template yet — events are saved with its markup, save that first */
      hasTemplate: !!current,
      templateVersion: current?.version ?? null,
      events: ga4ConfigSchema.parse(current?.events ?? {}),
      currency: (await workspaceCurrency(ctx)) ?? null,
      catalog: Object.entries(GA4_CATALOG).map(([event, c]) => ({ event, group: c.group, trigger: c.trigger })),
      itemParams: GA4_ITEM_PARAMS,
      fields: (definition.fields ?? []).map((f) => ({ name: f.name, type: f.type })),
      itemSources,
    };
  },
});

/**
 * Set a type's analytics events and nothing else: the markup stays as it is, and the result is a new
 * template version (so going back a version takes the events back too).
 */
export const templateEventsSet = defineCommand({
  name: "template.events_set",
  resource: "template",
  input: z.object({ typeUid, events: ga4ConfigSchema }),
  permission: () => ({
    action: PermissionAction.Update,
    subject: SystemSubject.Templates,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: it has no template");
    const current = await getCurrentTemplate(ctx, contentType.id);
    if (!current) throw new ConflictError(`Type '${contentType.uid}' has no template yet — analytics events are saved with its markup. Save the markup first.`);
    const events = await checkedEvents(ctx, input.events, contentType.definition);
    const [top] = await ctx.db
      .select({ v: max(templates.version) })
      .from(templates)
      .where(eq(templates.contentTypeId, contentType.id));
    await ctx.db
      .update(templates)
      .set({ isCurrent: false })
      .where(and(eq(templates.contentTypeId, contentType.id), eq(templates.isCurrent, true)));
    const [row] = await ctx.db
      .insert(templates)
      .values({
        workspaceId: ctx.workspaceId,
        contentTypeId: contentType.id,
        name: current.name,
        version: (top?.v ?? 0) + 1,
        liquid: current.liquid,
        css: current.css,
        js: current.js,
        events: events as Record<string, unknown>,
        isCurrent: true,
      })
      .returning();
    return { typeUid: contentType.uid, templateVersion: row!.version, events };
  },
  resourceId: (i) => i.typeUid,
  auditPayload: (i, o) => ({ typeUid: i.typeUid, version: o.templateVersion, events: o.events.events.map((e) => e.event) }),
});

export const templateGet = defineCommand({
  name: "template.get",
  resource: "template",
  skipAudit: true,
  input: z.object({ typeUid }),
  permission: () => ({
    action: PermissionAction.Read,
    subject: SystemSubject.Templates,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: it has no template");
    const current = await getCurrentTemplate(ctx, contentType.id);
    const versions = await ctx.db
      .select({
        id: templates.id,
        version: templates.version,
        isCurrent: templates.isCurrent,
        createdAt: templates.createdAt,
      })
      .from(templates)
      .where(eq(templates.contentTypeId, contentType.id))
      .orderBy(desc(templates.version));
    // For script.js tab lock decisions (UI shows it, API rejects saves — enforced on both sides)
    const canEditScript = await canActor(ctx, {
      action: PermissionAction.Update,
      subject: SystemSubject.TemplateScript,
    });
    return { current: current ?? null, versions, canEditScript };
  },
});

export const templateSetCurrent = defineCommand({
  name: "template.set_current",
  resource: "template",
  input: z.object({ typeUid, version: z.number().int().positive() }),
  permission: () => ({
    action: PermissionAction.Update,
    subject: SystemSubject.Templates,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: it has no template");
    const [target] = await ctx.db
      .select()
      .from(templates)
      .where(
        and(eq(templates.contentTypeId, contentType.id), eq(templates.version, input.version)),
      )
      .limit(1);
    if (!target) throw new NotFoundError(`Template v${input.version} not found`);
    await ctx.db
      .update(templates)
      .set({ isCurrent: false })
      .where(and(eq(templates.contentTypeId, contentType.id), eq(templates.isCurrent, true)));
    await ctx.db.update(templates).set({ isCurrent: true }).where(eq(templates.id, target.id));
    return target;
  },
  auditPayload: (i) => ({ typeUid: i.typeUid, version: i.version }),
});

/** Live preview (T5.3/T5.5) — includes drafts, accepts the editor's unsaved sources too */
export const templateRenderPreview = defineCommand({
  name: "template.render_preview",
  resource: "template",
  skipAudit: true,
  input: z.object({
    typeUid,
    /** Omitted = an entry that is not saved yet (create screen, 2026-11-04) — `values` are rendered as a draft */
    entryId: z.string().uuid().optional(),
    /** Locale of the unsaved entry (create screen); the stored entry's locale otherwise */
    locale: z.string().max(20).optional(),
    /** if omitted, the currently published template is used */
    liquid: z.string().max(200_000).optional(),
    css: z.string().max(200_000).optional(),
    /** mirror of delivery `?populate=1` — relations/media inline (targets carry `values`) */
    populate: z.boolean().optional(),
    /**
     * Unsaved values (39-IMPL) — an authoring canvas renders the tree it is editing before any save.
     * Replaces the entry's values wholesale; dynamic-zone blocks without `_id` get one for the markers.
     */
    values: z.record(z.unknown()).optional(),
    /** Use the authoring-marked partial variants (`data-blk`/`data-prop`) — never served by delivery */
    edit: z.boolean().optional(),
  }),
  permission: (i) => ({
    action: PermissionAction.Read,
    subject: `content:${i.typeUid}`,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: it has no template");
    if (!input.entryId && !input.values) throw new ValidationError("values are required when entryId is omitted");
    const entry = input.entryId
      ? await getEntryScoped(ctx, contentType, input.entryId)
      : ({ id: "", locale: input.locale ?? "", status: EntryStatus.Draft } as Awaited<ReturnType<typeof getEntryScoped>>);
    const parent = input.entryId ? await loadParent(ctx, entry) : null;
    let values = input.values ?? resolveEffectiveValues(contentType.definition, entry, parent);
    if (input.values && hasNestedFields(contentType.definition)) {
      values = ensureBlockIds(contentType.definition, values, await loadComponentMap(ctx.db, ctx.workspaceId));
    }
    const current = await getCurrentTemplate(ctx, contentType.id);

    const liquid = input.liquid ?? current?.liquid ?? "";
    const css = input.css ?? current?.css ?? "";
    const partialRows = await loadCurrentPartials(ctx.db, ctx.workspaceId);
    const partials = partialSourceMap(partialRows, input.edit === true);
    const usedNames = new Set<string>();
    // Preview includes drafts, so populated targets may be drafts too (delivery serves published only)
    const scopeValues = input.populate
      ? (await populateValuesList(
          { db: ctx.db, services: ctx.services, workspace: { id: ctx.workspaceId, slug: "", settings: {} }, includeDraft: true },
          contentType.definition,
          [values],
          { withValues: true },
        ))[0]!
      : values;
    const html = await renderLiquid({
      liquid,
      scope: {
        entry: { id: entry.id, locale: entry.locale, status: entry.status },
        values: scopeValues,
        type: { uid: contentType.uid, name: contentType.name },
      },
      storage: ctx.services.storage,
      partials,
      onPartialUsed: (n) => usedNames.add(n),
      rawOutput: (await loadScriptPolicy(ctx)).raw,
    });
    // Component markup css rides along so the type preview looks like delivery (40-IMPL)
    const cssOut = [css, usedPartialCss(partialRows, usedNames)].filter((c) => c.trim() !== "").join("\n");

    // Preview audit (§0.11 WA/SEO): structure checks on the rendered HTML + the entry's
    // SEO advisories, and the head snippet the entry would emit. Contrast runs client-side.
    const checks: AuditFinding[] = auditRenderedHtml(html);
    let head: string | null = null;
    const seoOpts = seoTypeOptions(contentType.options);
    if (seoOpts?.enabled) {
      const seoCtx = {
        seo: entry.seo ?? null,
        typeOptions: seoOpts,
        workspaceSeo: await loadWorkspaceSeo(ctx),
        entry: { id: entry.id, documentId: entry.documentId, locale: entry.locale },
        values,
        displayValue: displayValueOf(contentType.definition, values),
        schemaOrgType: contentType.schemaOrgType,
      };
      head = serializeHeadTags(buildHeadTags(seoCtx));
      for (const a of computePublishAdvisories(seoCtx)) {
        checks.push({ rule: a.code, severity: a.severity, message: a.message });
      }
    }
    for (const a of await computeAltAdvisories(
      ctx.db,
      ctx.workspaceId,
      contentType.definition,
      values,
    )) {
      checks.push({ rule: a.code, severity: a.severity, message: a.message });
    }
    // Site assets the admin preview inlines ahead of the template css (43-IMPL) — delivery is untouched
    const assets = await loadPreviewAssets(ctx);
    return { html, css: cssOut, head, checks, assets };
  },
});
