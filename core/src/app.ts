/** Fastify app assembly (T0.2) — API + Admin static serving in one process */
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { parseProxyTrust, type ProxyTrust } from "./http/proxy-trust.js";
import fastifyStatic from "@fastify/static";
import { EventEmitter } from "node:events";
import { ZodError } from "zod";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Env } from "./env.js";
import type { Db } from "./db/client.js";
import { ensureFreshConnections } from "./db/client.js";
import { CORE_VERSION } from "./version.js";
import { allowAllTransitionGuard, type Services } from "./commands/context.js";
import type { EeModule } from "./ee-loader.js";
import { createFieldTypeRegistry } from "./content/field-types/index.js";
import { SchemaCache } from "./content/schema-compiler.js";
import { AppError } from "./lib/errors.js";
import { rbacAuthorize } from "./modules/rbac/service.js";
import { createStorageServices, type StorageServices } from "./storage/index.js";
import { createPublicEndpoint } from "./storage/public-endpoint.js";
import { injectExtraScripts, parseExtraScripts } from "./http/admin-extra-scripts.js";
import { registerAssetRoutes } from "./http/routes/assets.js";
import { registerImgRoutes } from "./http/routes/img.js";
import { registerTemplateRoutes } from "./http/routes/templates.js";
import { registerDeliveryRoutes } from "./http/routes/delivery.js";
import { registerFormRoutes } from "./http/routes/forms.js";
import { registerMcpRoutes } from "./http/routes/mcp.js";
import type { SessionLimits } from "./http/mcp-sessions.js";
import { registerMcpConsoleRoutes } from "./http/routes/mcp-console.js";
import { registerOAuthRoutes } from "./http/routes/oauth.js";
import { registerImportAiRoutes } from "./http/routes/import-ai.js";
import { registerAuthHooks } from "./http/auth-hooks.js";
import { registerHealthRoutes } from "./http/routes/health.js";
import { registerAuthRoutes } from "./http/routes/auth.js";
import { registerSetupRoutes } from "./http/routes/setup.js";
import { registerContentTypeRoutes } from "./http/routes/content-types.js";
import { registerEntryRoutes } from "./http/routes/entries.js";
import { registerSettingsRoutes } from "./http/routes/settings.js";
import { registerStorageSettingsRoutes } from "./http/routes/storage-settings.js";
import { registerTaxonomyRoutes } from "./http/routes/taxonomy.js";
import { registerOpenApiRoutes } from "./http/routes/openapi.js";
import { registerRootRoute } from "./http/routes/root.js";
import { isPrivateWorkspaceSlug, publicSurfaceWorkspace } from "./modules/workspace/privacy.js";
import { startScheduleWorker } from "./modules/entry/schedule-commands.js";
import { recountAssetUsagesOnce } from "./modules/entry/asset-usages.js";
import { startSignInTokenSweeper } from "./modules/mcp/sign-in-tokens.js";
import { enqueueEntryWebhooks, startWebhookWorker, WEBHOOKS_PENDING } from "./modules/webhook/delivery.js";
import { registerWebhookRoutes } from "./http/routes/webhooks.js";

export { CORE_VERSION } from "./version.js";

export function createServices(storage: StorageServices, ee?: EeModule | null): Services {
  const registry = createFieldTypeRegistry();
  const events = new EventEmitter();
  return {
    registry,
    schemas: new SchemaCache(registry),
    // T2.2 RBAC enforcement engine is core (default roles — IMPL-ee-boundary §0.1)
    authorize: rbacAuthorize,
    // T2.3 transition guard is an EE product surface — OSS only checks transition definitions (allowAll)
    transitionGuard: ee?.transitionGuard ?? allowAllTransitionGuard,
    assistantTools: ee?.assistantTools?.() ?? [],
    // Entry lifecycle fan-out: webhooks (70-IMPL, every edition), then the edition's own hook (10-IMPL-chatbot C0).
    // Each stands alone — one failing must not keep the other from hearing the event.
    onEntryEvent: async (ev, db) => {
      try {
        if ((await enqueueEntryWebhooks(db, ev)) > 0) events.emit(WEBHOOKS_PENDING);
      } catch (err) {
        console.error(`[webhooks] could not queue ${ev.kind} for entry ${ev.entryId}:`, err);
      }
      await ee?.onEntryEvent?.(ev, db);
    },
    // Protected-asset enforcement (46-IMPL) — undefined in OSS: assets are served as before
    assetProtection: ee?.assetProtection,
    assetEvents: ee?.assetEvents,
    // Knowledge surface over MCP (57-IMPL) — undefined in OSS
    knowledgeMcpTools: ee?.knowledgeMcpTools,
    // Running the knowledge surface and chatbot from outside (59-IMPL) — undefined in OSS
    managementMcpTools: ee?.managementMcpTools,
    openApiOps: ee?.openApiOps,
    // New workspaces get the same workflow as the first one (48-IMPL)
    workflowPreset: ee?.workflowPreset,
    storage,
    events,
  };
}

