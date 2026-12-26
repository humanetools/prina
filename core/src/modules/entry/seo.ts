/** Entry SEO record commands (§0.11) — non-field entry metadata, same shape as taxonomy attach */
import { z } from "zod";
import { eq } from "drizzle-orm";
import { EntryStatus, PermissionAction, contentSubject } from "@prina/shared";
import type { EntrySeo, WorkspaceSeoSettings } from "@prina/shared";
import { entries, workspaces } from "../../db/schema/index.js";
import { defineCommand } from "../../commands/define.js";
import { workspaceSeoSettings } from "../../delivery/seo.js";
import type { CommandCtx } from "../../commands/context.js";
import { getContentTypeByUid, type ContentTypeRow } from "../content-type/repo.js";
import { assertNotFormType } from "../content-type/kinds.js";
import { getEntryRaw } from "./save-helpers.js";
import { syncAssetUsages } from "./asset-usages.js";
import { saveRevision, workingCopy, workingSeo, workingValues } from "./revision.js";
import { afterDirectSave, afterRevisionSave } from "./source-changes.js";
import { recordVersion } from "./versions.js";
import type { EntryRow } from "./variants.js";

/** Workspace-global SEO settings for advisory/emission paths that only hold a CommandCtx */
export async function loadWorkspaceSeo(ctx: CommandCtx): Promise<WorkspaceSeoSettings | null> {
  const [ws] = await ctx.db
    .select({ settings: workspaces.settings })
    .from(workspaces)
    .where(eq(workspaces.id, ctx.workspaceId))
    .limit(1);
  return workspaceSeoSettings(ws?.settings);
}

const absoluteUrl = z
  .string()
  .url()
  .refine((v) => /^https?:\/\//.test(v), "must be an absolute http(s) URL");

export const entrySeoSchema = z
  .object({
    metaTitle: z.string().max(200).optional(),
    metaDescription: z.string().max(500).optional(),
    keywords: z.string().max(500).optional(),
    canonical: absoluteUrl.optional(),
    ogImage: z.string().uuid().optional(),
    ogTitle: z.string().max(200).optional(),
    ogDescription: z.string().max(500).optional(),
    noindex: z.boolean().optional(),
  })
  .strict();

/**
 * Writes an entry's SEO record and returns the working copy. A published entry's <head> is public: the record
 * goes into its saved changes and reaches the site when they are published (78-IMPL). `raw` is the stored row.
 */
export async function writeEntrySeo(ctx: CommandCtx, contentType: ContentTypeRow, raw: EntryRow, seo: EntrySeo | null): Promise<EntryRow> {
  if (raw.status === EntryStatus.Published) {
    const saved = await saveRevision(ctx, raw, { values: workingValues(raw), seo });
    await syncAssetUsages(ctx, contentType.definition, saved);
    await afterRevisionSave(ctx, contentType, { values: workingValues(raw), seo: workingSeo(raw) }, saved);
    return workingCopy(saved);
  }
  const [updated] = await ctx.db.update(entries).set({ seo, updatedAt: new Date() }).where(eq(entries.id, raw.id)).returning();
  await syncAssetUsages(ctx, contentType.definition, updated!); // the share image is a use of an asset too
  await afterDirectSave(ctx, contentType, raw, updated!);
  return workingCopy(updated!);
}

/** Full-replace semantics (like taxonomy attach): the panel always sends the complete record */
export const entrySetSeo = defineCommand({
  name: "entry.set_seo",
  resource: "entry",
  input: z.object({
    typeUid: z.string().min(1),
    id: z.string().uuid(),
    seo: entrySeoSchema.nullable(),
  }),
  permission: (i) => ({
    action: PermissionAction.Update,
    subject: contentSubject(i.typeUid),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    assertNotFormType(contentType, "is not rendered: its entries have no SEO settings");
    const raw = await getEntryRaw(ctx, contentType, input.id);
    const seo: EntrySeo | null =
      input.seo && Object.keys(input.seo).length > 0 ? input.seo : null;
    const entry = await writeEntrySeo(ctx, contentType, raw, seo);
    return { entry, version: await recordVersion(ctx, entry) };
  },
  resourceId: (i) => i.id,
  auditPayload: (i) => ({
    typeUid: i.typeUid,
    keys: i.seo ? Object.keys(i.seo) : [],
  }),
});
