/** Common entry-save procedure — shared by create/update/restore (junction of T1.4~1.8) */
import { and, eq } from "drizzle-orm";
import { ContentTypeKind, EntryStatus } from "@prina/shared";
import { entries, locales } from "../../db/schema/index.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import type { CommandCtx } from "../../commands/context.js";
import type { ContentTypeRow } from "../content-type/repo.js";
import { buildSearchText, validateEntryValues } from "./validate.js";
import { schemaIssuesOf, stripStaleKeys } from "./schema-issues.js";
import { ensureBlockIds } from "./block-ids.js";
import { loadComponentMap } from "../content-type/repo.js";
import { hasNestedFields } from "../../content/relation-paths.js";
import {
  assertExclusiveRelations,
  assertNoSelfReference,
  assertUniqueValues,
  deriveUidValues,
} from "./unique.js";
import { computeCompleteness } from "./completeness.js";
import { resolveEffectiveValues, syncVariantChildren, type EntryRow } from "./variants.js";
import { syncEntryRelations } from "./relations.js";
import { syncAssetUsages } from "./asset-usages.js";
import { recordVersion } from "./versions.js";
import { enqueueEmbedding } from "../delivery/semantic.js";
import { emitEntryEvent } from "../../commands/context.js";
import { afterDirectSave, afterRevisionSave } from "./source-changes.js";
import { saveRevision, workingCopy, workingSeo, workingValues } from "./revision.js";

export async function defaultLocale(ctx: CommandCtx): Promise<string> {
  const [row] = await ctx.db
    .select({ code: locales.code })
    .from(locales)
    .where(and(eq(locales.workspaceId, ctx.workspaceId), eq(locales.isDefault, true)))
    .limit(1);
  return row?.code ?? "ko";
}

/**
 * The entry as stored: for a published entry `values` is what is live and the revision columns hold the
 * saved changes (78-IMPL). Only code that moves a revision in or out reads this; everything else on the
 * management side takes `getEntryScoped`.
 */
