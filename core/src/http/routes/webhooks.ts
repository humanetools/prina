/**
 * Webhooks REST adapter (70-IMPL-webhooks) — command calls only.
 * Open to access tokens under the opt-in `settings` scope (http/api-scopes.ts).
 */
import type { FastifyInstance } from "fastify";
import type { Services } from "../../commands/context.js";
import type { Db } from "../../db/client.js";
import {
  webhookCreate,
  webhookDelete,
  webhookDeliveriesList,
  webhookList,
  webhookRedeliver,
  webhookRollSecret,
  webhookTest,
  webhookUpdate,
} from "../../modules/webhook/commands.js";
import { buildCommandCtx } from "../request-context.js";

export function registerWebhookRoutes(app: FastifyInstance, db: Db, services: Services): void {
  const ctx = (req: Parameters<typeof buildCommandCtx>[0]) => buildCommandCtx(req, db, services);
  const idOf = (req: { params: unknown }) => (req.params as { id: string }).id;

  app.get("/api/webhooks", async (req) => webhookList.run({}, await ctx(req)));
  app.post("/api/webhooks", async (req, reply) => reply.status(201).send(await webhookCreate.run(req.body, await ctx(req))));
  app.patch("/api/webhooks/:id", async (req) => webhookUpdate.run({ ...(req.body as object), id: idOf(req) }, await ctx(req)));
  app.delete("/api/webhooks/:id", async (req) => webhookDelete.run({ id: idOf(req) }, await ctx(req)));
  app.post("/api/webhooks/:id/secret", async (req) => webhookRollSecret.run({ id: idOf(req) }, await ctx(req)));
  app.post("/api/webhooks/:id/test", async (req) => webhookTest.run({ id: idOf(req) }, await ctx(req)));
  app.get("/api/webhooks/:id/deliveries", async (req) =>
    webhookDeliveriesList.run({ ...(req.query as object), id: idOf(req) }, await ctx(req)),
  );
  app.post("/api/webhooks/:id/deliveries/:deliveryId/redeliver", async (req) => {
    const { id, deliveryId } = req.params as { id: string; deliveryId: string };
    return webhookRedeliver.run({ id, deliveryId }, await ctx(req));
  });
}
