/**
 * Delivery public plane (T5.2) — no session auth. published only (+draft token).
 * ① GET /delivery/:type/:id            → JSON
 * ② GET /delivery/:type/:id?format=html → SSR fragment (CSS scoping, versioned URLs)
 *    (&embed=1 → JSON for embed.js {html,css,js,ga}; &populate=1 → relations/media inline in the Liquid scope)
 * ③ GET /delivery/embed.js             → Shadow DOM render snippet
 */
import { resolveDeliveryPath } from "../../modules/delivery/resolve-path.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import type { Services } from "../../commands/context.js";
import { assets, locales, workspaces } from "../../db/schema/index.js";
import { embedJsSource } from "../../delivery/runtime.js";
import { verifyDraftToken } from "../../modules/delivery/token.js";
import {
  deliveryGet,
  deliveryList,
  FIELD_FILE_RE,
  getDeliveryType,
  getFieldFile,
  getPartialAsset,
  getTemplateAsset,
  renderDelivery,
  resolveWorkspace,
  renderDeliveryList,
  type DeliveryCtx,
} from "../../modules/delivery/service.js";
import {
  buildTaxonomyConditions,
  getDeliveryTaxonomy,
  listDeliveryTaxonomies,
  loadEntryTaxonomies,
  parseTaxonomyParams,
} from "../../modules/delivery/taxonomy.js";
import { collectInverseEdges, populateValuesList } from "../../modules/delivery/populate.js";
import { parseFilterParams } from "../../modules/delivery/filters.js";
import { buildJsonLd, canBuildJsonLd } from "../../delivery/jsonld.js";
import {
  buildHeadTags,
  displayValueOf,
  resolveEntryUrl,
  seoTypeOptions,
  serializeMetaLinks,
  workspaceSeoSettings,
  type SeoContext,
} from "../../delivery/seo.js";
import { loadComponentMap } from "../../modules/content-type/repo.js";
import {
  buildLlmsTxt,
  buildRobotsTxt,
  buildSitemapXml,
  listPublishedForSurfaces,
} from "../../modules/delivery/surfaces.js";
import { searchPublished } from "../../modules/delivery/search.js";
import { isPrivateWorkspaceId } from "../../modules/workspace/privacy.js";
import { assertWorkspaceReadable, canReadProtected, workspaceDeliveryAccess } from "../../modules/delivery/access.js";
import { verifyMcpToken } from "../../modules/mcp/tokens.js";
import { McpPlane } from "@prina/shared";
import { executeGraphql, schemaSdl, wireSchemaInvalidation } from "../../modules/graphql/execute.js";
import { isConvertibleImage, servedWidth } from "../../modules/delivery/served-image.js";
import { inlineDisposition } from "../../lib/content-disposition.js";
import { SCRIPT_RUNNER_HASH, SCRIPT_RUNNER_JS } from "../../delivery/script-runner.bundle.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
/**
 * Ids reach the public plane straight from the URL, without the zod input schema that
 * guards the command plane. Postgres rejects a malformed uuid with 22P02, which surfaced
 * as a 500 on the customer's frontend (found while testing the API explorer, 2026-08-24).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const badIdReply = (what: string) => ({
  error: { code: "VALIDATION_ERROR", message: `${what} id must be a uuid`, details: null },
});
/** Same exposure for numeric query params: NaN/Infinity/fractions ride into LIMIT/OFFSET as 500s */
const posInt = (v: unknown, fallback: number): number => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};
/** GEO/SEO surfaces regenerate per request — lean on CDN caching */
const SURFACE_CACHE = "public, max-age=300, s-maxage=3600";

