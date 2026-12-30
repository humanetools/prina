/**
 * Entry value validation orchestration — schema pipeline (T1.3) + async handler validation (T1.2).
 * Whether input arrives via REST or MCP, it must pass through this function (Appendix A).
 */
import { and, eq, inArray } from "drizzle-orm";
import { FieldType } from "@prina/shared";
import type { ContentTypeDefinition, FieldDef, TaxonomyFieldDef } from "@prina/shared";
import { assets, components, contentTypes, entries, taxonomies, taxonomyNodes } from "../../db/schema/index.js";
import { ValidationError } from "../../lib/errors.js";
import type { ValueValidationCtx } from "../../content/field-types/registry.js";
import { explainSchemaErrors, labelOfPath } from "../../content/explain-errors.js";
import type { CommandCtx } from "../../commands/context.js";
import type { ContentTypeRow } from "../content-type/repo.js";
import { loadComponentMap } from "../content-type/repo.js";

function makeValueValidationCtx(ctx: CommandCtx): ValueValidationCtx {
  return {
    workspaceId: ctx.workspaceId,
    async findExistingEntryIds(targetTypeUid, ids) {
      if (ids.length === 0) return new Set();
      const rows = await ctx.db
        .select({ id: entries.id })
        .from(entries)
        .innerJoin(contentTypes, eq(entries.contentTypeId, contentTypes.id))
        .where(
          and(
            eq(entries.workspaceId, ctx.workspaceId),
            eq(contentTypes.uid, targetTypeUid),
            inArray(entries.id, ids),
          ),
        );
      return new Set(rows.map((r) => r.id));
    },
    async findExistingAssetIds(ids) {
      if (ids.length === 0) return new Set();
      const rows = await ctx.db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.workspaceId, ctx.workspaceId), inArray(assets.id, ids)));
      return new Set(rows.map((r) => r.id));
    },
    async findExistingTaxonomyNodeIds(taxonomyUid, ids) {
      if (ids.length === 0) return new Set();
      const rows = await ctx.db
        .select({ id: taxonomyNodes.id })
        .from(taxonomyNodes)
        .innerJoin(taxonomies, eq(taxonomyNodes.taxonomyId, taxonomies.id))
        .where(
          and(
            eq(taxonomies.workspaceId, ctx.workspaceId),
            eq(taxonomies.uid, taxonomyUid),
            inArray(taxonomyNodes.id, ids),
          ),
        );
      return new Set(rows.map((r) => r.id));
    },
  };
}

/**
 * Taxonomy fields live mostly inside components (menu blocks, card lists), where the top-level pass
 * below does not reach. Collect every (def, value) pair under components / dynamic zones so the node
 * ids get the same existence check as a top-level field (44-IMPL).
 */
function collectNestedTaxonomyValues(
  fields: FieldDef[],
  values: Record<string, unknown>,
  componentMap: Map<string, ContentTypeDefinition>,
  out: Array<{ def: TaxonomyFieldDef; value: unknown }>,
  depth = 0,
): void {
  if (depth > 8) return;
  for (const field of fields) {
    const value = values[field.name];
    if (value === null || value === undefined) continue;
    if (field.type === FieldType.Taxonomy && depth > 0) out.push({ def: field as TaxonomyFieldDef, value });
    else if (field.type === FieldType.Component) {
      const def = componentMap.get(field.component);
      if (!def) continue;
      const list = field.repeatable && Array.isArray(value) ? value : [value];
      for (const v of list) if (v && typeof v === "object") collectNestedTaxonomyValues(def.fields, v as Record<string, unknown>, componentMap, out, depth + 1);
    } else if (field.type === FieldType.DynamicZone && Array.isArray(value)) {
      for (const block of value) {
        const b = block as Record<string, unknown>;
        const def = componentMap.get(String(b.__component));
        if (def) collectNestedTaxonomyValues(def.fields, b, componentMap, out, depth + 1);
      }
    }
  }
}

/** JSON Schema validation + field handler validation. ValidationError on failure */
export async function validateEntryValues(
  ctx: CommandCtx,
  contentType: ContentTypeRow,
  values: Record<string, unknown>,
): Promise<void> {
  const componentMap = await loadComponentMap(ctx.db, ctx.workspaceId);
  const compiled = ctx.services.schemas.getOrCompile(
    ctx.workspaceId,
    contentType.id,
    contentType.version,
    contentType.definition,
    (uid) => componentMap.get(uid),
  );
  if (!compiled.validate(values)) {
    const problems = explainSchemaErrors(compiled.validate.errors, values);
    const rows = await ctx.db
      .select({ uid: components.uid, name: components.name, definition: components.definition })
      .from(components)
      .where(eq(components.workspaceId, ctx.workspaceId));
    const byUid = new Map(rows.map((r) => [r.uid, r]));
    throw new ValidationError("Not saved — some fields need fixing", {
      issues: problems.map((p) => `${p.path}: ${p.message}`),
      // for the entry screen: where to mark it, and the field's name as the editor sees it
      fields: problems.map((p) => ({ path: p.path, label: labelOfPath(p.path, contentType.definition, values, byUid), message: p.message })),
    });
  }
  const issues = await referenceIssues(ctx, contentType.definition, values, componentMap);
  if (issues.length > 0) {
    throw new ValidationError("Content value validation failed", { issues });
  }
}

