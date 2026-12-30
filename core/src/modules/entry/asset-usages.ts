/**
 * Usage tracking sync (T4.3) — which entries use an asset. Source data for "Used by" and for deletion
 * protection, so it has to see every place an entry can hold an asset:
 * - fields of the type, and fields inside components and dynamic-zone blocks at any depth (88-IMPL);
 * - images inside rich text, wherever the rich text sits, and `/delivery/assets/<id>` written in any text or JSON;
 * - the entry's own share image (SEO);
 * - what is live AND the saved changes of a published entry — deleting an image used by either breaks something.
 */
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { FieldType } from "@prina/shared";
import type { ContentTypeDefinition, FieldDef } from "@prina/shared";
import { assets, assetUsages, contentTypes, entries, workspaces } from "../../db/schema/index.js";
import type { CommandCtx, Services } from "../../commands/context.js";
import type { Db } from "../../db/client.js";
import { runExclusive } from "../../db/exclusive.js";
import { loadComponentMap } from "../content-type/repo.js";
import type { EntryRow } from "./variants.js";

const MAX_DEPTH = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADDRESS = /\/delivery\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** `field` is the path without list positions (`sections.cards.image`): reordering blocks changes nothing */
export function collectAssetRefs(
  services: Pick<Services, "registry">,
  definition: ContentTypeDefinition,
  values: Record<string, unknown>,
  componentMap: Map<string, ContentTypeDefinition>,
): Array<{ field: string; assetId: string }> {
  const refs: Array<{ field: string; assetId: string }> = [];
  const walk = (def: ContentTypeDefinition, obj: Obj, base: string, depth: number): void => {
    for (const field of def.fields as FieldDef[]) {
      const value = obj[field.name];
      if (value === null || value === undefined) continue;
      const path = base ? `${base}.${field.name}` : field.name;
      if (field.type === FieldType.Component || field.type === FieldType.DynamicZone) {
        if (depth >= MAX_DEPTH) continue;
        for (const item of Array.isArray(value) ? value : [value]) {
          if (!isObject(item)) continue;
          const uid = field.type === FieldType.Component ? field.component : String(item.__component);
          const comp = componentMap.get(uid);
          if (comp) walk(comp, item, path, depth + 1);
        }
        continue;
      }
      const handler = services.registry.get(field.type);
      for (const assetId of handler.extractAssetIds?.(field as never, value) ?? []) refs.push({ field: path, assetId });
      // …and an asset written as its address: in a JSON field, a link in rich text, pasted markup
      if (typeof value === "string" || typeof value === "object") {
        for (const m of JSON.stringify(value).matchAll(ADDRESS)) refs.push({ field: path, assetId: m[1]!.toLowerCase() });
      }
    }
  };
  walk(definition, values, "", 0);
  // a malformed id (an image pasted from elsewhere) is not an asset here
  return refs.filter((r) => UUID.test(r.assetId));
}

export async function syncAssetUsages(
  ctx: Pick<CommandCtx, "db" | "workspaceId" | "services">,
  definition: ContentTypeDefinition,
  entry: EntryRow,
  componentMap?: Map<string, ContentTypeDefinition>,
): Promise<void> {
  const comps = componentMap ?? (await loadComponentMap(ctx.db, ctx.workspaceId));
  const refs = [entry.values, entry.draftValues].flatMap((v) => (v ? collectAssetRefs(ctx.services, definition, v as Obj, comps) : []));
  for (const seo of [entry.seo, entry.draftSeo]) if (seo?.ogImage) refs.push({ field: "seo.ogImage", assetId: seo.ogImage });

  await ctx.db.delete(assetUsages).where(eq(assetUsages.entryId, entry.id));
  if (refs.length === 0) return;

  // References inside richtext skip schema validation, so record only existing assets (FK protection)
  const ids = [...new Set(refs.map((r) => r.assetId))];
  const existingRows = await ctx.db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.workspaceId, ctx.workspaceId), inArray(assets.id, ids)));
  const existing = new Set(existingRows.map((r) => r.id));

  // Duplicate references to the same asset in the same field collapse to one row (matches unique constraint)
  const unique = new Map(
    refs
      .filter((r) => existing.has(r.assetId))
      .map((r) => [`${r.assetId}:${r.field}`, r]),
  );
  if (unique.size === 0) return;
  await ctx.db
    .insert(assetUsages)
    .values(
      [...unique.values()].map((r) => ({
        workspaceId: ctx.workspaceId,
        assetId: r.assetId,
        entryId: entry.id,
        field: r.field,
      })),
    )
    .onConflictDoNothing();
}

// ── Recount (88-IMPL) ───────────────────────────────────────────

/** Raise when what counts as a use changes: every entry is counted again once, at the next start */
const USAGE_RULES = 2;
const USAGE_RULES_KEY = "asset-usages:rules";
const RECOUNT_BATCH = 200;

/** Counts the uses of every entry of a workspace again */
export async function recountAssetUsages(db: Db, services: Services, workspaceId: string): Promise<number> {
  const types = new Map((await db.select().from(contentTypes).where(eq(contentTypes.workspaceId, workspaceId))).map((t) => [t.id, t]));
  const componentMap = await loadComponentMap(db, workspaceId);
  let after = "00000000-0000-0000-0000-000000000000";
  let n = 0;
  for (;;) {
    const ids = await db
      .select({ id: entries.id })
      .from(entries)
      .where(and(eq(entries.workspaceId, workspaceId), gt(entries.id, after)))
      .orderBy(asc(entries.id))
      .limit(RECOUNT_BATCH);
    for (const { id } of ids) {
      // the row is held while its uses are written, so an editor saving it at this moment is not overwritten
      await db.transaction(async (tx) => {
        const [row] = await tx.select().from(entries).where(eq(entries.id, id)).for("update").limit(1);
        const type = row && types.get(row.contentTypeId);
        if (type) await syncAssetUsages({ db: tx as unknown as Db, workspaceId, services }, type.definition, row, componentMap);
      });
      n++;
    }
    if (ids.length < RECOUNT_BATCH) return n;
    after = ids[ids.length - 1]!.id;
  }
}

/** Runs the recount once per rule change, on one instance, in the background after start */
export async function recountAssetUsagesOnce(db: Db, services: Services): Promise<boolean> {
  const done = async () => {
    const res = await db.execute(sql`SELECT value->>'version' AS v FROM instance_settings WHERE key = ${USAGE_RULES_KEY}`);
    return Number((res.rows[0] as { v?: string } | undefined)?.v ?? 0) >= USAGE_RULES;
  };
  if (await done()) return false;
  let ran = false;
  await runExclusive(db, "asset-usages-recount", async () => {
    if (await done()) return;
    for (const ws of await db.select({ id: workspaces.id }).from(workspaces)) await recountAssetUsages(db, services, ws.id);
    await db.execute(sql`
      INSERT INTO instance_settings (key, value, updated_at) VALUES (${USAGE_RULES_KEY}, jsonb_build_object('version', ${USAGE_RULES}::int), now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
    ran = true;
  });
  return ran;
}
