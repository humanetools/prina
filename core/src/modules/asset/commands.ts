/** Asset commands (T4.1~T4.3) — shared by Media Library UI and MCP */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { and, asc, count, desc, eq, ilike, sql } from "drizzle-orm";
import { AssetStatus, PermissionAction, SystemSubject } from "@prina/shared";
import { assets, assetUsages, contentTypes, entries } from "../../db/schema/index.js";
import { defineCommand } from "../../commands/define.js";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import type { AssetAdminView, CommandCtx } from "../../commands/context.js";
import { DEFAULT_RENDITIONS } from "../../storage/index.js";
import { extractImageMeta, METADATA_READ_BYTES } from "./metadata.js";
import { ANALYSIS_READ_BYTES, tryAnalyzeImage } from "./analysis.js";
import { isJpegXl, JPEG_XL_MIMES } from "../../lib/image-sniff.js";

const JPEG_XL_REFUSED = "JPEG XL images are not accepted — upload PNG, JPEG, WebP, AVIF or GIF instead";
import { isExact, parseTaxonomyParams } from "../taxonomy/filter.js";
import { assetTaxonomyConditions, loadAssetTaxonomies } from "./taxonomy-commands.js";
import { FOLDER_PATH_RE } from "../../lib/folder-path.js";
import { collectFolderPaths, rememberFolders } from "./folder-commands.js";

const mediaPermission = (action: string) => () => ({
  action,
  subject: SystemSubject.Media,
});

const folderSchema = z
  .string()
  .regex(FOLDER_PATH_RE, "Folder path format: /a/b")
  .default("/");

async function getAssetScoped(ctx: CommandCtx, id: string) {
  const [row] = await ctx.db
    .select()
    .from(assets)
    .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.id, id)))
    .limit(1);
  if (!row) throw new NotFoundError(`Asset ${id} not found`);
  return row;
}

/** Rendition URL set — null when imgproxy is not configured (original only) */
function renditionUrls(ctx: CommandCtx, storageKey: string, mime: string) {
  const signer = ctx.services.storage.imgproxy;
  if (!signer || !mime.startsWith("image/")) return null;
  return Object.fromEntries(
    DEFAULT_RENDITIONS.map((p) => [p.name, signer.renditionUrl(storageKey, p)]),
  );
}

/**
 * URL set of one asset for the acting user. A protected asset (46-IMPL) asks the edition hook —
 * viewers without original access get watermarked derivative URLs instead of presigned originals.
 */
async function assetUrls(ctx: CommandCtx, asset: typeof assets.$inferSelect): Promise<AssetAdminView> {
  const view = asset.protection ? await ctx.services.assetProtection?.adminView(ctx, asset) : null;
  if (view) return view;
  const adapter = ctx.services.storage.adapter;
  return {
    renditions: renditionUrls(ctx, asset.storageKey, asset.mime),
    downloadUrl: await adapter.downloadUrl(asset.storageKey),
    // Same original, but saved as a file under its own name (Content-Disposition: attachment)
    attachmentUrl: await adapter.downloadUrl(asset.storageKey, asset.filename),
    originalAllowed: true,
  };
}

/** ① Upload request — issue presigned URL (T4.1) */
export const assetRequestUpload = defineCommand({
  name: "asset.request_upload",
  resource: "asset",
  input: z.object({
    filename: z.string().min(1).max(255),
    mime: z.string().min(1).max(150),
    size: z.number().int().positive().max(2 * 1024 * 1024 * 1024),
    folder: folderSchema,
  }),
  permission: mediaPermission(PermissionAction.Create),
  async execute(input, ctx) {
    if (JPEG_XL_MIMES.has(input.mime.toLowerCase())) throw new ValidationError(JPEG_XL_REFUSED);
    const safeName = input.filename.replace(/[^a-zA-Z0-9._\-가-힣]/g, "_");
    const storageKey = `${ctx.workspaceId}/${randomUUID()}/${safeName}`;
    const [asset] = await ctx.db
      .insert(assets)
      .values({
        workspaceId: ctx.workspaceId,
        folder: input.folder,
        filename: input.filename,
        mime: input.mime,
        size: input.size,
        storageKey,
        status: AssetStatus.Uploading,
        createdBy: ctx.actor.type === "human" ? (ctx.actor.id ?? null) : null,
      })
      .returning();
    await rememberFolders(ctx, [input.folder]);
    const upload = await ctx.services.storage.adapter.presignUpload(
      storageKey,
      input.mime,
    );
    return { asset: asset!, upload };
  },
  resourceId: (_i, o) => o.asset.id,
  auditPayload: (i) => ({ filename: i.filename, mime: i.mime, size: i.size }),
});

