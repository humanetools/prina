/**
 * Workspace export / import (transfer.ts) — the part a knowledge-base workspace adds: its sources, the
 * statements and entities read from them, and what people decided about them (corrections, merges,
 * misreadings, conflicts settled). The copy says the same things under the same numbers (S12, E7, ST134)
 * and nothing has to be read again.
 *
 * What stays behind: the log of questions, what was spent, who has opened what, and the ids of people —
 * their names travel as the label on what they did. Vectors are not carried either: the place it arrives
 * at embeds with its own model.
 *
 * Decisions and misreadings are keyed by wording, not by id, so they hold in the copy as they are.
 */
import { randomUUID } from "node:crypto";
import { and, count, eq, getTableColumns, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { CommandCtx } from "../../commands/context.js";
import {
  assets,
  kbCounters,
  kbDecisions,
  kbEntities,
  kbEntityNames,
  kbEntityPairs,
  kbGaps,
  kbKept,
  kbPassages,
  kbSources,
  kbStatementEntities,
  kbStatementLinks,
  kbStatements,
  kbSuppressed,
} from "../../db/schema/index.js";

type Row = Record<string, unknown>;

/** In the order they go in: what is pointed at first */
const TABLES = {
  sources: kbSources,
  passages: kbPassages,
  entities: kbEntities,
  entityNames: kbEntityNames,
  statements: kbStatements,
  statementEntities: kbStatementEntities,
  statementLinks: kbStatementLinks,
  kept: kbKept,
  entityPairs: kbEntityPairs,
  suppressed: kbSuppressed,
  decisions: kbDecisions,
  gaps: kbGaps,
  counters: kbCounters,
} as const;
type Part = keyof typeof TABLES;
export const KB_PARTS = Object.keys(TABLES) as Part[];

export type KbBundle = Record<Part, Row[]>;

/** Ids of people on the old install — they mean nothing on another one */
const PEOPLE = ["addedBy", "removedBy", "voidBy", "decidedBy"];

export interface KbFile {
  sourceId: string;
  filename: string;
  mime: string;
  sourceUrl: string;
  upload: { url: string; method: string; headers?: Record<string, string> };
}

/** null when the workspace holds no knowledge base */
export async function exportKb(ctx: CommandCtx, w: string): Promise<KbBundle | null> {
  if (!(await hasKb(ctx, w))) return null;
  const out = {} as KbBundle;
  for (const part of KB_PARTS) {
    if (part === "statementEntities") {
      // the one table without a workspace of its own
      out[part] = (
        await ctx.db
          .select({ statementId: kbStatementEntities.statementId, entityId: kbStatementEntities.entityId, position: kbStatementEntities.position })
          .from(kbStatementEntities)
          .innerJoin(kbStatements, eq(kbStatements.id, kbStatementEntities.statementId))
          .where(eq(kbStatements.workspaceId, w))
      ) as Row[];
      continue;
    }
    const table = TABLES[part];
    const rows = (await ctx.db.select().from(table as typeof kbSources).where(eq((table as typeof kbSources).workspaceId, w))) as Row[];
    out[part] = rows.map((row) => {
      const { workspaceId: _w, ...rest } = row;
      for (const k of PEOPLE) if (k in rest) rest[k] = null;
      if ("by" in rest && rest.by !== "system") rest.by = part === "statementLinks" ? "person" : null;
      return rest;
    });
  }
  const adapter = ctx.services.storage.adapter;
  out.sources = await Promise.all(
    // a source whose file is an asset of the media library (91-IMPL) travels with that asset: no file of its own
    out.sources.map(async ({ storageKey, ...s }) => ({ ...s, ...(storageKey && !s.assetId ? { downloadUrl: await adapter.downloadUrl(String(storageKey)) } : {}) })),
  );
  return out;
}

export async function hasKb(ctx: CommandCtx, w: string): Promise<boolean> {
  const [r] = await ctx.db.select({ n: count() }).from(kbSources).where(eq(kbSources.workspaceId, w));
  return Number(r?.n ?? 0) > 0;
}

/** Every id the knowledge base defines — for transfer.ts to give fresh ones */
export const kbIds = (kb: KbBundle): unknown[] => KB_PARTS.flatMap((p) => (kb[p] ?? []).map((r) => r.id).filter(Boolean));

/** A bundle row as the table takes it: only its own columns, moments as dates */
function rowFor(table: PgTable, row: Row, w: string): Row {
  const out: Row = {};
  for (const [key, col] of Object.entries(getTableColumns(table))) {
    if (key === "workspaceId") out[key] = w;
    else if (row[key] !== undefined) out[key] = col.dataType === "date" && row[key] !== null ? new Date(String(row[key])) : row[key];
  }
  return out;
}

const CHUNK = 500;
/** Lay the (already re-numbered) rows in; returns the files whoever runs the copy still has to carry over */
export async function importKb(ctx: CommandCtx, w: string, kb: KbBundle, downloadOf: Map<string, string>): Promise<KbFile[]> {
  const adapter = ctx.services.storage.adapter;
  const files: Array<Omit<KbFile, "upload"> & { key: string }> = [];
  // the files of sources that are assets: the keys the assets were just given here
  const assetIds = kb.sources.flatMap((s) => [s.assetId, s.originAssetId]).filter((x): x is string => typeof x === "string");
  const assetKeys = new Map(
    assetIds.length
      ? (await ctx.db.select({ id: assets.id, storageKey: assets.storageKey }).from(assets).where(and(eq(assets.workspaceId, w), inArray(assets.id, assetIds)))).map((a) => [a.id, a.storageKey] as const)
      : [],
  );
  const sources = kb.sources.map((given) => {
    const s: Row = { ...given, originAssetId: typeof given.originAssetId === "string" && assetKeys.has(given.originAssetId) ? given.originAssetId : null };
    const id = String(s.id);
    if (typeof s.assetId === "string") {
      const key = assetKeys.get(s.assetId) ?? null;
      const waits = s.state === "reading" || s.state === "received";
      // (an asset the bundle did not carry: the source keeps what was read from it, without a file)
      return { ...s, state: waits ? "received" : s.state, addedBy: null, removedBy: null, storageKey: key, assetId: key ? s.assetId : null, ...(waits ? { nextAttemptAt: new Date(Date.now() + 10 * 60_000).toISOString() } : {}) } as Row;
    }
    const url = downloadOf.get(id.toLowerCase());
    // a source caught in the middle of being read is read again; one with a file waits for the file to arrive
    const state = s.state === "reading" ? "received" : s.state;
    const base: Row = { ...s, state, addedBy: null, removedBy: null, storageKey: null };
    if (!url) return base;
    const filename = String(s.filename ?? "file");
    const mime = String(s.mime ?? "application/octet-stream");
    const key = `kb/${w}/${randomUUID()}/${filename.replace(/[^\p{L}\p{N}._-]/gu, "_").slice(-150)}`;
    files.push({ sourceId: id, filename, mime, sourceUrl: url, key });
    return { ...base, storageKey: key, ...(state === "received" ? { nextAttemptAt: new Date(Date.now() + 10 * 60_000).toISOString() } : {}) };
  });
  // the pair's lower id comes first — the fresh ids may stand the other way round
  const entityPairs = kb.entityPairs.map((p) => (String(p.a) < String(p.b) ? p : { ...p, a: p.b, b: p.a }));
  const all: KbBundle = { ...kb, sources, entityPairs };
  for (const part of KB_PARTS) {
    const table = TABLES[part] as PgTable;
    const values = (all[part] ?? []).map((r) => rowFor(table, r, w));
    for (let i = 0; i < values.length; i += CHUNK) await ctx.db.insert(table).values(values.slice(i, i + CHUNK) as never);
  }
  return Promise.all(files.map(async ({ key, ...f }) => ({ ...f, upload: await adapter.presignUpload(key, f.mime, 3600) })));
}