export type AppEnv = Pick<
  Env,
  | "LOG_LEVEL" | "ADMIN_DIST_PATH" | "ADMIN_EXTRA_SCRIPTS" | "NODE_ENV"
  | "S3_ENDPOINT" | "S3_BUCKET" | "S3_ACCESS_KEY" | "S3_SECRET_KEY" | "S3_REGION"
  | "IMGPROXY_URL" | "IMGPROXY_KEY" | "IMGPROXY_SALT" | "LOCAL_STORAGE_DIR"
  | "BRAND_NAME" | "BRAND_LOGO_URL" | "BRAND_THEME"
> &
  // Optional here so existing callers (tests) keep the proxy-less default
  Partial<Pick<Env, "TRUST_PROXY" | "DELIVERY_ASSET_MODE" | "DELIVERY_CORS_ORIGINS" | "IMGPROXY_PUBLIC_URL" | "ONE_TIME_LOGIN_PUBLIC_KEY" | "PRINA_PLANE" | "PRINA_SECRET_KEY" | "LICENSE_KEY" | "LICENSE_SERVER_URL" | "LICENSE_GRACE_DAYS">>;

/**
 * Public surface of the delivery plane (PRINA_PLANE=delivery). Prefix match on the path
 * (query stripped); everything else is 404 before any route or auth hook runs.
 */
const DELIVERY_PLANE_PREFIXES = [
  "/health",
  "/delivery/",
  "/img/",
  "/mcp/delivery",
  "/.well-known/",
  // Flow SPA (EE) — root takeover + its assets; the landing page when Flow Web is off
  "/flow",
  "/flow-assets/",
  // Chatbot widget (EE) — public embed surface
  "/chat",
  "/chat-frame",
  "/chatbot.js",
  // Asset share links (EE, 53-IMPL) — recipients come in from outside
  "/share/",
  // Knowledge surface (EE, 57-IMPL) — token-authenticated reads for answerers
  "/knowledge/",
] as const;
export function isDeliveryPlanePath(url: string): boolean {
  const path = url.split("?")[0] ?? "";
  if (path === "/") return true;
  return DELIVERY_PLANE_PREFIXES.some((p) => path === p || path.startsWith(p) || path === p.replace(/\/$/, ""));
}

export interface BuildAppOptions {
  env: AppEnv;
  db: Db;
  services?: Services;
  /** EE module (IMPL-ee-boundary) — behaves as OSS when not injected */
  ee?: EeModule | null;
  /** MCP session idle time and caps (65-IMPL) — tests shorten them; production runs on the defaults */
  mcpSessionLimits?: Partial<SessionLimits>;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Registered routes (method + url) — the 20-IMPL route-coverage test asserts each /api route has a scope decision */
    routeTable: Array<{ method: string; url: string }>;
    /** How proxy headers are trusted on this app (TRUST_PROXY) — resolveClientIp reads it */
    prinaProxy: { trust: ProxyTrust };
  }
}