/** What an uploaded file says about itself: dimensions, EXIF whitelist, contrast analysis. Refuses JPEG XL. */
async function inspectUpload(
  ctx: CommandCtx,
  asset: Pick<typeof assets.$inferSelect, "storageKey" | "mime">,
  size: number,
): Promise<{ width: number | null; height: number | null; metadata: Record<string, unknown> }> {
  const none = { width: null, height: null, metadata: {} };
  if (!asset.mime.startsWith("image/")) return none;
  const adapter = ctx.services.storage.adapter;
  // Full read (≤32MB) so the contrast analysis can decode pixels; larger files fall back
  // to the header-only metadata read (dimensions/EXIF live at the file start)
  const fullRead = size <= ANALYSIS_READ_BYTES;
  const buf = await adapter.read(asset.storageKey, fullRead ? ANALYSIS_READ_BYTES : METADATA_READ_BYTES);
  if (!buf) return none;
  if (isJpegXl(buf)) {
    // Declared as some other image type but is JPEG XL by content — the object must not stay
    // in the bucket where a rendition URL could send it through imgproxy (see image-sniff.ts).
    // The row is left in Uploading like any abandoned upload: the command transaction rolls
    // back on throw, while the storage delete is not transactional and sticks.
    await adapter.delete(asset.storageKey);
    throw new ValidationError(JPEG_XL_REFUSED);
  }
  const meta = await extractImageMeta(buf);
  // Composed, never overwritten — analysis (§0.11 4b) rides beside the EXIF whitelist
  const analysis = fullRead ? await tryAnalyzeImage(buf) : null;
  return { width: meta.width, height: meta.height, metadata: analysis ? { ...meta.exif, analysis } : meta.exif };
}

/** ② Upload confirm — verify existence + extract dimensions/EXIF (T4.1) */
export const assetConfirmUpload = defineCommand({
  name: "asset.confirm_upload",
  resource: "asset",
  input: z.object({ id: z.string().uuid() }),
  permission: mediaPermission(PermissionAction.Create),
  async execute(input, ctx) {
    const asset = await getAssetScoped(ctx, input.id);
    const adapter = ctx.services.storage.adapter;
    const head = await adapter.head(asset.storageKey);
    if (!head) {
      throw new ValidationError("The uploaded file is not in storage — finish the upload first");
    }

    const { width, height, metadata } = await inspectUpload(ctx, asset, head.size);

    const [updated] = await ctx.db
      .update(assets)
      .set({
        size: head.size,
        width,
        height,
        metadata,
        status: AssetStatus.Ready,
        updatedAt: new Date(),
      })
      .where(eq(assets.id, asset.id))
      .returning();
    return updated!;
  },
  resourceId: (i) => i.id,
  auditPayload: (_i, o) => ({ filename: o.filename, size: o.size }),
});

/**
 * A file may take another's place when pages that show the one can show the other: an image for an image, a
 * video for a video. Documents have no such family — a PDF takes a PDF's place, nothing else.
 */
export function sameKind(a: string, b: string): boolean {
  const [ka, kb] = [a, b].map((m) => m.toLowerCase().split(";")[0]!.trim());
  const family = (m: string) => m.split("/")[0]!;
  return ka === kb || (["image", "video", "audio"].includes(family(ka!)) && family(ka!) === family(kb!));
}

