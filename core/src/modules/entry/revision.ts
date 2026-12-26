/**
 * Saved changes to a published entry (78-IMPL).
 *
 * A published entry keeps what is on the site in `values`/`seo`; a save writes the working copy to
 * `draft_values`/`draft_seo` instead and nothing public moves until it is re-published. Every public reader
 * (delivery, search, embeddings, sitemap, knowledge, webhooks) still reads `values` of published rows, so a
 * reader that was never told about revisions serves the published version — it cannot leak a draft.
 *
 * The management side sees the working copy: `workingCopy()` is what `getEntryScoped` and the lists hand out.
 */
import { eq } from "drizzle-orm";
import { EntryStatus } from "@prina/shared";
import type { EntrySeo } from "@prina/shared";
import { entries } from "../../db/schema/index.js";
import type { CommandCtx } from "../../commands/context.js";
import type { EntryRow } from "./variants.js";

/** A published entry with saved changes that are not on the site yet */
export const hasRevision = (e: Pick<EntryRow, "status" | "draftStatus">): boolean =>
  e.status === EntryStatus.Published && e.draftStatus !== null && e.draftStatus !== undefined;

/**
 * The entry as the people editing it see it: the revision's values, SEO and save time when there is one.
 * `status` stays the live status and `draftStatus` says where the revision stands. The two revision payload
 * columns are left out — `values`/`seo` already are the working copy — and so are the source change notices,
 * which hold values of another language version: they are handed out masked (87-IMPL).
 */
export function workingCopy<T extends EntryRow>(row: T): T {
  const { draftValues, draftSeo, sourceChanges: _s, ...rest } = row;
  if (!hasRevision(row)) return rest as unknown as T;
  return {
    ...rest,
    values: draftValues ?? row.values,
    seo: draftSeo ?? null,
    updatedAt: row.draftUpdatedAt ?? row.updatedAt,
    updatedBy: row.draftUpdatedBy ?? row.updatedBy,
  } as unknown as T;
}

/** JSON equality that does not care about key order (jsonb returns keys in its own order) */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameJson(v, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  if (keys.length !== Object.keys(bo).filter((k) => bo[k] !== undefined).length) return false;
  return keys.every((k) => k in bo && sameJson(ao[k], bo[k]));
}

/** Columns that hold a revision, emptied */
export const NO_REVISION = {
  draftValues: null,
  draftSeo: null,
  draftStatus: null,
  draftUpdatedAt: null,
  draftUpdatedBy: null,
} as const;

/**
 * Writes the working copy of a PUBLISHED entry. A working copy equal to what is live is no revision at all:
 * the columns are emptied, so saving without a change (or changing something back) does not leave the entry
 * marked as modified. A new revision starts as `draft`; an existing one keeps where it stands.
 * `raw` is the stored row (not a working copy).
 */
export async function saveRevision(
  ctx: CommandCtx,
  raw: EntryRow,
  next: { values: Record<string, unknown>; seo: EntrySeo | null },
): Promise<EntryRow> {
  const same = sameJson(next.values, raw.values) && sameJson(next.seo, raw.seo ?? null);
  const [updated] = await ctx.db
    .update(entries)
    .set(
      same
        ? { ...NO_REVISION }
        : {
            draftValues: next.values,
            draftSeo: next.seo,
            draftStatus: raw.draftStatus ?? EntryStatus.Draft,
            draftUpdatedAt: new Date(),
            draftUpdatedBy: ctx.actor.id && ctx.actor.type === "human" ? ctx.actor.id : null,
          },
    )
    .where(eq(entries.id, raw.id))
    .returning();
  return updated!;
}

/** The working copy's SEO record of a stored row */
export const workingSeo = (raw: EntryRow): EntrySeo | null => (hasRevision(raw) ? (raw.draftSeo ?? null) : (raw.seo ?? null));
/** The working copy's values of a stored row */
export const workingValues = (raw: EntryRow): Record<string, unknown> =>
  (hasRevision(raw) ? (raw.draftValues ?? raw.values) : raw.values) as Record<string, unknown>;
