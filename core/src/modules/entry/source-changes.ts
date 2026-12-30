/**
 * Source change notices (87-IMPL) — when a field of the default-language version is published with another
 * value, the document's other language versions are told which field, and what it said before.
 *
 * Nothing is written into the other versions' values. Each keeps a list of its own (`entries.source_changes`)
 * of the fields someone still has to look at; a field leaves the list when it is edited (and, in a published
 * version, re-published), translated again, or dismissed.
 *
 * What the list holds is the source text the translation was last in step with (`was`). The text as it is now
 * is never copied: it is read from the default-language version, so the two cannot drift apart.
 */
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { EntryStatus } from "@prina/shared";
import type { EntrySeo } from "@prina/shared";
import { entries } from "../../db/schema/index.js";
import type { CommandCtx } from "../../commands/context.js";
import type { ContentTypeRow } from "../content-type/repo.js";
import { hasRevision, sameJson } from "./revision.js";
import { defaultLocale } from "./save-helpers.js";
import type { EntryRow } from "./variants.js";

export interface SourceChange {
  /** the source value this translation was last in step with */
  was: unknown;
  /** when the source was last published with another value, and by whom */
  at: string;
  by: string | null;
  /** still to be looked at — kept in step with the source so that lists can be narrowed by it in SQL */
  open: boolean;
  /**
   * What someone did about it, and the source value they saw. `edited` waits for the re-publish of a
   * published version (throwing its saved changes away brings the notice back); `dismissed` can be undone.
   */
  done?: { how: "edited" | "dismissed"; seen: unknown };
  /**
   * The translation was made from saved changes the source had not published yet: `was` is newer than the
   * live source, which is this. No notice for as long as the source stays there.
   */
  ahead?: unknown;
}
export type SourceChanges = Record<string, SourceChange>;

/** The SEO record's keys stand beside field names — a `$` cannot start a field name */
const SEO_PREFIX = "$seo.";
const SEO_KEYS: Array<keyof EntrySeo> = ["metaTitle", "metaDescription", "keywords", "canonical", "ogImage", "ogTitle", "ogDescription", "noindex"];
type Content = Pick<EntryRow, "values" | "seo">;

const keysOf = (type: ContentTypeRow): string[] => [...type.definition.fields.map((f) => f.name), ...SEO_KEYS.map((k) => SEO_PREFIX + k)];
const valueAt = (of: Content, key: string): unknown =>
  (key.startsWith(SEO_PREFIX) ? (of.seo as Record<string, unknown> | null)?.[key.slice(SEO_PREFIX.length)] : (of.values as Record<string, unknown> | null)?.[key]) ?? null;

/** Block ids are bookkeeping, and an emptied field is an empty field however it is stored — a switch never touched is off */
function plain(v: unknown): unknown {
  if (v === undefined || v === "" || v === false || (Array.isArray(v) && v.length === 0)) return null;
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "_id").map(([k, x]) => [k, plain(x)]).filter(([, x]) => x !== null));
  }
  return v;
}
export const sameContent = (a: unknown, b: unknown): boolean => sameJson(plain(a), plain(b));
const changedKeys = (type: ContentTypeRow, a: Content, b: Content): string[] => keysOf(type).filter((k) => !sameContent(valueAt(a, k), valueAt(b, k)));

/** What the translation was last in step with, counting what was done about the notice */
const base = (c: SourceChange): unknown => (c.done ? c.done.seen : c.was);
const stamp = (ctx: CommandCtx) => ({ at: new Date().toISOString(), by: ctx.actor.label ?? null });

/** Brings `open` in line with the source as it is, and drops what is in step again. `told` = it is the source that moved: when, by whom */
function settle(changes: SourceChanges, source: EntryRow | null, told?: ReturnType<typeof stamp>): SourceChanges | null {
  const out: SourceChanges = {};
  for (const [key, c] of Object.entries(changes)) {
    const now = source ? valueAt(source, key) : null;
    if (!c.done && sameContent(c.was, now)) continue;
    const open = source?.status === EntryStatus.Published && !sameContent(base(c), now) && !("ahead" in c && sameContent(c.ahead, now));
    // it is told when it is published — a change noted while the source was a draft is dated then
    out[key] = { ...c, ...(told && open && !c.open ? told : {}), open };
  }
  return Object.keys(out).length ? out : null;
}