/**
 * Replace the file behind an asset (88-IMPL). The new file is uploaded like any other (① request, PUT) and
 * handed over here instead of being confirmed: the asset takes it over and the upload's own row goes away.
 *
 * What stays: the id — so every entry and `/delivery/assets/<id>` — the folder, taxonomies, alt text, rights
 * and protection. What changes: the file, its name, size, dimensions and analysis.
 *
 * The file it replaces is kept until the next replacement (or the asset's deletion): a browser or CDN may
 * hold the redirect to it for up to an hour, and deleting it at once would show those visitors a broken image.
 */
export const assetReplaceFile = defineCommand({
  name: "asset.replace_file",
  resource: "asset",
  input: z.object({
    id: z.string().uuid(),
    /** The asset id `POST /api/assets/uploads` answered with, after its file was sent — not confirmed */
    uploadId: z.string().uuid(),
  }),
  permission: mediaPermission(PermissionAction.Update),
  async execute(input, ctx) {
    const asset = await getAssetScoped(ctx, input.id);
    const upload = await getAssetScoped(ctx, input.uploadId);
    if (asset.status !== AssetStatus.Ready) throw new ValidationError("This asset has no file yet — finish its upload");
    if (upload.id === asset.id || upload.status !== AssetStatus.Uploading) {
      throw new ValidationError("`uploadId` must be a new upload that has not been confirmed");
    }
    if (!sameKind(asset.mime, upload.mime)) {
      throw new ValidationError(
        `A ${asset.mime} file is replaced by a file of the same kind, not ${upload.mime} — entries that use it expect that kind. Upload it as a new asset instead.`,
      );
    }
    const adapter = ctx.services.storage.adapter;
    const head = await adapter.head(upload.storageKey);
    if (!head) throw new ValidationError("The uploaded file is not in storage — finish the upload first");
    const { width, height, metadata } = await inspectUpload(ctx, upload, head.size);

    const older = (asset.metadata as { previousFile?: { storageKey?: string } }).previousFile?.storageKey;
    // a protected original is never redirected to, so nobody holds its address — it does not linger
    const keep = !asset.protection;
    // the upload's row goes first: two rows never hold the same storage key
    await ctx.db.delete(assets).where(eq(assets.id, upload.id));
    const [updated] = await ctx.db
      .update(assets)
      .set({
        filename: upload.filename,
        mime: upload.mime,
        storageKey: upload.storageKey,
        size: head.size,
        width,
        height,
        metadata: keep ? { ...metadata, previousFile: { storageKey: asset.storageKey, filename: asset.filename, replacedAt: new Date().toISOString() } } : metadata,
        fingerprint: null, // of the old picture — made again when it is needed
        updatedAt: new Date(),
      })
      .where(eq(assets.id, asset.id))
      .returning();
    await ctx.services.assetEvents?.fileReplaced(ctx, updated!);
    // a leftover file is not a reason to refuse the new one
    for (const key of [older, keep ? undefined : asset.storageKey]) if (key) await adapter.delete(key).catch(() => {});
    return { ...updated!, replaced: { filename: asset.filename, size: asset.size } };
  },
  resourceId: (i) => i.id,
  auditPayload: (_i, o) => ({ filename: o.filename, size: o.size, replaced: o.replaced }),
});