/**
 * Checks a JSON Schema cannot express — do the referenced entries, assets and taxonomy nodes exist.
 * Each message starts with the field name. `only` limits the pass to those top-level fields: a value of
 * the wrong shape must be kept away from the handlers, which assume the shape the schema promised.
 */
export async function referenceIssues(
  ctx: CommandCtx,
  definition: ContentTypeDefinition,
  values: Record<string, unknown>,
  componentMap: Map<string, ContentTypeDefinition>,
  only?: Set<string>,
): Promise<string[]> {
  const vctx = makeValueValidationCtx(ctx);
  const issues: string[] = [];
  const fields = only ? definition.fields.filter((f) => only.has(f.name)) : definition.fields;
  for (const field of fields) {
    const handler = ctx.services.registry.get(field.type);
    if (!handler.validateValue) continue;
    issues.push(...(await handler.validateValue(field as never, values[field.name], vctx)));
  }
  const nested: Array<{ def: TaxonomyFieldDef; value: unknown }> = [];
  collectNestedTaxonomyValues(fields, values, componentMap, nested);
  const taxonomyHandler = ctx.services.registry.get(FieldType.Taxonomy);
  for (const { def, value } of nested) {
    issues.push(...(await taxonomyHandler.validateValue!(def as never, value, vctx)));
  }
  return issues;
}

const SEARCH_TEXT_CAP = 100_000;
const JSON_TEXT_CAP = 20_000;
const SEARCH_DEPTH = 8;
/** Raw markup or code pasted into a block (an HTML/CSS/JS field) — noise for search, left out */
const LOOKS_LIKE_CODE = /^\s*<|[{};]\s*\n.*[{};]/s;

/** A JSON value written out as "key: value" lines — nested keys joined with " › ", strings and numbers only */
export function jsonSearchText(value: unknown): string {
  const lines: string[] = [];
  let size = 0;
  const walk = (v: unknown, label: string, depth: number): void => {
    if (size > JSON_TEXT_CAP || depth > SEARCH_DEPTH) return;
    if (typeof v === "string" || typeof v === "number") {
      const text = String(v).trim();
      if (!text) return;
      const line = label ? `${label}: ${text}` : text;
      lines.push(line);
      size += line.length + 1;
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item, label, depth + 1);
    } else if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) walk(child, label ? `${label} › ${k}` : k, depth + 1);
    }
  };
  walk(value, "", 0);
  return lines.join("\n").slice(0, JSON_TEXT_CAP);
}

/** Alt texts written on a media value (one `{id, alt}` or a list of them) */
function mediaAltText(value: unknown): string {
  const list = Array.isArray(value) ? value : [value];
  return list
    .map((m) => (m && typeof m === "object" ? (m as { alt?: unknown }).alt : null))
    .filter((alt): alt is string => typeof alt === "string" && alt.trim() !== "")
    .join(" ");
}

/**
 * Text extraction for search indexing (T1.8) — stored in entries.search_text, read by full-text search and
 * embedded for semantic search. Walks into components and dynamic-zone blocks, where most page text lives.
 * A field is left out with `searchable: false`; a JSON field is in only with `searchable: true`.
 * Inside blocks, slugs (uid), URLs and values that look like pasted code are left out as noise.
 */
export function buildSearchText(
  ctx: CommandCtx,
  definition: ContentTypeDefinition,
  values: Record<string, unknown>,
  componentMap?: Map<string, ContentTypeDefinition>,
): string {
  const parts: string[] = [];
  let size = 0;
  const push = (text: string) => {
    if (!text || size > SEARCH_TEXT_CAP) return;
    parts.push(text);
    size += text.length + 1;
  };
  const walk = (fields: FieldDef[], obj: Record<string, unknown>, depth: number): void => {
    for (const field of fields) {
      const value = obj[field.name];
      if (value === null || value === undefined || field.searchable === false) continue;
      const nested = depth > 0;
      if (field.type === FieldType.Json) {
        if (field.searchable === true) push(jsonSearchText(value));
      } else if (field.type === FieldType.Media) {
        push(mediaAltText(value));
      } else if (field.type === FieldType.Component || field.type === FieldType.DynamicZone) {
        if (!componentMap || depth >= SEARCH_DEPTH) continue;
        const items = Array.isArray(value) ? value : [value];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const b = item as Record<string, unknown>;
          const def = componentMap.get(field.type === FieldType.Component ? field.component : String(b.__component));
          if (def) walk(def.fields as FieldDef[], b, depth + 1);
        }
      } else {
        if (nested && (field.type === FieldType.Uid || (field.type === FieldType.Text && (field as { format?: string }).format === "url"))) continue;
        const handler = ctx.services.registry.get(field.type);
        if (!handler.extractText) continue;
        const text = handler.extractText(field as never, value);
        if (nested && field.searchable !== true && field.type === FieldType.Text && LOOKS_LIKE_CODE.test(text)) continue;
        push(text);
      }
    }
  };
  walk(definition.fields as FieldDef[], values, 0);
  return parts.join("\n").slice(0, SEARCH_TEXT_CAP);
}
