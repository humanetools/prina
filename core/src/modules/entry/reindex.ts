/**
 * Rebuild the search text of existing entries.
 *
 * `entries.search_text` is written when an entry is saved. When what goes into it changes — text inside
 * blocks, a JSON field switched to `searchable` — existing entries keep the old text until they are saved
 * again. This rebuilds it for a workspace (or one type) without touching anything else: values, versions and
 * `updatedAt` stay as they are. A published entry whose text changed is queued for semantic re-embedding.
 */
import { z } from "zod";
import { and, asc, eq, gt } from "drizzle-orm";
import { EntryStatus, PermissionAction, SystemSubject } from "@prina/shared";
import { contentTypes, entries } from "../../db/schema/index.js";
import { defineCommand } from "../../commands/define.js";
import { loadComponentMap } from "../content-type/repo.js";
import { embeddingQueueStatus, enqueueEmbedding, requeueEmbeddings } from "../delivery/semantic.js";
import { buildSearchText } from "./validate.js";
import { loadParent } from "./save-helpers.js";
import { resolveEffectiveValues } from "./variants.js";
import { getContentTypeByUid } from "../content-type/repo.js";

const BATCH = 200;

export const searchReindex = defineCommand({
  name: "search.reindex",
  resource: "workspace",
  input: z.object({
    /** One type only; every type when left out */
    typeUid: z.string().min(1).max(64).optional(),
  }),
  permission: () => ({ action: PermissionAction.Update, subject: SystemSubject.Settings }),
  async execute(input, ctx) {
    const types = input.typeUid
      ? [await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid)]
      : await ctx.db.select().from(contentTypes).where(eq(contentTypes.workspaceId, ctx.workspaceId));
    const componentMap = await loadComponentMap(ctx.db, ctx.workspaceId);
    let scanned = 0;
    let changed = 0;
    let queued = 0;
    for (const type of types) {
      // keyset paging on id: rows rewritten in this loop never move under the cursor
      let after: string | null = null;
      for (;;) {
        const batch = await ctx.db
          .select()
          .from(entries)
          .where(and(eq(entries.workspaceId, ctx.workspaceId), eq(entries.contentTypeId, type.id), after ? gt(entries.id, after) : undefined))
          .orderBy(asc(entries.id))
          .limit(BATCH);
        for (const entry of batch) {
          scanned++;
          const parent = await loadParent(ctx, entry);
          const effective = resolveEffectiveValues(type.definition, entry, parent);
          const text = buildSearchText(ctx, type.definition, effective, componentMap);
          if (text === (entry.searchText ?? "")) continue;
          await ctx.db.update(entries).set({ searchText: text }).where(eq(entries.id, entry.id));
          changed++;
          if (entry.status === EntryStatus.Published) {
            await enqueueEmbedding(ctx.db, entry.id, ctx.workspaceId);
            queued++;
          }
        }
        if (batch.length < BATCH) break;
        after = batch[batch.length - 1]!.id;
      }
    }
    // apart from changed text: vectors that are missing, failed (e.g. a key without access at the time) or from another model
    const retried = await requeueEmbeddings(ctx.db, ctx.workspaceId, types.map((t) => t.id));
    return { types: types.length, scanned, changed, embeddingsQueued: queued, embeddingsRetried: retried };
  },
  resourceId: () => undefined,
  auditPayload: (i, o) => {
    const r = o as { scanned: number; changed: number };
    const r2 = o as { embeddingsRetried: number };
    return { typeUid: i.typeUid ?? null, scanned: r.scanned, changed: r.changed, embeddingsRetried: r2.embeddingsRetried };
  },
});

export const searchStatus = defineCommand({
  name: "search.status",
  resource: "workspace",
  input: z.object({}),
  permission: () => ({ action: PermissionAction.Read, subject: SystemSubject.Settings }),
  async execute(_input, ctx) {
    return { embeddings: await embeddingQueueStatus(ctx.db, ctx.workspaceId) };
  },
  resourceId: () => undefined,
  skipAudit: true,
});
