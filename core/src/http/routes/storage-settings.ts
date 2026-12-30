/**
 * Settings › System › File storage (104-IMPL) — the storage address browsers are given.
 *
 *   GET  /api/storage-settings            { configurable, serverEndpoint, bucket, publicEndpoint }
 *   PUT  /api/storage-settings            { publicEndpoint } ("" or null = back to the server's own address)
 *   POST /api/storage-settings/check      { publicEndpoint } → a one-time upload made for that address
 *   POST /api/storage-settings/check/:id  → { arrived }: did the server find it in its own storage
 *
 * The check is made by the browser, because that is who has to reach the address: the server often cannot
 * (it may not be allowed out at all). A file that went through proves the address opens, the bucket accepts
 * this site (CORS), the signature holds and it is the same bucket.
 *
 * Instance administrators only, by session: this is a setting of the whole install, not of a workspace.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ActorType } from "@prina/shared";
import type { AppEnv } from "../../app.js";
import type { Services } from "../../commands/context.js";
import type { Db } from "../../db/client.js";
import { auditLog } from "../../db/schema/index.js";
import { ConflictError, ForbiddenError } from "../../lib/errors.js";
import { getLicenseState } from "../../modules/license/service.js";
import { normalizePublicEndpoint } from "../../storage/public-endpoint.js";

const input = z.object({ publicEndpoint: z.string().max(300).nullable() });
const CHECK_MIME = "text/plain";
const checkKey = (id: string) => `prina-check/${id}.txt`;

export function registerStorageSettingsRoutes(app: FastifyInstance, db: Db, services: Services, env: AppEnv): void {
  const admin = (req: FastifyRequest) => {
    if (!req.prinaUser?.isInstanceAdmin) throw new ForbiddenError("Only an instance administrator can manage file storage");
    return req.prinaUser;
  };
  /** An install a control plane runs has its storage run there too, and the control plane fetches from the addresses it signs */
  const hosted = async () => Boolean(env.ONE_TIME_LOGIN_PUBLIC_KEY) || Array.isArray((await getLicenseState(db))?.domains);
  const storage = async () => {
    const s3 = services.storage.s3;
    if (!s3) throw new ConflictError("Files are kept on this server's own disk, so there is no storage address to set");
    if (await hosted()) throw new ConflictError("The storage of this project is managed by Prina Cloud");
    return s3;
  };
  const wanted = (req: FastifyRequest, bucket: string) =>
    normalizePublicEndpoint(input.parse(req.body ?? {}).publicEndpoint ?? "", {
      bucket,
      // Origin is what the browser says the page was opened on — an admin opened over http may send to http
      allowHttp: req.headers.origin?.startsWith("http:") ?? false,
    });

  app.get("/api/storage-settings", async (req) => {
    admin(req);
    const s3 = services.storage.s3;
    if (!s3 || (await hosted())) return { configurable: false, serverEndpoint: null, bucket: null, publicEndpoint: null };
    return { configurable: true, serverEndpoint: s3.endpoint, bucket: s3.bucket, publicEndpoint: await s3.publicEndpoint.get() };
  });

  app.put("/api/storage-settings", async (req) => {
    const actor = admin(req);
    const s3 = await storage();
    const publicEndpoint = wanted(req, s3.bucket);
    const before = await s3.publicEndpoint.get();
    await s3.publicEndpoint.set(publicEndpoint);
    await db.insert(auditLog).values({
      workspaceId: null,
      actorType: ActorType.Human,
      actorId: actor.id,
      actorLabel: actor.name,
      action: "storage_settings.update",
      resourceType: "instance",
      resourceId: null,
      payload: { before, publicEndpoint },
    });
    return { configurable: true, serverEndpoint: s3.endpoint, bucket: s3.bucket, publicEndpoint };
  });

  app.post("/api/storage-settings/check", async (req) => {
    admin(req);
    const s3 = await storage();
    const publicEndpoint = wanted(req, s3.bucket);
    const id = randomUUID();
    return { id, publicEndpoint, upload: await services.storage.adapter.presignUpload(checkKey(id), CHECK_MIME, 120, publicEndpoint) };
  });

  app.post("/api/storage-settings/check/:id", async (req) => {
    admin(req);
    await storage();
    // the key is made here from a uuid — nothing but a check file can be looked at or deleted this way
    const key = checkKey(z.object({ id: z.string().uuid() }).parse(req.params).id);
    const arrived = (await services.storage.adapter.head(key)) !== null;
    if (arrived) await services.storage.adapter.delete(key);
    return { arrived };
  });
}