async function store(ctx: CommandCtx, row: EntryRow, next: SourceChanges | null): Promise<void> {
  if (sameJson(next, row.sourceChanges ?? null)) return;
  // not a save: updatedAt stays
  await ctx.db.update(entries).set({ sourceChanges: next }).where(eq(entries.id, row.id));
}

/** The document's default-language version as stored — `values`/`seo` are what is live when it is published */
async function sourceOf(ctx: CommandCtx, row: EntryRow): Promise<EntryRow | null> {
  const [source] = await ctx.db
    .select()
    .from(entries)
    .where(and(eq(entries.documentId, row.documentId), eq(entries.contentTypeId, row.contentTypeId), eq(entries.locale, await defaultLocale(ctx)), isNull(entries.parentEntryId)))
    .limit(1);
  return source ?? null;
}

/**
 * The default-language version's own content or status moved from `before` to `after`: the other versions are
 * told. A change made while it is not published is noted without a word, and told when it is published.
 */
async function tellOthers(ctx: CommandCtx, type: ContentTypeRow, before: Content, after: EntryRow): Promise<void> {
  const others = await ctx.db
    .select()
    .from(entries)
    .where(and(eq(entries.documentId, after.documentId), eq(entries.contentTypeId, after.contentTypeId), ne(entries.id, after.id), isNull(entries.parentEntryId)))
    .orderBy(entries.id)
    .for("update");
  if (others.length === 0) return;
  const changed = changedKeys(type, before, after);
  for (const other of others) {
    const next: SourceChanges = { ...(other.sourceChanges ?? {}) };
    for (const key of changed) {
      const { ahead: _gone, ...known } = next[key] ?? { was: valueAt(before, key), open: false };
      next[key] = { ...known, ...stamp(ctx) };
    }
    await store(ctx, other, settle(next, after, stamp(ctx)));
  }
}

const isSource = async (ctx: CommandCtx, row: EntryRow) => !row.parentEntryId && row.locale === (await defaultLocale(ctx));

/** After a save that wrote `after`'s own content (an entry that is not published) */
export async function afterDirectSave(ctx: CommandCtx, type: ContentTypeRow, before: Content, after: EntryRow): Promise<void> {
  if (await isSource(ctx, after)) return tellOthers(ctx, type, before, after);
  if (after.sourceChanges) await markEdited(ctx, after, changedKeys(type, before, after));
}

/** After a save that went into a published entry's saved changes. `before` = the working copy as it was */
export async function afterRevisionSave(ctx: CommandCtx, type: ContentTypeRow, before: Content, after: EntryRow): Promise<void> {
  if (!after.sourceChanges) return; // the default language never has any: its own change is told when published
  const working = hasRevision(after) ? { values: after.draftValues ?? after.values, seo: after.draftSeo ?? null } : after;
  await markEdited(ctx, after, changedKeys(type, before, working), working);
}

async function markEdited(ctx: CommandCtx, row: EntryRow, keys: string[], working?: Content): Promise<void> {
  const source = await sourceOf(ctx, row);
  const next: SourceChanges = { ...(row.sourceChanges ?? {}) };
  for (const key of keys) {
    const c = next[key];
    if (!c) continue;
    const now = source ? valueAt(source, key) : null;
    if (row.status !== EntryStatus.Published) {
      delete next[key];
    } else if (working && sameContent(valueAt(working, key), valueAt(row, key))) {
      // edited back to what is live: nothing was done about it after all
      if (c.done?.how === "edited") delete (next[key] = { ...c }).done;
    } else if (!(c.done?.how === "dismissed" && sameContent(c.done.seen, now))) {
      next[key] = { ...c, done: { how: "edited", seen: now } };
    }
  }
  await store(ctx, row, settle(next, source));
}

/** After the workflow moved an entry: published, re-published or taken off the site */
export async function afterTransition(ctx: CommandCtx, type: ContentTypeRow, before: EntryRow, after: EntryRow): Promise<void> {
  if (await isSource(ctx, after)) return tellOthers(ctx, type, before, after);
  if (!after.sourceChanges || hasRevision(after)) return;
  // what was edited is now the version's own content — the notice it answered is over
  const next: SourceChanges = {};
  for (const [key, { done, ...c }] of Object.entries(after.sourceChanges)) next[key] = done ? { ...c, was: done.seen } : c;
  await store(ctx, after, settle(next, await sourceOf(ctx, after)));
}