export function registerDeliveryRoutes(
  app: FastifyInstance,
  db: Db,
  services: Services,
  /** 69-IMPL: how a stored file that imgproxy does not convert is handed out — streamed (default) or a signed redirect */
  opts: {
    assetMode?: "stream" | "redirect";
    /** DELIVERY_CORS_ORIGINS (85-IMPL): unset or `*` = any origin, `off` = none, else a list of origins */
    corsOrigins?: string;
    /** 75-IMPL: what the edition puts into /delivery/site.js (ee-loader `siteScript`) — absent in OSS */
    siteScript?: (deps: { db: Db; origin: string; workspace: string }) => Promise<string>;
  } = {},
): void {
  const assetMode = opts.assetMode ?? "stream";
  // embed.js is fetched from customer domains, so only the delivery plane opens CORS — to any origin unless
  // the install says which (85-IMPL): a site that relays delivery on its own address needs none at all
  const cors = (opts.corsOrigins ?? "*").trim();
  const corsOff = cors.toLowerCase() === "off";
  const corsList = cors === "*" || corsOff ? null : new Set(cors.split(",").map((o) => o.trim().toLowerCase().replace(/\/$/, "")));
  app.addHook("onSend", (req, reply, payload, done) => {
    if (req.url.startsWith("/delivery/")) {
      // the same address answers differently with a token (79-IMPL): a cache must not hand one answer to the other
      let vary = "Authorization";
      if (!corsList && !corsOff) {
        reply.header("access-control-allow-origin", "*");
      } else if (!reply.hasHeader("access-control-allow-origin")) {
        // a route that answers for itself (the chat routes allow the origins the widget is installed on) is left alone
        const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
        if (corsList) {
          vary = "Authorization, Origin";
          if (origin && corsList.has(origin.toLowerCase())) reply.header("access-control-allow-origin", origin);
        }
      }
      reply.header("vary", vary);
      if (reply.statusCode === 401) reply.header("www-authenticate", 'Bearer realm="delivery"').header("cache-control", "no-store");
    }
    done(null, payload);
  });
  // 18-IMPL A — GraphQL read over the same plane: schema generated from the workspace's types,
  // filters/populate/draft-token semantics identical to the REST routes below. Read-only.
  wireSchemaInvalidation(services.events);
  const gqlBody = (body: unknown, query: Record<string, unknown>) => {
    const b = (body && typeof body === "object" ? body : {}) as { query?: unknown; variables?: unknown; operationName?: unknown };
    const q = typeof b.query === "string" ? b.query : typeof query.query === "string" ? query.query : "";
    let variables: Record<string, unknown> | null = null;
    if (b.variables && typeof b.variables === "object") variables = b.variables as Record<string, unknown>;
    else if (typeof query.variables === "string") { try { variables = JSON.parse(query.variables) as Record<string, unknown>; } catch { variables = null; } }
    return { query: q, variables, operationName: typeof b.operationName === "string" ? b.operationName : null };
  };
  app.options("/delivery/graphql", async (_req, reply) =>
    reply.status(204).header("access-control-allow-methods", "POST, GET, OPTIONS").header("access-control-allow-headers", "content-type").send(),
  );
  const handleGraphql = async (req: { body?: unknown; query: unknown; headers: Record<string, unknown> }, reply: import("fastify").FastifyReply) => {
    const query = req.query as Record<string, unknown>;
    const ctx = await buildCtx(query, req.headers);
    assertWorkspaceReadable(ctx);
    const g = gqlBody(req.body, query);
    if (!g.query.trim()) return reply.status(400).send({ errors: [{ message: "Missing GraphQL query" }] });
    const result = await executeGraphql(ctx, g);
    return reply.header("cache-control", "no-store").send(result);
  };
  app.post("/delivery/graphql", async (req, reply) => handleGraphql(req, reply));
  app.get("/delivery/graphql", async (req, reply) => handleGraphql(req, reply));
  /** SDL of the generated schema — what tools and models read */
  app.get("/delivery/graphql/schema", async (req, reply) => {
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    assertWorkspaceReadable(ctx);
    return reply.header("content-type", "text/plain; charset=utf-8").header("cache-control", "no-store").send(await schemaSdl(ctx));
  });

  /**
   * Who is asking. A delivery token of the workspace (`Authorization: Bearer …`) opens what the workspace
   * or a type keeps from the public (79-IMPL). The token travels in the header only — never in the address,
   * where logs, caches and Referer would keep it. A token of another workspace, a revoked or a mistyped one
   * proves nothing: the request is then an anonymous one, which still reads what is public.
   */
  async function buildCtx(query: Record<string, unknown>, headers: Record<string, unknown> = {}): Promise<DeliveryCtx> {
    const slug = typeof query.ws === "string" && query.ws ? query.ws : "default";
    const workspace = await resolveWorkspace(db, slug);
    const draft = typeof query.draft === "string" ? query.draft : null;
    const includeDraft = draft ? await verifyDraftToken(db, draft, slug) : false;
    const bearer = /^Bearer\s+(\S+)$/i.exec(typeof headers.authorization === "string" ? headers.authorization : "")?.[1];
    const token = bearer ? await verifyMcpToken(db, bearer, McpPlane.Delivery) : null;
    const authorized = !!token && token.workspaceId === workspace.id;
    return { db, services, workspace, includeDraft, authorized, localeScope: authorized ? token.localeScope : null };
  }

  // The one script a site built on Prina loads on every page (75-IMPL): <script src="/delivery/site.js" async>.
  // It is empty until something is switched on for the site in Prina — then that thing appears on the
  // site with no change to the site's code and no rebuild. Always 200: a site must be able to keep the tag.
  app.get("/delivery/site.js", async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const workspace = typeof query.ws === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(query.ws) ? query.ws : "default";
    const body = opts.siteScript
      ? await opts.siteScript({ db, origin: requestOrigin(req), workspace }).catch(() => "")
      : "";
    return reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", "public, max-age=60")
      .send(body || "/* Prina: nothing to load on this site */\n");
  });

  app.get("/delivery/embed.js", async (_req, reply) =>
    reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", "public, max-age=3600")
      .send(embedJsSource()),
  );

  // The script runner (84-IMPL) — what runs the delivered scripts under the workspace's script policy.
  // The same file for everyone; the `v` on the URL changes with a release.
  app.get("/delivery/script-runner.js", async (req, reply) =>
    reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", (req.query as Record<string, unknown>).v === SCRIPT_RUNNER_HASH ? IMMUTABLE : "public, max-age=300")
      .send(SCRIPT_RUNNER_JS),
  );

  // Version-pinned template assets — CDN cache (T5.2)
  app.get("/delivery/templates/:typeUid/:versionTag/style.css", async (req, reply) => {
    const { typeUid, versionTag } = req.params as { typeUid: string; versionTag: string };
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    const css = await getTemplateAsset(ctx, typeUid, parseVersion(versionTag), "css");
    return reply
      .header("content-type", "text/css; charset=utf-8")
      .header("cache-control", IMMUTABLE)
      .send(css);
  });
  app.get("/delivery/templates/:typeUid/:versionTag/script.js", async (req, reply) => {
    const { typeUid, versionTag } = req.params as { typeUid: string; versionTag: string };
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    const js = await getTemplateAsset(ctx, typeUid, parseVersion(versionTag), "js", typeof (req.query as Record<string, unknown>).p === "string");
    return reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", IMMUTABLE)
      .send(js);
  });
  // Partial scripts (39-IMPL) — same version-pinned, immutable caching as template assets
  app.get("/delivery/templates/partials/:name/:versionTag/script.js", async (req, reply) => {
    const { name, versionTag } = req.params as { name: string; versionTag: string };
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    const js = await getPartialAsset(ctx, name, parseVersion(versionTag), "js", typeof (req.query as Record<string, unknown>).p === "string");
    return reply
      .header("content-type", "application/javascript; charset=utf-8")
      .header("cache-control", IMMUTABLE)
      .send(js);
  });
  // Partial stylesheets (40-IMPL component markup)
  app.get("/delivery/templates/partials/:name/:versionTag/style.css", async (req, reply) => {
    const { name, versionTag } = req.params as { name: string; versionTag: string };
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    const css = await getPartialAsset(ctx, name, parseVersion(versionTag), "css");
    return reply
      .header("content-type", "text/css; charset=utf-8")
      .header("cache-control", IMMUTABLE)
      .send(css);
  });

  // GEO/SEO surfaces (§0.11 Phase 2) — published content only; draft tokens are ignored on purpose
  async function surfaceCtx(query: Record<string, unknown>, headers: Record<string, unknown>): Promise<DeliveryCtx> {
    const ctx = await buildCtx(query, headers);
    // workspace-wide answers: a workspace that asks for a token gives none of them to an anonymous request
    assertWorkspaceReadable(ctx);
    return { ...ctx, includeDraft: false };
  }

  // Published-content search for frontends (todo §0.18) — FTS always, semantic fused when
  // embeddings are configured (silent FTS fallback). Same engine the MCP delivery plane uses.
  app.get("/delivery/search", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const query = String(q.q ?? "").trim();
    if (!query || query.length > 500) {
      return reply.status(400).send({
        error: { code: "VALIDATION_ERROR", message: "q (1–500 chars) is required" },
      });
    }
    const dctx = await surfaceCtx(q, req.headers);
    const hits = await searchPublished(db, dctx.workspace.id, query, {
      typeUid: q.type ? String(q.type) : undefined,
      locale: q.locale ? String(q.locale) : undefined,
      limit: q.limit === undefined ? undefined : posInt(q.limit, 20),
      access: dctx,
    });
    return reply.header("cache-control", "no-store").send({ query, hits });
  });

  /**
   * sitemap.xml and llms.txt name pages: public types, and protected ones that ask to be listed. A workspace
   * that asks for a token answers an anonymous crawler only when it chose to list something.
   */
  async function crawlerSurface(req: FastifyRequest): Promise<{ ctx: DeliveryCtx; types: Awaited<ReturnType<typeof listPublishedForSurfaces>> }> {
    const asked = await buildCtx(req.query as Record<string, unknown>, req.headers);
    const ctx = { ...asked, includeDraft: false };
    const types = await listPublishedForSurfaces(ctx);
    if (workspaceDeliveryAccess(asked.workspace.settings) === "token" && !canReadProtected(asked) && !types.some((t) => t.listed)) {
      assertWorkspaceReadable(asked);
    }
    return { ctx, types };
  }

  app.get("/delivery/sitemap.xml", async (req, reply) => {
    const { ctx, types } = await crawlerSurface(req);
    return reply
      .header("content-type", "application/xml; charset=utf-8")
      .header("cache-control", surfaceCache(ctx))
      .send(buildSitemapXml(types));
  });

  app.get("/delivery/robots.txt", async (req, reply) => {
    // always public (79-IMPL): crawlers are told where they may go, whatever the workspace keeps to itself
    const ctx = { ...(await buildCtx(req.query as Record<string, unknown>)), includeDraft: false };
    const seo = workspaceSeoSettings(ctx.workspace.settings);
    return reply
      .header("content-type", "text/plain; charset=utf-8")
      .header("cache-control", SURFACE_CACHE)
      .send(buildRobotsTxt(ctx, requestOrigin(req), seo?.robots?.extraDisallow ?? []));
  });

  app.get("/delivery/llms.txt", async (req, reply) => {
    const { ctx, types } = await crawlerSurface(req);
    const [ws] = await db
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, ctx.workspace.id))
      .limit(1);
    // one language per file: ?locale= picks it, the workspace's default language otherwise
    const asked = (req.query as Record<string, unknown>).locale;
    const known = await db
      .select({ code: locales.code, isDefault: locales.isDefault })
      .from(locales)
      .where(eq(locales.workspaceId, ctx.workspace.id));
    const locale = typeof asked === "string" && asked ? asked : known.find((l) => l.isDefault)?.code ?? known[0]?.code ?? "en";
    if (!known.some((l) => l.code === locale)) {
      return reply.status(404).send({ error: { code: "NOT_FOUND", message: `No language '${locale}' in this workspace`, details: null } });
    }
    return reply
      .header("content-type", "text/plain; charset=utf-8")
      .header("cache-control", surfaceCache(ctx))
      .send(buildLlmsTxt(ctx, requestOrigin(req), ws?.name ?? ctx.workspace.slug, types, locale));
  });

  // Public asset access (images of published content) — presigned redirect on S3, stream on local
  app.get("/delivery/assets/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.status(400).send(badIdReply("Asset"));
    const [asset] = await db.select().from(assets).where(eq(assets.id, id)).limit(1);
    // a private workspace's files are not public either (57-IMPL) — same answer as a missing asset
    if (!asset || (await isPrivateWorkspaceId(db, asset.workspaceId))) {
      return reply.status(404).send({ error: { code: "NOT_FOUND", message: "Asset not found", details: null } });
    }
    // Protected asset (46-IMPL): the edition answers per policy (blocked / capped / watermarked derivative)
    if (asset.protection && services.assetProtection) {
      if (await services.assetProtection.deliver({ db, storage: services.storage }, asset, reply)) return reply;
    }
    // 68-IMPL: a raster image goes through imgproxy (WebP where the browser takes it, `?w=` scales down);
    // `?original=1` and every other file get the stored file as before
    const q = req.query as { w?: unknown; original?: unknown };
    const imgproxy = services.storage.imgproxy;
    if (imgproxy && isConvertibleImage(asset.mime) && q.original !== "1") {
      return reply
        .header("cache-control", "public, max-age=3600")
        .redirect(imgproxy.servedUrl(asset.storageKey, servedWidth(q.w)), 302);
    }
    const adapter = services.storage.adapter;
    if (adapter.kind === "s3" && assetMode === "redirect") {
      return reply.redirect(await adapter.downloadUrl(asset.storageKey), 302);
    }
    // 69-IMPL: streamed on this address — the file comes from the site's own domain (a CDN in front can keep it)
    // and is piped through, never read whole into memory. Range is passed on, so a video can be seeked.
    const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const ifNoneMatch = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"] : undefined;
    const out = await adapter.stream(asset.storageKey, { range, ifNoneMatch });
    if (!out) {
      return reply.status(404).send({ error: { code: "NOT_FOUND", message: "File not found", details: null } });
    }
    reply.header("cache-control", "public, max-age=3600").header("accept-ranges", "bytes");
    if (out.status === 304) {
      if (out.etag) reply.header("etag", out.etag);
      return reply.status(304).send();
    }
    if (out.status === 416) {
      if (out.size !== undefined) reply.header("content-range", `bytes */${out.size}`);
      return reply.status(416).send();
    }
    reply
      .status(out.status)
      .header("content-type", asset.mime)
      // shown in the browser; saved under the asset's own name if the viewer saves it
      .header("content-disposition", inlineDisposition(asset.filename));
    if (out.contentLength !== undefined) reply.header("content-length", String(out.contentLength));
    if (out.contentRange) reply.header("content-range", out.contentRange);
    if (out.etag) reply.header("etag", out.etag);
    if (out.lastModified) reply.header("last-modified", out.lastModified.toUTCString());
    return reply.send(out.body);
  });

  // List (JSON) — with ?populate=1, relations/media become inline summaries
  // Taxonomy (22-IMPL) — static routes, so they win over /delivery/:typeUid
  // Which entry lives at this path? (71-IMPL §6-1) — the way back from a type's urlPattern.
  // Registered before /delivery/:typeUid so "resolve" is never read as a type uid.
  app.get("/delivery/resolve", async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const ctx = await buildCtx(query, req.headers);
    assertWorkspaceReadable(ctx);
    const hit = await resolveDeliveryPath(
      ctx,
      typeof query.path === "string" ? query.path : "",
      typeof query.locale === "string" && query.locale ? query.locale : undefined,
    );
    if (!hit) {
      return reply
        .status(404)
        .header("cache-control", cacheHeader(ctx))
        .send({ error: { code: "NOT_FOUND", message: "No published entry lives at this path", details: null } });
    }
    return reply.header("cache-control", cacheHeader(ctx)).send(hit);
  });

  app.get("/delivery/taxonomies", async (req, reply) => {
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    assertWorkspaceReadable(ctx);
    return reply.header("cache-control", cacheHeader(ctx)).send(await listDeliveryTaxonomies(ctx));
  });
  app.get("/delivery/taxonomies/:uid", async (req, reply) => {
    const { uid } = req.params as { uid: string };
    const ctx = await buildCtx(req.query as Record<string, unknown>, req.headers);
    assertWorkspaceReadable(ctx);
    return reply.header("cache-control", cacheHeader(ctx)).send(await getDeliveryTaxonomy(ctx, uid));
  });

  app.get("/delivery/:typeUid", async (req, reply) => {
    const { typeUid } = req.params as { typeUid: string };
    const query = req.query as Record<string, unknown>;
    const ctx = await buildCtx(query, req.headers);
    // ?taxonomy=<uid>:<path> (repeatable, ANDed) — descendants included unless taxonomyExact=1
    const taxonomyConds = await buildTaxonomyConditions(ctx, parseTaxonomyParams(query.taxonomy), query.taxonomyExact === "1");
    // Body keeps its { items } shape (existing consumers); totals travel in headers
    const listed = await deliveryList(
      ctx,
      typeUid,
      typeof query.locale === "string" ? query.locale : undefined,
      {
        page: posInt(query.page, 1),
        pageSize: posInt(query.pageSize, 100),
      },
      // filters[field][$op]=value — a bad field/op throws ValidationError (422)
      parseFilterParams(query),
      undefined,
      taxonomyConds,
    );
    const items = listed.items;
    if (query.taxonomies === "1" && items.length > 0) {
      const byEntry = await loadEntryTaxonomies(ctx, items.map((i) => i.id), { populate: query.populate === "1" });
      for (const item of items as Array<Record<string, unknown>>) item.taxonomies = byEntry.get(item.id as string) ?? [];
    }
    reply
      .header("x-total-count", String(listed.total))
      .header("x-page", String(listed.page))
      .header("x-page-size", String(listed.pageSize));
    // SEO-enabled types also expose each item's resolved public URL (sitemap/head consumers).
    // Resolved from the stored values, before populate replaces relation ids with objects.
    if (items.length > 0) {
      const type = await getDeliveryType(ctx, typeUid);
      const typeOptions = seoTypeOptions(type.options);
      if (typeOptions?.enabled) {
        const workspaceSeo = workspaceSeoSettings(ctx.workspace.settings);
        for (const item of items as Array<Record<string, unknown>>) {
          item.url = resolveEntryUrl({
            seo: (item.seo as import("@prina/shared").EntrySeo | null) ?? null,
            typeOptions,
            workspaceSeo,
            entry: {
              id: item.id as string,
              documentId: item.documentId as string,
              locale: item.locale as string,
            },
            values: item.values as Record<string, unknown>,
            displayValue: null,
          });
        }
      }
    }
    // ?format=html (74-IMPL) — the list drawn by Prina: each item through `partial` (a card) or the
    // type's template, so a frontend shows lists, cards and a single type's block (GNB) as is
    if (query.format === "html") {
      const type = await getDeliveryType(ctx, typeUid);
      const rendered = await renderDeliveryList(
        ctx,
        type,
        items as Array<{ id: string; documentId: string; locale: string; status: string; values: unknown; url?: string | null }>,
        {
          partial: typeof query.partial === "string" && query.partial !== "" ? query.partial : undefined,
          populate: query.populate === "1",
        },
      );
      if (query.embed === "1") {
        return reply.header("cache-control", cacheHeader(ctx)).send({ html: rendered.html, css: rendered.css, ...(rendered.ga ? { ga: rendered.ga } : {}) });
      }
      return reply
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", cacheHeader(ctx))
        .send(rendered.fragment);
    }
    if (query.populate === "1" && items.length > 0) {
      const type = await getDeliveryType(ctx, typeUid);
      const populated = await populateValuesList(ctx, type.definition, items.map((i) => i.values as Record<string, unknown>));
      items.forEach((item, i) => { item.values = populated[i]!; });
    }
    return reply.header("cache-control", cacheHeader(ctx)).send({ items });
  });

  /** Origin for absolute OG/asset URLs — honors the proxy headers fly/CDN setups send */
  function requestOrigin(req: { protocol: string; headers: Record<string, unknown> }): string {
    const fwdProto = req.headers["x-forwarded-proto"];
    const proto =
      typeof fwdProto === "string" ? fwdProto.split(",")[0]!.trim() : req.protocol;
    const fwdHost = req.headers["x-forwarded-host"];
    const host = typeof fwdHost === "string" ? fwdHost : (req.headers.host as string);
    return `${proto}://${host}`;
  }

  /** SEO payload for a resolved entry — null unless the type opted in (§0.11) */
  function buildEntrySeoPayload(
    ctx: DeliveryCtx,
    resolved: Awaited<ReturnType<typeof deliveryGet>>,
    origin: string,
  ): { url: string | null; title: string | null; head: string } | null {
    const typeOptions = seoTypeOptions(resolved.type.options);
    if (!typeOptions?.enabled) return null;
    const seoCtx: SeoContext = {
      seo: resolved.entry.seo ?? null,
      typeOptions,
      workspaceSeo: workspaceSeoSettings(ctx.workspace.settings),
      entry: {
        id: resolved.entry.id,
        documentId: resolved.entry.documentId,
        locale: resolved.entry.locale,
      },
      values: resolved.values,
      displayValue: displayValueOf(resolved.type.definition, resolved.values),
      schemaOrgType: resolved.type.schemaOrgType,
      requestOrigin: origin,
    };
    const tags = buildHeadTags(seoCtx);
    return { url: resolveEntryUrl(seoCtx), title: tags.title, head: serializeMetaLinks(tags) };
  }

  // Entry → JSON-LD (T9.1). Types without a schema.org mapping get 404
  async function buildEntryJsonLd(ctx: DeliveryCtx, resolved: Awaited<ReturnType<typeof deliveryGet>>) {
    if (!canBuildJsonLd(resolved.type.schemaOrgType)) return null;
    const [populated] = await populateValuesList(ctx, resolved.type.definition, [resolved.values]);
    const componentDefs = await loadComponentMap(ctx.db, ctx.workspace.id);
    const inverseEdges = await collectInverseEdges(ctx, resolved.entry.id);
    return buildJsonLd({
      inverseEdges,
      schemaOrgType: resolved.type.schemaOrgType,
      schemaOrgSecondary: resolved.type.schemaOrgSecondary,
      definition: resolved.type.definition,
      entryId: resolved.entry.id,
      populatedValues: populated!,
      registry: services.registry,
      componentDefs,
    });
  }

  // Single item — modes ①②③ (+ format=jsonld)
  app.get("/delivery/:typeUid/:id", async (req, reply) => {
    const { typeUid, id } = req.params as { typeUid: string; id: string };
    const query = req.query as Record<string, unknown>;
    // Field file (39-IMPL C4): /delivery/site_assets/common_css.css — a single type's text field as a file
    const file = FIELD_FILE_RE.exec(id);
    if (file) {
      const ctx = await buildCtx(query, req.headers);
      const f = await getFieldFile(ctx, typeUid, file[1]!, file[2]!, typeof query.locale === "string" ? query.locale : undefined);
      reply.header("etag", f.etag).header("cache-control", cacheHeader(ctx));
      if (req.headers["if-none-match"] === f.etag) return reply.status(304).send();
      return reply.header("content-type", f.contentType).send(f.body);
    }
    if (!UUID_RE.test(id)) return reply.status(400).send(badIdReply("Entry"));
    const ctx = await buildCtx(query, req.headers);
    const resolved = await deliveryGet(ctx, typeUid, id);

    if (query.format === "jsonld") {
      const ld = await buildEntryJsonLd(ctx, resolved);
      if (!ld) {
        return reply.status(404).send({
          error: { code: "NOT_FOUND", message: "Type has no schema.org mapping", details: null },
        });
      }
      return reply
        .header("content-type", "application/ld+json; charset=utf-8")
        .header("cache-control", cacheHeader(ctx))
        .send(ld);
    }

    const seoPayload = buildEntrySeoPayload(ctx, resolved, requestOrigin(req));

    // ?format=head — head snippet for SSR: consumers render this into <head>, format=html into <body>
    if (query.format === "head") {
      if (!seoPayload) {
        return reply.status(404).send({
          error: { code: "NOT_FOUND", message: "Type has no SEO configuration", details: null },
        });
      }
      const ld = await buildEntryJsonLd(ctx, resolved);
      const ldScript = ld
        ? `\n<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`
        : "";
      const title = seoPayload.title
        ? `<title>${seoPayload.title.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</title>\n`
        : "";
      return reply
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", cacheHeader(ctx))
        .send(title + seoPayload.head + ldScript);
    }

    if (query.format !== "html") {
      const values =
        query.populate === "1"
          ? (await populateValuesList(ctx, resolved.type.definition, [resolved.values]))[0]!
          : resolved.values;
      const entryTaxonomies =
        query.taxonomies === "1"
          ? (await loadEntryTaxonomies(ctx, [resolved.entry.id], { populate: query.populate === "1" })).get(resolved.entry.id) ?? []
          : undefined;
      return reply.header("cache-control", cacheHeader(ctx)).send({
        id: resolved.entry.id,
        documentId: resolved.entry.documentId,
        locale: resolved.entry.locale,
        status: resolved.entry.status,
        publishedAt: resolved.entry.publishedAt,
        type: resolved.type.uid,
        values,
        ...(entryTaxonomies ? { taxonomies: entryTaxonomies } : {}),
        ...(seoPayload ? { seo: { ...seoPayload, record: resolved.entry.seo ?? null } } : {}),
      });
    }

    const rendered = await renderDelivery(
      ctx,
      resolved,
      typeof query.market === "string" ? query.market : undefined,
      { populate: query.populate === "1" },
    );
    // Auto-attach the published entry's JSON-LD in HTML mode (§2.7 "auto-generated on publish")
    const ld = await buildEntryJsonLd(ctx, resolved);
    const ldScript = ld
      ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`
      : "";

    if (query.embed === "1") {
      // Mode ③: embed.js assembles into a Shadow DOM (no scoping needed — the shadow isolates)
      return reply.header("cache-control", cacheHeader(ctx)).send({
        html: rendered.html,
        css: rendered.css,
        js: rendered.js,
        ...(rendered.scriptRunner ? { scriptRunner: rendered.scriptRunner } : {}),
        ga: rendered.ga,
        templateVersion: rendered.templateVersion,
        partials: rendered.partials,
        jsonld: ld,
        seo: seoPayload,
      });
    }
    // Mode ②: SSR fragment — head data rides along as a data script (prina-ga-config pattern)
    const seoScript = seoPayload
      ? `<script type="application/json" class="prina-seo">${JSON.stringify(seoPayload).replace(/</g, "\\u003c")}</script>`
      : "";
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", cacheHeader(ctx))
      .send(rendered.fragment + seoScript + ldScript);
  });
}

function parseVersion(tag: string): number {
  const m = /^v(\d+)$/.exec(tag);
  return m ? Number(m[1]) : NaN;
}

function cacheHeader(ctx: DeliveryCtx): string {
  // Responses including drafts must not be cached; published allows CDN caching.
  // A response to a request with a token may hold protected content (79-IMPL): never in a shared cache.
  return ctx.includeDraft || ctx.authorized ? "private, no-store" : "public, max-age=60, s-maxage=300";
}

function surfaceCache(ctx: DeliveryCtx): string {
  return ctx.authorized ? "private, no-store" : SURFACE_CACHE;
}