/** List — folder/search/taxonomy filters + usage counts (T4.4, 23-IMPL) */
export const assetList = defineCommand({
  name: "asset.list",
  resource: "asset",
  skipAudit: true,
  input: z.object({
    folder: z.string().optional(),
    search: z.string().max(200).optional(),
    taxonomy: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("`<taxonomyUid>:<node.path>` — assets under that node, descendants included. Repeatable, ANDed (also with `folder`)."),
    taxonomyExact: z
      .union([z.boolean(), z.enum(["0", "1", "false", "true"])])
      .optional()
      .describe("`1` = only the node itself, not its descendants"),
    sort: z
      .string()
      .regex(/^(createdAt|filename|size|mime):(asc|desc)$/)
      .default("createdAt:desc")
      .describe("`<key>:<asc|desc>` — key is `createdAt` (default, newest first), `filename` (case-insensitive), `size` or `mime`"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(40),
  }),
  permission: mediaPermission(PermissionAction.Read),
  async execute(input, ctx) {
    const conds = [
      eq(assets.workspaceId, ctx.workspaceId),
      eq(assets.status, AssetStatus.Ready),
    ];
    // the id breaks ties, so a page boundary never repeats or skips a row
    const [sortKey, sortDir] = input.sort.split(":") as ["createdAt" | "filename" | "size" | "mime", "asc" | "desc"];
    const dir = sortDir === "asc" ? asc : desc;
    const sortColumn = { createdAt: assets.createdAt, filename: sql`lower(${assets.filename})`, size: assets.size, mime: assets.mime }[sortKey];
    if (input.folder) conds.push(eq(assets.folder, input.folder));
    if (input.search) conds.push(ilike(assets.filename, `%${input.search}%`));
    conds.push(...(await assetTaxonomyConditions(ctx, parseTaxonomyParams(input.taxonomy), isExact(input.taxonomyExact))));
    const where = and(...conds);

    const totalRows = await ctx.db.select({ value: count() }).from(assets).where(where);
    // drizzle strips qualifiers off outer-table columns inside subqueries, so fully qualify via raw SQL
    const rows = await ctx.db
      .select({
        asset: assets,
        usageCount: sql<number>`(select count(*)::int from asset_usages au where au.asset_id = assets.id)`,
      })
      .from(assets)
      .where(where)
      .orderBy(dir(sortColumn), dir(assets.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize);

    const items = await Promise.all(
      rows.map(async ({ asset, usageCount }) => {
        const urls = await assetUrls(ctx, asset);
        return {
          ...asset,
          usageCount: Number(usageCount),
          renditions: urls.renditions,
          downloadUrl: urls.downloadUrl,
          originalAllowed: urls.originalAllowed,
          safeZone: urls.safeZone,
        };
      }),
    );
    return {
      items,
      pagination: {
        page: input.page,
        pageSize: input.pageSize,
        total: totalRows[0]?.value ?? 0,
      },
    };
  },
});

/**
 * Folder list — plain path strings, kept for existing consumers. Same set as `asset.folder_tree`
 * (registered ∪ holding assets ∪ ancestors), plus `/` while assets are filed there.
 */
export const assetFolders = defineCommand({
  name: "asset.folders",
  resource: "asset",
  skipAudit: true,
  input: z.object({}).default({}),
  permission: mediaPermission(PermissionAction.Read),
  async execute(_input, ctx) {
    const paths = await collectFolderPaths(ctx);
    const [root] = await ctx.db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.folder, "/")))
      .limit(1);
    if (root) paths.add("/");
    return [...paths].sort();
  },
});

/** Detail — renditions + usage list (T4.3/T4.4) */
export const assetGet = defineCommand({
  name: "asset.get",
  resource: "asset",
  skipAudit: true,
  input: z.object({ id: z.string().uuid() }),
  permission: mediaPermission(PermissionAction.Read),
  async execute(input, ctx) {
    const asset = await getAssetScoped(ctx, input.id);
    const usages = await ctx.db
      .select({
        entryId: assetUsages.entryId,
        field: assetUsages.field,
        typeUid: contentTypes.uid,
        typeName: contentTypes.name,
        entryValues: entries.values,
        locale: entries.locale,
      })
      .from(assetUsages)
      .innerJoin(entries, eq(assetUsages.entryId, entries.id))
      .innerJoin(contentTypes, eq(entries.contentTypeId, contentTypes.id))
      .where(eq(assetUsages.assetId, asset.id));

    return {
      ...asset,
      usages,
      taxonomies: (await loadAssetTaxonomies(ctx, [asset.id])).get(asset.id) ?? [],
      deletable: usages.length === 0,
      ...(await assetUrls(ctx, asset)),
    };
  },
});

/**
 * Contrast analysis backfill (§0.11 4b) — same code path as confirm, for assets uploaded
 * before the feature (or after a failed/oversized confirm-time analysis). Idempotent:
 * re-running just recomputes and re-merges metadata.analysis.
 */
