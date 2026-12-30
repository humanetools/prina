/** DAM REST adapter (T4.1~T4.4) — command calls + local-adapter-only upload/serving routes */
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { PermissionAction, SystemSubject } from "@prina/shared";
import { assets } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";
import type { Services } from "../../commands/context.js";
import { buildCommandCtx } from "../request-context.js";
import { canActor } from "../../modules/rbac/service.js";
import { isPrivateWorkspaceId } from "../../modules/workspace/privacy.js";
import { verifyLocalUpload } from "../../storage/index.js";
import { attachmentDisposition } from "../../lib/content-disposition.js";
import {
  assetAnalyze,
  assetConfirmUpload,
  assetDelete,
  assetFolders,
  assetGet,
  assetList,
  assetReplaceFile,
  assetRequestUpload,
  assetUpdate,
} from "../../modules/asset/commands.js";
import { assetFolderCreate, assetFolderDelete, assetFolderRename, assetFolderTree } from "../../modules/asset/folder-commands.js";
import { assetSetTaxonomies } from "../../modules/asset/taxonomy-commands.js";

/**
 * Content type for a file served inline from the app's own origin. The stored mime comes from the
 * uploader, so only kinds a browser renders passively are passed through; anything else downloads.
 */
const INLINE_MIME_RE = /^(image|audio|video)\/[a-z0-9.+-]+$|^application\/pdf$|^text\/plain$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inlineContentType = (mime: string | undefined) => (mime && INLINE_MIME_RE.test(mime) ? mime : "application/octet-stream");

export function registerAssetRoutes(
  app: FastifyInstance,
  db: Db,
  services: Services,
): void {
  const ctx = (req: Parameters<typeof buildCommandCtx>[0]) =>
    buildCommandCtx(req, db, services);

  app.post("/api/assets/uploads", async (req, reply) =>
    reply.status(201).send(await assetRequestUpload.run(req.body, await ctx(req))),
  );
  app.post("/api/assets/:id/confirm", async (req) => {
    const { id } = req.params as { id: string };
    return assetConfirmUpload.run({ id }, await ctx(req));
  });
  // The new file takes the place of the old one under the same id (88-IMPL)
  app.post("/api/assets/:id/replace", async (req) => {
    const { id } = req.params as { id: string };
    return assetReplaceFile.run({ ...(req.body as object), id }, await ctx(req));
  });
  // Contrast analysis backfill (§0.11 4b) — for assets uploaded before the feature
  app.post("/api/assets/:id/analyze", async (req) => {
    const { id } = req.params as { id: string };
    return assetAnalyze.run({ id }, await ctx(req));
  });
  app.get("/api/assets", async (req) => assetList.run(req.query, await ctx(req)));
  app.get("/api/assets/folders", async (req) => assetFolders.run({}, await ctx(req)));
  // Folder tree (24-IMPL) — `folders` above stays a plain string list for existing consumers
  app.get("/api/assets/folder-tree", async (req) => assetFolderTree.run({}, await ctx(req)));
  app.post("/api/assets/folders", async (req, reply) =>
    reply.status(201).send(await assetFolderCreate.run(req.body, await ctx(req))),
  );
  app.patch("/api/assets/folders", async (req) => assetFolderRename.run(req.body, await ctx(req)));
  app.delete("/api/assets/folders", async (req) => assetFolderDelete.run(req.query, await ctx(req)));
  app.get("/api/assets/:id", async (req) => {
    const { id } = req.params as { id: string };
    return assetGet.run({ id }, await ctx(req));
  });
  // Editable asset metadata — alt text (a11y)
  app.patch("/api/assets/:id", async (req) => {
    const { id } = req.params as { id: string };
    return assetUpdate.run({ ...(req.body as object), id }, await ctx(req));
  });
  // Taxonomy attachments — the full set replaces what was there (23-IMPL)
  app.put("/api/assets/:id/taxonomies", async (req) => {
    const { id } = req.params as { id: string };
    return assetSetTaxonomies.run({ ...(req.body as object), id }, await ctx(req));
  });
  app.delete("/api/assets/:id", async (req) => {
    const { id } = req.params as { id: string };
    return assetDelete.run({ id }, await ctx(req));
  });

  // ── Local adapter only (dev/demo environments without S3) ─────────────────────────
  if (services.storage.adapter.kind === "local") {
    // presigned PUT target — store after verifying the HMAC signature
    app.put("/api/assets/local-upload", async (req, reply) => {
      const q = req.query as { key?: string; expires?: string; sig?: string };
      if (
        !q.key || !q.expires || !q.sig ||
        !verifyLocalUpload(q.key, Number(q.expires), q.sig)
      ) {
        return reply.status(403).send({
          error: { code: "FORBIDDEN", message: "Upload signature is not valid", details: null },
        });
      }
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.status(422).send({
          error: { code: "VALIDATION_ERROR", message: "File body is empty", details: null },
        });
      }
      await services.storage.adapter.put(q.key, body);
      return { ok: true, size: body.length };
    });

    // Serve originals (renditions only with an S3+imgproxy setup). `?download=1` = save under the
    // asset's filename instead of rendering (the local counterpart of the S3 response-content-disposition)
    app.get("/api/assets/raw/:key", async (req, reply) => {
      const { key } = req.params as { key: string };
      const download = (req.query as { download?: string }).download === "1";
      const storageKey = decodeURIComponent(key);
      // A protected asset's original (46-IMPL) is served here only to viewers the edition allows
      const [guarded] = await db.select().from(assets).where(eq(assets.storageKey, storageKey)).limit(1);
      // An address like this carries no right of its own. Where nothing is public, the file is for who may read
      // that workspace's media library (its id leads the key, so a file that is no asset any more is covered too).
      const home = guarded?.workspaceId ?? storageKey.split("/")[0]!;
      if (UUID_RE.test(home) && (await isPrivateWorkspaceId(db, home))) {
        const viewer = { ...(await buildCommandCtx(req, db, services)), workspaceId: home };
        if (!(await canActor(viewer, { action: PermissionAction.Read, subject: SystemSubject.Media }))) {
          return reply.status(403).send({ error: { code: "FORBIDDEN", message: "Not allowed: read system:media", details: null } });
        }
      }
      if (guarded?.protection && services.assetProtection) {
        const view = await services.assetProtection.adminView(await buildCommandCtx(req, db, services), guarded);
        if (view && !view.originalAllowed) {
          return reply.status(403).send({
            error: { code: "ORIGINAL_ACCESS_REQUIRED", message: "This asset is protected — original access is required", details: null },
          });
        }
      }
      const buf = await services.storage.adapter.read(storageKey);
      if (!buf) {
        return reply.status(404).send({
          error: { code: "NOT_FOUND", message: "File not found", details: null },
        });
      }
      // Without a content type the browser sniffs — that works for PNG/JPEG but never for SVG, which then
      // shows as a broken image. SVG can carry script, hence the sandbox for direct navigation.
      const [asset] = await db
        .select({ mime: assets.mime, filename: assets.filename })
        .from(assets)
        .where(eq(assets.storageKey, storageKey))
        .limit(1);
      if (download) reply.header("content-disposition", attachmentDisposition(asset?.filename ?? storageKey));
      return reply
        .header("content-type", inlineContentType(asset?.mime))
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
        .header("cache-control", "private, max-age=3600")
        .send(buf);
    });
  }
}
