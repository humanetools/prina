/** Template management REST adapter (T5.3/T5.4/T5.5) — command calls only */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { PermissionAction, contentSubject } from "@prina/shared";
import type { Db } from "../../db/client.js";
import type { Services } from "../../commands/context.js";
import { buildCommandCtx } from "../request-context.js";
import { defineCommand } from "../../commands/define.js";
import {
  templateEventsGet,
  templateEventsSet,
  templateGet,
  templateRenderPreview,
  templateSave,
  templateSetCurrent,
} from "../../modules/template/commands.js";
import {
  partialDelete,
  partialGet,
  partialList,
  partialRender,
  partialSave,
  partialSetCurrent,
} from "../../modules/template/partial-commands.js";
import { issueDraftToken } from "../../modules/delivery/token.js";
import { workspaces } from "../../db/schema/index.js";
import { eq } from "drizzle-orm";
import { scriptCheck, scriptContract, scriptReport } from "../../modules/template/script-gate.js";

/** Draft token issuance (T5.5) — for holders of content read permission */
export const draftTokenIssue = defineCommand({
  name: "delivery.issue_draft_token",
  resource: "delivery_token",
  input: z.object({
    expiresInHours: z.number().min(1).max(24 * 30).default(24),
  }),
  permission: () => ({ action: PermissionAction.Read, subject: contentSubject("*") }),
  async execute(input, ctx) {
    const [ws] = await ctx.db
      .select({ slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.id, ctx.workspaceId))
      .limit(1);
    return issueDraftToken(ctx.db, ws!.slug, input.expiresInHours);
  },
  auditPayload: (i) => ({ expiresInHours: i.expiresInHours }),
});

export function registerTemplateRoutes(
  app: FastifyInstance,
  db: Db,
  services: Services,
): void {
  const ctx = (req: Parameters<typeof buildCommandCtx>[0]) =>
    buildCommandCtx(req, db, services);

  // Partials (39-IMPL) — `partials` is a reserved type uid, so these never shadow a real type
  app.get("/api/templates/partials", async (req) => partialList.run({}, await ctx(req)));
  app.get("/api/templates/partials/:name", async (req) => {
    const { name } = req.params as { name: string };
    return partialGet.run({ name }, await ctx(req));
  });
  app.put("/api/templates/partials/:name", async (req) => {
    const { name } = req.params as { name: string };
    return partialSave.run({ ...(req.body as object), name }, await ctx(req));
  });
  app.delete("/api/templates/partials/:name", async (req) => {
    const { name } = req.params as { name: string };
    return partialDelete.run({ name }, await ctx(req));
  });
  app.post("/api/templates/partials/:name/versions/:version/activate", async (req) => {
    const params = req.params as { name: string; version: string };
    return partialSetCurrent.run({ name: params.name, version: Number(params.version) }, await ctx(req));
  });
  app.post("/api/templates/partials/:name/render", async (req) => {
    const { name } = req.params as { name: string };
    return partialRender.run({ ...(req.body as object), name }, await ctx(req));
  });

  // The script check (84-IMPL) — what a script uses, held against the workspace's script policy
  app.get("/api/templates/script-contract", async (req) => scriptContract.run({}, await ctx(req)));
  app.get("/api/templates/script-report", async (req) => scriptReport.run({}, await ctx(req)));
  app.post("/api/templates/script-check", async (req) => scriptCheck.run(req.body, await ctx(req)));
  app.get("/api/templates/partials/:name/script-check", async (req) => {
    const { name } = req.params as { name: string };
    return scriptCheck.run({ partial: name }, await ctx(req));
  });
  app.get("/api/templates/:typeUid/script-check", async (req) => {
    const { typeUid } = req.params as { typeUid: string };
    return scriptCheck.run({ typeUid }, await ctx(req));
  });
  // Analytics events (GA4 dataLayer) on their own (83-IMPL) — the markup is not touched
  app.get("/api/templates/:typeUid/events", async (req) => {
    const { typeUid } = req.params as { typeUid: string };
    return templateEventsGet.run({ typeUid }, await ctx(req));
  });
  app.put("/api/templates/:typeUid/events", async (req) => {
    const { typeUid } = req.params as { typeUid: string };
    return templateEventsSet.run({ ...(req.body as object), typeUid }, await ctx(req));
  });
  app.get("/api/templates/:typeUid", async (req) => {
    const { typeUid } = req.params as { typeUid: string };
    return templateGet.run({ typeUid }, await ctx(req));
  });
  app.put("/api/templates/:typeUid", async (req) => {
    const { typeUid } = req.params as { typeUid: string };
    return templateSave.run({ ...(req.body as object), typeUid }, await ctx(req));
  });
  app.post("/api/templates/:typeUid/versions/:version/activate", async (req) => {
    const params = req.params as { typeUid: string; version: string };
    return templateSetCurrent.run(
      { typeUid: params.typeUid, version: Number(params.version) },
      await ctx(req),
    );
  });
  app.post("/api/templates/:typeUid/preview", async (req) => {
    const { typeUid } = req.params as { typeUid: string };
    return templateRenderPreview.run({ ...(req.body as object), typeUid }, await ctx(req));
  });
  app.post("/api/delivery/draft-token", async (req) =>
    draftTokenIssue.run(req.body ?? {}, await ctx(req)),
  );
}