export const assetAnalyze = defineCommand({
  name: "asset.analyze",
  resource: "asset",
  input: z.object({ id: z.string().uuid() }),
  permission: mediaPermission(PermissionAction.Update),
  async execute(input, ctx) {
    const asset = await getAssetScoped(ctx, input.id);
    if (!asset.mime.startsWith("image/")) {
      throw new ValidationError("Only images can be analyzed");
    }
    const buf = await ctx.services.storage.adapter.read(asset.storageKey, ANALYSIS_READ_BYTES);
    if (!buf) throw new ValidationError("Asset file is not in storage");
    const analysis = await tryAnalyzeImage(buf);
    if (!analysis) {
      throw new ValidationError(
        "Analysis unavailable — image could not be decoded (or sharp is missing on this platform)",
      );
    }
    const [updated] = await ctx.db
      .update(assets)
      .set({ metadata: { ...asset.metadata, analysis }, updatedAt: new Date() })
      .where(eq(assets.id, asset.id))
      .returning();
    return updated!;
  },
  resourceId: (i) => i.id,
  auditPayload: (_i, o) => ({ filename: o.filename }),
});

/**
 * Update editable asset metadata — alt text (a11y, WCAG 1.1.1) and the folder the asset is filed in.
 * Alt lives on the asset, so one edit applies to every usage including richtext embeds.
 * Send only what changes.
 */
export const assetUpdate = defineCommand({
  name: "asset.update",
  resource: "asset",
  input: z.object({
    id: z.string().uuid(),
    /** null = not described yet; "" = intentionally decorative (alt="") */
    alt: z.string().max(1000).nullable().optional(),
    /** Move the asset — the folder is created when it does not exist yet */
    folder: z.string().max(400).regex(FOLDER_PATH_RE, "Folder path format: /a/b").optional(),
  }),
  permission: mediaPermission(PermissionAction.Update),
  async execute(input, ctx) {
    if (input.alt === undefined && input.folder === undefined) {
      throw new ValidationError("Nothing to update — send `alt` and/or `folder`");
    }
    const asset = await getAssetScoped(ctx, input.id);
    const moving = input.folder !== undefined && input.folder !== asset.folder;
    // the folder being left is registered too, so it stays in the tree when this was its last asset
    if (moving) await rememberFolders(ctx, [asset.folder, input.folder!]);
    const [updated] = await ctx.db
      .update(assets)
      .set({
        ...(input.alt !== undefined ? { alt: input.alt } : {}),
        ...(moving ? { folder: input.folder } : {}),
        updatedAt: new Date(),
      })
      .where(eq(assets.id, asset.id))
      .returning();
    return updated!;
  },
  resourceId: (i) => i.id,
  auditPayload: (i) => ({
    ...(i.alt !== undefined ? { described: i.alt !== null && i.alt.length > 0 } : {}),
    ...(i.folder !== undefined ? { folder: i.folder } : {}),
  }),
});

/** Delete — refused while in use (T4.3 DoD) */
export const assetDelete = defineCommand({
  name: "asset.delete",
  resource: "asset",
  input: z.object({ id: z.string().uuid() }),
  permission: mediaPermission(PermissionAction.Delete),
  async execute(input, ctx) {
    const asset = await getAssetScoped(ctx, input.id);
    const usageRows = await ctx.db
      .select({ value: count() })
      .from(assetUsages)
      .where(eq(assetUsages.assetId, asset.id));
    const usageCount = usageRows[0]?.value ?? 0;
    if (usageCount > 0) {
      throw new ConflictError(
        `Assets in use cannot be deleted (used in ${usageCount} place(s)) — remove the references first`,
      );
    }
    await rememberFolders(ctx, [asset.folder]);
    await ctx.services.assetEvents?.deleted(ctx, asset);
    await ctx.db.delete(assets).where(eq(assets.id, asset.id));
    await ctx.services.storage.adapter.delete(asset.storageKey);
    const previous = (asset.metadata as { previousFile?: { storageKey?: string } }).previousFile?.storageKey;
    if (previous) await ctx.services.storage.adapter.delete(previous).catch(() => {});
    return { id: asset.id, filename: asset.filename };
  },
  resourceId: (i) => i.id,
  auditPayload: (_i, o) => ({ filename: o.filename }),
});