/** After a published entry's saved changes were thrown away: what they answered is unanswered again */
export async function afterDiscard(ctx: CommandCtx, after: EntryRow): Promise<void> {
  if (!after.sourceChanges) return;
  const next: SourceChanges = {};
  for (const [key, c] of Object.entries(after.sourceChanges)) {
    const { done, ...rest } = c;
    next[key] = done?.how === "edited" ? rest : c;
  }
  await store(ctx, after, settle(next, await sourceOf(ctx, after)));
}

/** The default-language version is gone: there is nothing to be in step with */
export async function afterDelete(ctx: CommandCtx, gone: EntryRow): Promise<void> {
  if (!(await isSource(ctx, gone))) return;
  await ctx.db.update(entries).set({ sourceChanges: null }).where(and(eq(entries.documentId, gone.documentId), eq(entries.workspaceId, ctx.workspaceId)));
}

/** Another language became the default: what the notices compared with is no longer the source */
export async function forgetSourceChanges(ctx: CommandCtx): Promise<void> {
  await ctx.db.update(entries).set({ sourceChanges: null }).where(and(eq(entries.workspaceId, ctx.workspaceId), sql`${entries.sourceChanges} IS NOT NULL`));
}

/**
 * After an AI translation wrote `translated` (a new version, or chosen fields of an existing one) from
 * `source` — the working copy it was given, which may hold changes that are not published yet.
 */
export async function afterTranslation(ctx: CommandCtx, type: ContentTypeRow, entryId: string, source: Content & Pick<EntryRow, "id" | "locale">, translated: { created: true } | { created: false; fields: string[]; seo: boolean }): Promise<void> {
  const [row] = await ctx.db.select().from(entries).where(eq(entries.id, entryId)).limit(1);
  if (!row) return;
  const original = await sourceOf(ctx, row);
  if (!original) return;
  if (source.id !== original.id) {
    // from another translation: a new version is as far behind as the one it was made from
    if (!translated.created) return markEdited(ctx, row, keysTranslated(type, translated));
    const [from] = await ctx.db.select({ changes: entries.sourceChanges }).from(entries).where(eq(entries.id, source.id)).limit(1);
    const next = Object.fromEntries(Object.entries(from?.changes ?? {}).map(([k, { done, ...c }]) => [k, done?.how === "dismissed" ? { ...c, was: done.seen } : c]));
    return store(ctx, row, settle(next, original));
  }
  const next: SourceChanges = { ...(row.sourceChanges ?? {}) };
  const working: Content = hasRevision(row) ? { values: row.draftValues ?? row.values, seo: row.draftSeo ?? null } : row;
  for (const key of translated.created ? keysOf(type) : keysTranslated(type, translated)) {
    const seen = valueAt(source, key);
    const now = valueAt(original, key);
    const ahead = sameContent(seen, now) ? {} : { ahead: now };
    const { ahead: _gone, done: _done, ...known } = next[key] ?? { was: now, open: false, ...stamp(ctx) };
    if (row.status === EntryStatus.Published && !sameContent(valueAt(working, key), valueAt(row, key))) {
      // the new text waits in the saved changes; without a notice before, throwing it away needs none after
      if (next[key] || "ahead" in ahead) next[key] = { ...known, ...ahead, done: { how: "edited", seen } };
    } else {
      delete next[key];
      if ("ahead" in ahead) next[key] = { ...known, ...ahead, was: seen };
    }
  }
  await store(ctx, row, settle(next, original));
}
const keysTranslated = (type: ContentTypeRow, t: { fields: string[]; seo: boolean }): string[] => {
  const names = new Set(t.fields.map((path) => path.split(".")[0]!));
  return keysOf(type).filter((k) => (k.startsWith(SEO_PREFIX) ? t.seo : names.has(k)));
};

/** Dismisses notices of one entry (all that are open when `fields` is not given), or takes that back */
export async function dismiss(ctx: CommandCtx, row: EntryRow, fields: string[] | undefined, undo: boolean): Promise<string[]> {
  const source = await sourceOf(ctx, row);
  const next: SourceChanges = { ...(row.sourceChanges ?? {}) };
  const touched: string[] = [];
  for (const key of fields ?? Object.keys(next)) {
    const c = next[key];
    if (!c || (undo ? c.done?.how !== "dismissed" : !c.open)) continue;
    const { done: _done, ...rest } = c;
    next[key] = undo ? rest : { ...c, done: { how: "dismissed", seen: source ? valueAt(source, key) : null } };
    touched.push(key);
  }
  await store(ctx, row, settle(next, source));
  return touched;
}