export async function getEntryRaw(
  ctx: CommandCtx,
  contentType: ContentTypeRow,
  id: string,
): Promise<EntryRow> {
  const [row] = await ctx.db
    .select()
    .from(entries)
    .where(
      and(
        eq(entries.workspaceId, ctx.workspaceId),
        eq(entries.contentTypeId, contentType.id),
        eq(entries.id, id),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError(`Entry ${id} not found`);
  return row;
}

/** The entry as the people editing it see it — a published entry's saved changes included (78-IMPL) */
export async function getEntryScoped(
  ctx: CommandCtx,
  contentType: ContentTypeRow,
  id: string,
): Promise<EntryRow> {
  return workingCopy(await getEntryRaw(ctx, contentType, id));
}

export async function loadParent(ctx: CommandCtx, entry: EntryRow): Promise<EntryRow | null> {
  if (!entry.parentEntryId) return null;
  const [row] = await ctx.db
    .select()
    .from(entries)
    .where(eq(entries.id, entry.parentEntryId))
    .limit(1);
  return row ?? null;
}

export interface SavedEntry {
  entry: EntryRow;
  version: number;
  variants: { created: number; removed: number; kept: number };
}

/**
 * Saves an entry row whose values are finalized, with validation and derived-data computation.
 * Steps: validate values → search_text & completeness → UPDATE → version snapshot → sync variants & relations
 *
 * A PUBLISHED entry is not written over (78-IMPL): the values become its saved revision and nothing public
 * changes — no search text, no relation index, no event — until the revision is published
 * (entry.transition). `entry` may be a working copy or the stored row; what is stored is read again here.
 */
export async function persistEntryValues(
  ctx: CommandCtx,
  contentType: ContentTypeRow,
  entry: EntryRow,
  rawValues: Record<string, unknown>,
  opts: { /** remove the values of fields that are no longer in the definition (56-IMPL) */ dropRemovedFields?: boolean } = {},
): Promise<SavedEntry> {
  // A field removed from the type after this entry was saved leaves its key in the stored values; every
  // later save merged it back and failed additionalProperties (hikrobot site_assets, 2026-11-03). Drop such
  // stale keys — only keys already in the stored values qualify, so a key the caller invents is still a 422.
  // The same holds inside components and dynamic-zone blocks (56-IMPL): a field removed from a component
  // definition used to lock every entry using it.
  // Those leftover values are not thrown away behind the editor's back: they stay in storage (ignored by
  // validation) until someone confirms their removal on the entry — `dropRemovedFields`.
  const [raw] = await ctx.db.select().from(entries).where(eq(entries.id, entry.id)).limit(1);
  if (!raw) throw new NotFoundError(`Entry ${entry.id} not found`);
  const stored = workingValues(raw);
  const componentMap = await loadComponentMap(ctx.db, ctx.workspaceId);
  const kept = opts.dropRemovedFields ? stripStaleKeys(contentType.definition, rawValues, componentMap, stored) : rawValues;
  const derived = await deriveUidValues(ctx, contentType, entry, kept);
  // Dynamic-zone blocks get a stable `_id` before validation (39-IMPL) — the schema admits the key
  const nextValues = hasNestedFields(contentType.definition)
    ? ensureBlockIds(contentType.definition, derived, componentMap)
    : derived;
  try {
    // what was left behind by a removed field is not judged; a key the caller invents still is
    await validateEntryValues(ctx, contentType, stripStaleKeys(contentType.definition, nextValues, componentMap, stored));
  } catch (err) {
    // A field the caller did not touch may no longer fit the schema after a schema change (56-IMPL). That
    // must not lock the entry: the save goes through when every problem sits in a field whose value is
    // exactly what was stored. Publishing is where such an entry stops (entry.transition).
    if (!(err instanceof ValidationError)) throw err;
    const issues = await schemaIssuesOf(ctx, contentType, nextValues, { componentMap });
    const same = (field: string) => field in stored && JSON.stringify(stored[field]) === JSON.stringify(nextValues[field]);
    if (issues.length === 0 || !issues.every((i) => same(i.field))) throw err;
  }
  assertNoSelfReference(contentType, entry, nextValues);
  await assertUniqueValues(ctx, contentType, entry, nextValues);
  await assertExclusiveRelations(ctx, contentType, entry, nextValues);

  if (raw.status === EntryStatus.Published) {
    const updated = await saveRevision(ctx, raw, { values: nextValues, seo: workingSeo(raw) });
    await syncAssetUsages(ctx, contentType.definition, updated, componentMap); // an image used only by saved changes is in use
    // A saved entry is a reviewed entry — clear AI-draft provenance (IMPL-ai-locale-translation)
    if (updated.aiDraft) await ctx.db.update(entries).set({ aiDraft: null }).where(eq(entries.id, raw.id));
    await afterRevisionSave(ctx, contentType, { values: stored, seo: workingSeo(raw) }, updated);
    const view = workingCopy({ ...updated, aiDraft: null });
    const version = await recordVersion(ctx, view);
    return { entry: view, version, variants: { created: 0, removed: 0, kept: 0 } };
  }

  const { entry: updated, variants } = await applyLiveValues(ctx, contentType, raw, nextValues, {
    // A saved entry is a reviewed entry — clear AI-draft provenance (IMPL-ai-locale-translation)
    aiDraft: null,
    updatedBy: ctx.actor.id && ctx.actor.type === "human" ? ctx.actor.id : null,
  });
  const version = await recordVersion(ctx, updated);
  // a first version has nothing before it: a language version added later starts from the source as it is
  if (version > 1) await afterDirectSave(ctx, contentType, raw, updated);
  return { entry: workingCopy(updated), version, variants };
}

/**
 * Writes `nextValues` as the entry's own values — the live ones when it is (or becomes) published — and
 * brings everything derived from them in line: search text, completeness, variant children, the relation
 * index, asset usage. `patch` rides along in the same UPDATE (status, SEO, emptying the revision …).
 * When the row is published afterwards, the content of something public just changed: the embedding is
 * queued again and `updated` goes out. The caller records the version.
 */
export async function applyLiveValues(
  ctx: CommandCtx,
  contentType: ContentTypeRow,
  raw: EntryRow,
  nextValues: Record<string, unknown>,
  patch: Partial<typeof entries.$inferInsert> = {},
): Promise<{ entry: EntryRow; variants: { created: number; removed: number; kept: number } }> {
  const parent = await loadParent(ctx, raw);
  const effective = resolveEffectiveValues(
    contentType.definition,
    { ...raw, values: nextValues },
    parent,
  );
  // required fields are looked for inside components and blocks too
  const completenessComponents = await loadComponentMap(ctx.db, ctx.workspaceId);
  const completeness = computeCompleteness(
    ctx.services.registry,
    contentType.definition,
    effective,
    (uid) => completenessComponents.get(uid),
  );
  const searchText = buildSearchText(ctx, contentType.definition, effective, completenessComponents);

  const [updated] = await ctx.db
    .update(entries)
    .set({
      values: nextValues,
      searchText,
      completeness: { score: completeness.score },
      updatedAt: new Date(),
      ...patch,
    })
    .where(eq(entries.id, raw.id))
    .returning();

  const variants = await syncVariantChildren(ctx, contentType.definition, updated!);
  await syncEntryRelations(ctx, contentType.definition, updated!);
  await syncAssetUsages(ctx, contentType.definition, updated!); // T4.3
  // If content changes while published, re-enqueue semantic embedding (T9.3, no-op without pgvector)
  if (updated!.status === EntryStatus.Published) {
    await enqueueEmbedding(ctx.db, updated!.id, ctx.workspaceId);
    // Entry lifecycle fan-out (EE chatbot knowledge, C0) — errors are logged, never thrown
    await emitEntryEvent(ctx, {
      kind: "updated",
      entryId: updated!.id,
      workspaceId: ctx.workspaceId,
      typeUid: contentType.uid,
      locale: updated!.locale,
    });
  }
  return { entry: updated!, variants };
}

export function assertKindAllowsCreate(
  contentType: ContentTypeRow,
  existingCount: number,
): boolean {
  return !(contentType.kind === ContentTypeKind.Single && existingCount > 0);
}