export function buildApp(opts: BuildAppOptions): FastifyInstance {
  const services = opts.services ?? createServices(createStorageServices(opts.env, console, createPublicEndpoint(opts.db)), opts.ee);
  // Injected services (tests) still get the edition's asset-protection hook
  if (opts.ee?.assetProtection && !services.assetProtection) services.assetProtection = opts.ee.assetProtection;
  if (opts.ee?.assetEvents && !services.assetEvents) services.assetEvents = opts.ee.assetEvents;
  if (opts.ee?.ssoSignInReady && !services.ssoSignInReady) services.ssoSignInReady = opts.ee.ssoSignInReady;
  if (opts.ee?.knowledgeMcpTools && !services.knowledgeMcpTools) services.knowledgeMcpTools = opts.ee.knowledgeMcpTools;
  if (opts.ee?.managementMcpTools && !services.managementMcpTools) services.managementMcpTools = opts.ee.managementMcpTools;
  if (opts.ee?.openApiOps && !services.openApiOps) services.openApiOps = opts.ee.openApiOps;
  const proxyTrust = parseProxyTrust(opts.env.TRUST_PROXY) ?? false;
  const app = Fastify({
    // Optional (default false): proxy headers are only honored when the operator says so — from every hop
    // ("true") or, better, only from the proxies the operator lists
    trustProxy: proxyTrust,
    logger: {
      level: opts.env.LOG_LEVEL,
      ...(opts.env.NODE_ENV === "development"
        ? {}
        : { formatters: { level: (label) => ({ level: label }) } }),
    },
  });

  // what resolveClientIp needs to know about req.ip (http/client-ip.ts)
  app.decorate("prinaProxy", { trust: proxyTrust });

  // Receive non-JSON bodies (e.g. file upload via local adapter PUT) as buffers
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  // …a .txt included: the framework has its own parser for text/plain, which "*" does not replace
  app.addContentTypeParser("text/plain", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(422).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Input is not valid",
          details: {
            issues: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
          },
        },
      });
    }
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message, details: err.details ?? null },
      });
    }
    // Pass Fastify's own 4xx (empty JSON body, etc.) through instead of masking as 500
    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (typeof fastifyErr.statusCode === "number" && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code ?? "BAD_REQUEST",
          message: fastifyErr.message ?? "Bad request",
          details: null,
        },
      });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({
      error: { code: "INTERNAL", message: "An internal error occurred", details: null },
    });
  });

  // First thing on every request: connections that died while the machine was frozen are dropped before
  // anything queries (db/resume-guard.ts). Without it the first request after a wake-up hung for two minutes.
  app.addHook("onRequest", async () => {
    await ensureFreshConnections();
  });

  // Split deployment (PRINA_PLANE): a delivery instance answers only the public surface.
  // Registered before the auth hooks so admin paths are 404 without touching the session table.
  const plane = opts.env.PRINA_PLANE ?? "all";
  if (plane === "delivery") {
    app.addHook("onRequest", async (req, reply) => {
      if (isDeliveryPlanePath(req.url)) return;
      return reply.status(404).send({ error: { code: "NOT_FOUND", message: "Route not found", details: null } });
    });
  }

  // Private workspaces (57-IMPL): their published content is not public — the delivery plane, the chat
  // widget and the Flow pages answer as if nothing were there. The knowledge surface is their only way out.
  app.addHook("onRequest", async (req, reply) => {
    const ws = publicSurfaceWorkspace(req.url);
    if (ws === null || !(await isPrivateWorkspaceSlug(opts.db, ws))) return;
    return reply.status(404).send({ error: { code: "NOT_FOUND", message: "Route not found", details: null } });
  });

  // Route table — every registered method+url (tests assert each /api route has a scope decision, 20-IMPL)
  const routeTable: Array<{ method: string; url: string }> = [];
  app.addHook("onRoute", (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) routeTable.push({ method: m, url: r.url });
  });
  app.decorate("routeTable", routeTable);

  // Setup gate + session auth (T2.1) — runs before all routes
  registerAuthHooks(app, {
    db: opts.db,
    isProduction: opts.env.NODE_ENV === "production",
  });

  registerHealthRoutes(app, opts.db, CORE_VERSION, opts.ee ? "ee" : "oss");
  registerSetupRoutes(app, opts.db);
  registerAuthRoutes(app, opts.db, services, {
    oneTimeLoginPublicKey: opts.env.ONE_TIME_LOGIN_PUBLIC_KEY,
    passwordLoginGuard: opts.ee?.passwordLoginGuard,
  });
  registerContentTypeRoutes(app, opts.db, services);
  registerEntryRoutes(app, opts.db, services);
  registerSettingsRoutes(app, opts.db, services);
  registerStorageSettingsRoutes(app, opts.db, services, opts.env);
  registerWebhookRoutes(app, opts.db, services);
  registerTaxonomyRoutes(app, opts.db, services);
  registerAssetRoutes(app, opts.db, services);
  // Rendition proxy — only when a signer exists, i.e. imgproxy is configured
  if (services.storage.imgproxy && opts.env.IMGPROXY_URL) {
    registerImgRoutes(app, opts.env.IMGPROXY_URL);
  }
  registerTemplateRoutes(app, opts.db, services);
  registerDeliveryRoutes(app, opts.db, services, { assetMode: opts.env.DELIVERY_ASSET_MODE, corsOrigins: opts.env.DELIVERY_CORS_ORIGINS, siteScript: opts.ee?.siteScript });
  registerFormRoutes(app, opts.db, services);
  registerMcpRoutes(app, opts.db, services, { connectPublicKey: opts.env.ONE_TIME_LOGIN_PUBLIC_KEY, sessionLimits: opts.mcpSessionLimits });
  registerMcpConsoleRoutes(app, opts.db, services);
  registerOAuthRoutes(app, opts.db);
  registerImportAiRoutes(app, opts.db, services);
  registerOpenApiRoutes(app, opts.db, services, CORE_VERSION);
  // Browser landing for the instance address — the provisioning email links here
  registerRootRoute(app);

  // Scheduled publishing (54-IMPL) — due schedules run inside this process. Not on a delivery replica,
  // and not under test (tests drive scheduleWorkerTick themselves).
  if (plane !== "delivery" && opts.env.NODE_ENV !== "test") {
    const stopScheduleWorker = startScheduleWorker(opts.db, services);
    // Entries saved before images inside sections were counted as in use (88-IMPL) — once, in the background
    void recountAssetUsagesOnce(opts.db, services).catch((err) => app.log.error({ err }, "asset usage recount failed — it runs again at the next start"));
    app.addHook("onClose", async () => stopScheduleWorker());
    // MCP sign-in tokens left unused are closed (67-IMPL)
    const stopSignInSweeper = startSignInTokenSweeper(opts.db);
    app.addHook("onClose", async () => stopSignInSweeper());
    // Webhook deliveries (70-IMPL) — queued by entry changes, sent from here
    const stopWebhookWorker = startWebhookWorker(opts.db, services.events);
    app.addHook("onClose", async () => stopWebhookWorker());
  }

  // EE route/command registration (IMPL-ee-boundary) — after core routes, before static serving
  opts.ee?.register?.({ app, db: opts.db, services, env: opts.env });

  // Admin static serving (T0.5 DoD: API+Admin from a single core) — includes SPA fallback
  const adminDist = opts.env.ADMIN_DIST_PATH
    ? path.resolve(opts.env.ADMIN_DIST_PATH)
    : path.resolve(process.cwd(), "admin-dist");
  if (plane !== "delivery" && existsSync(adminDist)) {
    // Whitelabel (T8.5) is EE — serve the original index.html when not injected
    const transform = opts.ee?.transformIndexHtml ?? ((html: string) => html);
    const indexPath = path.join(adminDist, "index.html");
    // ADMIN_EXTRA_SCRIPTS (2026-11-05): deployment scripts appended after the EE transform — core, not EE
    const extra = parseExtraScripts(opts.env.ADMIN_EXTRA_SCRIPTS);
    if (extra.rejected.length > 0) app.log.warn({ rejected: extra.rejected }, "ADMIN_EXTRA_SCRIPTS: ignored entries that are not https URLs");
    const indexHtml = existsSync(indexPath)
      ? injectExtraScripts(transform(readFileSync(indexPath, "utf8"), opts.env), extra.urls)
      : null;
    const sendIndex = (reply: FastifyReply) =>
      indexHtml !== null
        ? reply.type("text/html; charset=utf-8").send(indexHtml)
        : reply.sendFile("index.html", adminDist);

    app.register(fastifyStatic, { root: adminDist, prefix: "/admin/", index: false });
    app.get("/admin", (_req, reply) => reply.redirect("/admin/"));
    app.get("/admin/", (_req, reply) => sendIndex(reply));
    app.get("/admin/index.html", (_req, reply) => sendIndex(reply));
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/admin/") && req.method === "GET") {
        return sendIndex(reply);
      }
      return reply.status(404).send({
        error: { code: "NOT_FOUND", message: "Route not found", details: null },
      });
    });
    app.log.info(
      { adminDist, whitelabel: opts.ee?.transformIndexHtml !== undefined, extraScripts: extra.urls.length },
      "Serving Admin UI statically",
    );
  }

  app.log.info({ plane }, plane === "all" ? "Serving all planes" : `Serving the ${plane} plane`);
  return app;
}