export interface SourceChangeView {
  /** a field name, or `$seo.<key>` for the SEO record */
  field: string;
  /** `open` = to be looked at; `edited` = edited in the saved changes, over when they are published */
  state: "open" | "edited";
  was: unknown;
  now: unknown;
  at: string;
  by: string | null;
  /** the source's value may not be read by this actor — `was` and `now` are left out */
  hidden?: true;
}

/** An entry's notices with the source text before and now. `readable` masks field values for the actor */
export async function sourceChangesOf(ctx: CommandCtx, type: ContentTypeRow, row: EntryRow, readable: (values: Record<string, unknown>, locale: string) => Promise<Record<string, unknown>>): Promise<{ entryId: string; locale: string; changes: SourceChangeView[] } | null> {
  if (!row.sourceChanges) return null;
  const source = await sourceOf(ctx, row);
  if (!source || source.status !== EntryStatus.Published) return null;
  const order = keysOf(type);
  const listed = Object.entries(row.sourceChanges)
    .filter(([key, c]) => order.includes(key) && (c.open || (c.done?.how === "edited" && !sameContent(c.was, valueAt(source, key)))))
    .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
  const seen = await readable(Object.fromEntries(listed.filter(([k]) => !k.startsWith(SEO_PREFIX)).map(([k]) => [k, true])), source.locale);
  const changes = listed.map(([field, c]): SourceChangeView => {
    const head = { field, state: c.open ? ("open" as const) : ("edited" as const), at: c.at, by: c.by };
    if (!field.startsWith(SEO_PREFIX) && !(field in seen)) return { ...head, was: null, now: null, hidden: true };
    return { ...head, was: c.open ? base(c) : c.was, now: valueAt(source, field) };
  });
  return changes.length ? { entryId: source.id, locale: source.locale, changes } : null;
}

export const openCount = (row: Pick<EntryRow, "sourceChanges">): number => Object.values(row.sourceChanges ?? {}).filter((c) => c.open).length;
/** SQL: the row has a notice that is still to be looked at */
export const hasOpenChange = (column: unknown) => sql`COALESCE(jsonb_path_exists(${column}, '$.* ? (@.open == true)'), false)`;

// ── Schema changes ──────────────────────────────────────────

/** Entries a schema change took off the site (56-IMPL) — `before` as they were, each with its own content now changed or not */
export async function afterDemotion(ctx: CommandCtx, types: ContentTypeRow[], before: EntryRow[]): Promise<void> {
  const typeOf = new Map(types.map((t) => [t.id, t]));
  const source = await defaultLocale(ctx);
  for (const was of before) {
    // of a source only those with other versions matter; of the others only those with notices
    if (was.parentEntryId || (was.locale !== source && !was.sourceChanges)) continue;
    const [now] = await ctx.db.select().from(entries).where(eq(entries.id, was.id)).limit(1);
    const type = typeOf.get(was.contentTypeId);
    if (now && type) await afterTransition(ctx, type, was, now);
  }
}

/** Notices follow a field that was renamed: in the type (their key), or inside a component (what they remember) */
export function renameSourceChanges(changes: SourceChanges, renames: Record<string, string>, inside: ((values: Record<string, unknown>) => Record<string, unknown> | null) | null): SourceChanges {
  const value = (key: string, v: unknown): unknown => (inside && !key.startsWith(SEO_PREFIX) ? (inside({ [key]: v })?.[key] ?? v) : v);
  return Object.fromEntries(
    Object.entries(changes).map(([key, c]) => [
      renames[key] ?? key,
      { ...c, was: value(key, c.was), ...(c.done ? { done: { ...c.done, seen: value(key, c.done.seen) } } : {}), ...("ahead" in c ? { ahead: value(key, c.ahead) } : {}) },
    ]),
  );
}

/** Fields that left the type take their notices with them */
export async function dropSourceChanges(ctx: CommandCtx, type: ContentTypeRow): Promise<void> {
  const keep = new Set(keysOf(type));
  const rows = await ctx.db.select({ id: entries.id, changes: entries.sourceChanges }).from(entries).where(and(eq(entries.contentTypeId, type.id), sql`${entries.sourceChanges} IS NOT NULL`));
  for (const row of rows) {
    const left = Object.entries(row.changes ?? {}).filter(([key]) => keep.has(key));
    if (left.length === Object.keys(row.changes ?? {}).length) continue;
    await ctx.db.update(entries).set({ sourceChanges: left.length ? Object.fromEntries(left) : null }).where(eq(entries.id, row.id));
  }
}
