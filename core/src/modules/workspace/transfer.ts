/**
 * Workspace export / import — one workspace's whole build (schema, markup, menus, entries, images,
 * settings) as one bundle, and that bundle laid into another workspace, on this install or another.
 * Template gallery (IMPL-template-gallery §3-3): demos live as workspaces of one project; a customer who
 * picks one gets a copy in their own project.
 *
 * What travels: content types and their folders, components and their folders, the current template of
 * each type, the current version of each partial, taxonomies and their nodes, every entry that is not a
 * form submission (with its SEO record, relations and taxonomy links), image and file records with an
 * address to fetch each file from, the workspace's locales, a knowledge base with everything read into it
 * (transfer-kb.ts), and the workspace settings that describe the
 * site (not keys, tokens or addresses that belong to the old place). What does not: version history,
 * audit log, form submissions, AI keys, access tokens, webhooks, knowledge logs.
 *
 * Ids. Every id the bundle defines (types, components, entries and their documents, nodes, assets …) is
 * replaced with a fresh one on import, and the replacement runs over the whole bundle as text — so an id
 * inside an entry value, a component, a template's markup (`data-entry="…"`) or a settings value follows
 * along without this code knowing where each kind of reference lives. Ids the bundle does not define
 * (users, workflows) are not carried. The same goes for the site address: with `siteBaseUrl`, every
 * occurrence of the old site's origin becomes the new one (a form's redirect, its allowed origins, an
 * absolute link in markup).
 *
 * Files are not in the bundle. Export hands out an address per file (valid for an hour); import makes the
 * asset records with a fresh upload address each, and whoever runs the copy fetches from the first and
 * sends to the second, then confirms each asset (POST /api/assets/:id/confirm) — the same three steps as
 * any upload. The core never fetches an address it was handed.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { and, asc, count, eq, ne } from "drizzle-orm";
import type { CommandCtx } from "../../commands/context.js";
import { defineCommand } from "../../commands/define.js";
import {
  assetFolders,
  assetTaxonomyNodes,
  assets,
  componentFolders,
  components,
  contentTypeFolders,
  contentTypes,
  entries,
  entryRelations,
  entryTaxonomyNodes,
  locales,
  taxonomies,
  taxonomyNodes,
  templatePartials,
  templates,
  workspaces,
} from "../../db/schema/index.js";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import { CORE_VERSION } from "../../version.js";
import { requireInstanceAdmin } from "./commands.js";
import { exportKb, hasKb, importKb, kbIds, KB_PARTS, type KbBundle, type KbFile } from "./transfer-kb.js";

export const BUNDLE_FORMAT = "prina.workspace/1";

/** Workspace settings that describe the site and travel with it — anything else (keys, tokens, places) stays */
const SETTINGS_CARRIED = ["seo", "previewAssets", "mcp", "kind"] as const;

type Row = Record<string, unknown>;

export interface WorkspaceBundle {
  format: typeof BUNDLE_FORMAT;
  coreVersion: string;
  exportedAt: string;
  source: { slug: string; name: string; siteBaseUrl: string | null };
  locales: Array<{ code: string; name: string; isDefault: boolean }>;
  settings: Row;
  contentTypes: Row[];
  contentTypeFolders: Row[];
  components: Row[];
  componentFolders: Row[];
  templates: Row[];
  partials: Row[];
  taxonomies: Row[];
  taxonomyNodes: Row[];
  entries: Row[];
  entryRelations: Row[];
  entryTaxonomyNodes: Row[];
  assets: Row[];
  assetFolders: Row[];
  assetTaxonomyNodes: Row[];
  /** a knowledge-base workspace's own part */
  kb?: KbBundle;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const pick = (row: Row, keys: string[]): Row => Object.fromEntries(keys.filter((k) => k in row).map((k) => [k, row[k]]));

function carriedSettings(settings: unknown): { settings: Row; siteBaseUrl: string | null } {
  const all = (settings && typeof settings === "object" ? settings : {}) as Row;
  const out: Row = {};
  for (const k of SETTINGS_CARRIED) if (all[k] !== undefined) out[k] = all[k];
  const seo = (out.seo && typeof out.seo === "object" ? { ...(out.seo as Row) } : null) as Row | null;
  const siteBaseUrl = typeof seo?.siteBaseUrl === "string" && seo.siteBaseUrl ? seo.siteBaseUrl : null;
  if (seo) {
    delete seo.siteBaseUrl;
    out.seo = seo;
  }
  return { settings: out, siteBaseUrl };
}

/** `https://a.example/x/` → `https://a.example` — what an address is replaced by on import */
const originOf = (url: string | null | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

async function workspaceBySlug(ctx: CommandCtx, slug: string) {
  const [ws] = await ctx.db.select().from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
  if (!ws) throw new NotFoundError(`Workspace '${slug}' not found`);
  return ws;
}

export const workspaceExport = defineCommand({
  name: "workspace.export",
  resource: "workspace",
  input: z.object({ slug: z.string().min(1) }),
  async execute(input, ctx): Promise<WorkspaceBundle> {
    await requireInstanceAdmin(ctx, "export workspaces");
    const ws = await workspaceBySlug(ctx, input.slug);
    const w = ws.id;
    const db = ctx.db;

    const types = await db.select().from(contentTypes).where(eq(contentTypes.workspaceId, w)).orderBy(asc(contentTypes.createdAt));
    const formTypeIds = new Set(types.filter((t) => t.isForm).map((t) => t.id));
    const allEntries = await db.select().from(entries).where(eq(entries.workspaceId, w)).orderBy(asc(entries.createdAt));
    // Form submissions are visitors' data — they stay where they were sent
    const kept = allEntries.filter((e) => !formTypeIds.has(e.contentTypeId));
    const keptIds = new Set(kept.map((e) => e.id));
    const readyAssets = await db
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, w), eq(assets.status, "ready")))
      .orderBy(asc(assets.createdAt));
    const assetIds = new Set(readyAssets.map((a) => a.id));
    const adapter = ctx.services.storage.adapter;
    const { settings, siteBaseUrl } = carriedSettings(ws.settings);
    const kb = await exportKb(ctx, w);

    return {
      format: BUNDLE_FORMAT,
      coreVersion: CORE_VERSION,
      exportedAt: new Date().toISOString(),
      source: { slug: ws.slug, name: ws.name, siteBaseUrl },
      locales: (await db.select().from(locales).where(eq(locales.workspaceId, w)).orderBy(asc(locales.createdAt))).map((l) => ({
        code: l.code,
        name: l.name,
        isDefault: l.isDefault,
      })),
      settings,
      contentTypes: types.map((t) =>
        pick(t as Row, ["id", "uid", "kind", "isForm", "name", "description", "schemaOrgType", "schemaOrgSecondary", "definition", "options", "folder"]),
      ),
      contentTypeFolders: (await db.select().from(contentTypeFolders).where(eq(contentTypeFolders.workspaceId, w))).map((f) => pick(f as Row, ["kind", "path"])),
      components: (await db.select().from(components).where(eq(components.workspaceId, w)).orderBy(asc(components.createdAt))).map((c) =>
        pick(c as Row, ["id", "uid", "name", "definition", "options", "folder"]),
      ),
      componentFolders: (await db.select().from(componentFolders).where(eq(componentFolders.workspaceId, w))).map((f) => pick(f as Row, ["path"])),
      templates: (await db
        .select()
        .from(templates)
        .where(and(eq(templates.workspaceId, w), eq(templates.isCurrent, true)))).map((t) =>
        pick(t as Row, ["id", "contentTypeId", "name", "version", "liquid", "css", "js", "events"]),
      ),
      partials: (await db
        .select()
        .from(templatePartials)
        .where(and(eq(templatePartials.workspaceId, w), eq(templatePartials.isCurrent, true)))).map((p) =>
        pick(p as Row, ["id", "name", "version", "liquid", "liquidEdit", "css", "js"]),
      ),
      taxonomies: (await db.select().from(taxonomies).where(eq(taxonomies.workspaceId, w)).orderBy(asc(taxonomies.createdAt))).map((t) =>
        pick(t as Row, ["id", "uid", "name", "description", "attributeFields", "managed"]),
      ),
      taxonomyNodes: (await db.select().from(taxonomyNodes).where(eq(taxonomyNodes.workspaceId, w)).orderBy(asc(taxonomyNodes.createdAt))).map((n) =>
        pick(n as Row, ["id", "taxonomyId", "parentId", "name", "slug", "path", "entryComponentUid", "attributes", "position"]),
      ),
      entries: kept.map((e) =>
        pick(e as Row, ["id", "contentTypeId", "documentId", "locale", "status", "values", "searchText", "parentEntryId", "variantValues", "completeness", "seo", "publishedAt"]),
      ),
      entryRelations: (await db.select().from(entryRelations).where(eq(entryRelations.workspaceId, w)))
        .filter((r) => keptIds.has(r.fromEntryId) && keptIds.has(r.toEntryId))
        .map((r) => pick(r as Row, ["fromEntryId", "toEntryId", "field", "predicate", "position"])),
      entryTaxonomyNodes: (await db.select().from(entryTaxonomyNodes).where(eq(entryTaxonomyNodes.workspaceId, w)))
        .filter((r) => keptIds.has(r.entryId))
        .map((r) => pick(r as Row, ["entryId", "nodeId", "entryComponentValues"])),
      assets: await Promise.all(
        readyAssets.map(async (a) => ({
          ...pick(a as Row, ["id", "folder", "filename", "mime", "size", "width", "height", "alt", "metadata"]),
          downloadUrl: await adapter.downloadUrl(a.storageKey),
        })),
      ),
      assetFolders: (await db.select().from(assetFolders).where(eq(assetFolders.workspaceId, w))).map((f) => pick(f as Row, ["path"])),
      assetTaxonomyNodes: (await db.select().from(assetTaxonomyNodes).where(eq(assetTaxonomyNodes.workspaceId, w)))
        .filter((r) => assetIds.has(r.assetId))
        .map((r) => pick(r as Row, ["assetId", "nodeId"])),
      ...(kb ? { kb } : {}),
    };
  },
  auditPayload: (i, o) => ({ slug: i.slug, entries: o.entries.length, assets: o.assets.length }),
});

const rows = z.array(z.record(z.string(), z.unknown())).max(200_000);
const bundleSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  coreVersion: z.string().optional(),
  exportedAt: z.string().optional(),
  source: z.object({ slug: z.string(), name: z.string(), siteBaseUrl: z.string().nullable().optional() }),
  locales: z.array(z.object({ code: z.string().min(1), name: z.string().min(1), isDefault: z.boolean() })).min(1),
  settings: z.record(z.string(), z.unknown()).default({}),
  contentTypes: rows,
  contentTypeFolders: rows.default([]),
  components: rows,
  componentFolders: rows.default([]),
  templates: rows.default([]),
  partials: rows.default([]),
  taxonomies: rows.default([]),
  taxonomyNodes: rows.default([]),
  entries: rows,
  entryRelations: rows.default([]),
  entryTaxonomyNodes: rows.default([]),
  assets: rows.default([]),
  assetFolders: rows.default([]),
  assetTaxonomyNodes: rows.default([]),
  kb: z.object(Object.fromEntries(KB_PARTS.map((p) => [p, rows.default([])]))).optional(),
});

/** What import does with the form types it brings: open them, take them as a demo, or leave them as exported */
export const FORM_MODES = ["open", "demo", "keep"] as const;

/** The workspace has nothing of its own yet — an import never lays over existing work */
async function isEmpty(ctx: CommandCtx, w: string): Promise<boolean> {
  const counts = await Promise.all([
    ctx.db.select({ n: count() }).from(contentTypes).where(eq(contentTypes.workspaceId, w)),
    ctx.db.select({ n: count() }).from(components).where(eq(components.workspaceId, w)),
    ctx.db.select({ n: count() }).from(taxonomies).where(eq(taxonomies.workspaceId, w)),
    ctx.db.select({ n: count() }).from(assets).where(eq(assets.workspaceId, w)),
    ctx.db.select({ n: count() }).from(templatePartials).where(eq(templatePartials.workspaceId, w)),
  ]);
  return counts.every(([r]) => Number(r?.n ?? 0) === 0) && !(await hasKb(ctx, w));
}

/** Fresh ids for every id the bundle defines, applied over the bundle as text */
export function remapBundle(bundle: Omit<WorkspaceBundle, "format"> & { format: string }, siteFrom: string | null, siteTo: string | null) {
  const defined = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string") defined.add(v.toLowerCase());
  };
  for (const r of bundle.contentTypes) add(r.id);
  for (const r of bundle.components) add(r.id);
  for (const r of bundle.templates) add(r.id);
  for (const r of bundle.partials) add(r.id);
  for (const r of bundle.taxonomies) add(r.id);
  for (const r of bundle.taxonomyNodes) add(r.id);
  for (const r of bundle.entries) {
    add(r.id);
    add(r.documentId);
  }
  for (const r of bundle.assets) add(r.id);
  if (bundle.kb) for (const id of kbIds(bundle.kb)) add(id);
  const map = new Map<string, string>([...defined].map((id) => [id, randomUUID()]));
  // File addresses are the old place's — they are read, never rewritten
  const downloads = new Map(bundle.assets.map((a) => [String(a.id).toLowerCase(), String(a.downloadUrl ?? "")]));
  const kbSourceRows = bundle.kb?.sources ?? [];
  for (const s of kbSourceRows) if (s.downloadUrl) downloads.set(String(s.id).toLowerCase(), String(s.downloadUrl));
  const stripped = {
    ...bundle,
    assets: bundle.assets.map(({ downloadUrl: _d, ...rest }) => rest),
    ...(bundle.kb ? { kb: { ...bundle.kb, sources: kbSourceRows.map(({ downloadUrl: _d, ...rest }) => rest) } } : {}),
  };
  let text = JSON.stringify(stripped).replace(UUID_RE, (m) => map.get(m.toLowerCase()) ?? m);
  if (siteFrom && siteTo && siteFrom !== siteTo) text = text.split(siteFrom).join(siteTo);
  const out = JSON.parse(text) as typeof stripped;
  const downloadOf = new Map([...downloads].map(([oldId, url]) => [map.get(oldId)!, url]));
  return { bundle: out, downloadOf, idMap: map };
}

const CHUNK = 500;
async function insertChunks(tx: CommandCtx["db"], table: Parameters<CommandCtx["db"]["insert"]>[0], values: Row[]): Promise<void> {
  for (let i = 0; i < values.length; i += CHUNK) {
    const part = values.slice(i, i + CHUNK);
    if (part.length) await tx.insert(table).values(part as never);
  }
}

export const workspaceImport = defineCommand({
  name: "workspace.import",
  resource: "workspace",
  input: z.object({
    /** An existing, empty workspace to lay the bundle into */
    into: z.string().min(1),
    bundle: bundleSchema,
    /** The new site's address — becomes seo.siteBaseUrl and replaces the old site's origin throughout */
    siteBaseUrl: z.string().url().optional(),
    forms: z.enum(FORM_MODES).default("keep"),
  }),
  async execute(input, ctx) {
    await requireInstanceAdmin(ctx, "import workspaces");
    const ws = await workspaceBySlug(ctx, input.into);
    if (!(await isEmpty(ctx, ws.id))) {
      throw new ConflictError(`Workspace '${ws.slug}' already has content — import only into an empty workspace`);
    }
    const w = ws.id;
    const db = ctx.db;
    const siteFrom = originOf(input.bundle.source.siteBaseUrl);
    const siteTo = originOf(input.siteBaseUrl);
    const { bundle: b, downloadOf } = remapBundle(input.bundle as WorkspaceBundle, siteFrom, siteTo);

    // Locales: the bundle's, its default becoming the workspace's default
    const have = new Set((await db.select({ code: locales.code }).from(locales).where(eq(locales.workspaceId, w))).map((l) => l.code));
    for (const l of b.locales) {
      if (!have.has(l.code)) await db.insert(locales).values({ workspaceId: w, code: l.code, name: l.name, isDefault: false });
    }
    const def = b.locales.find((l) => l.isDefault) ?? b.locales[0]!;
    await db.update(locales).set({ isDefault: false }).where(and(eq(locales.workspaceId, w), ne(locales.code, def.code)));
    await db.update(locales).set({ isDefault: true }).where(and(eq(locales.workspaceId, w), eq(locales.code, def.code)));

    // Settings: the carried keys over what the workspace has, and the new site address
    const settings = { ...((ws.settings ?? {}) as Row) };
    for (const k of SETTINGS_CARRIED) if (b.settings[k] !== undefined) settings[k] = b.settings[k];
    if (input.siteBaseUrl) settings.seo = { ...((settings.seo ?? {}) as Row), siteBaseUrl: input.siteBaseUrl };
    await db.update(workspaces).set({ settings, updatedAt: new Date() }).where(eq(workspaces.id, w));

    const formMode = input.forms;
    await insertChunks(
      db,
      contentTypes,
      b.contentTypes.map((t) => {
        let options = (t.options ?? {}) as Row;
        // a record type the system writes (81-IMPL: members, sign-ins) is never opened to the public plane
        const systemWritten = ((options.form ?? {}) as Row).closed === true;
        if (t.isForm === true && formMode !== "keep" && !systemWritten) {
          options = { ...options, form: { ...((options.form ?? {}) as Row), enabled: true, demo: formMode === "demo" } };
        }
        return { ...pick(t, ["id", "uid", "kind", "isForm", "name", "description", "schemaOrgType", "schemaOrgSecondary", "definition", "folder"]), options, workspaceId: w };
      }),
    );
    await insertChunks(db, contentTypeFolders, b.contentTypeFolders.map((f) => ({ ...pick(f, ["kind", "path"]), workspaceId: w })));
    await insertChunks(db, components, b.components.map((c) => ({ ...pick(c, ["id", "uid", "name", "definition", "options", "folder"]), workspaceId: w })));
    await insertChunks(db, componentFolders, b.componentFolders.map((f) => ({ ...pick(f, ["path"]), workspaceId: w })));
    await insertChunks(
      db,
      templates,
      b.templates.map((t) => ({ ...pick(t, ["id", "contentTypeId", "name", "version", "liquid", "css", "js", "events"]), isCurrent: true, workspaceId: w })),
    );
    await insertChunks(
      db,
      templatePartials,
      b.partials.map((p) => ({ ...pick(p, ["id", "name", "version", "liquid", "liquidEdit", "css", "js"]), isCurrent: true, workspaceId: w })),
    );
    await insertChunks(db, taxonomies, b.taxonomies.map((t) => ({ ...pick(t, ["id", "uid", "name", "description", "attributeFields", "managed"]), workspaceId: w })));
    // Parents before children: nodes go in by depth
    const nodes = [...b.taxonomyNodes];
    const ids = new Set(nodes.map((n) => n.id));
    const placed = new Set<unknown>();
    const ordered: Row[] = [];
    while (ordered.length < nodes.length) {
      const before = ordered.length;
      for (const n of nodes) {
        if (placed.has(n.id)) continue;
        if (!n.parentId || !ids.has(n.parentId) || placed.has(n.parentId)) {
          ordered.push(n);
          placed.add(n.id);
        }
      }
      if (ordered.length === before) throw new ValidationError("The bundle's taxonomy nodes form a loop");
    }
    await insertChunks(
      db,
      taxonomyNodes,
      ordered.map((n) => ({
        ...pick(n, ["id", "taxonomyId", "name", "slug", "path", "entryComponentUid", "attributes", "position"]),
        parentId: n.parentId && ids.has(n.parentId) ? n.parentId : null,
        workspaceId: w,
      })),
    );

    // Assets: records first (entries point at them), files after the transaction
    const uploads: Array<{ id: string; filename: string; mime: string; size: number; sourceUrl: string; storageKey: string }> = [];
    await insertChunks(
      db,
      assets,
      b.assets.map((a) => {
        const id = String(a.id);
        const filename = String(a.filename);
        const storageKey = `${w}/${randomUUID()}/${filename.replace(/[^a-zA-Z0-9._\-가-힣]/g, "_")}`;
        uploads.push({ id, filename, mime: String(a.mime), size: Number(a.size), sourceUrl: downloadOf.get(id) ?? "", storageKey });
        return {
          ...pick(a, ["id", "folder", "filename", "mime", "size", "width", "height", "alt", "metadata"]),
          storageKey,
          status: "uploading",
          workspaceId: w,
        };
      }),
    );
    await insertChunks(db, assetFolders, b.assetFolders.map((f) => ({ ...pick(f, ["path"]), workspaceId: w })));

    // Entries: parents (variants) before children
    const entryRows = [...b.entries].sort((x, y) => Number(Boolean(x.parentEntryId)) - Number(Boolean(y.parentEntryId)));
    await insertChunks(
      db,
      entries,
      entryRows.map((e) => ({
        ...pick(e, ["id", "contentTypeId", "documentId", "locale", "status", "values", "searchText", "parentEntryId", "variantValues", "completeness", "seo"]),
        publishedAt: e.publishedAt ? new Date(String(e.publishedAt)) : null,
        workspaceId: w,
      })),
    );
    await insertChunks(db, entryRelations, b.entryRelations.map((r) => ({ ...pick(r, ["fromEntryId", "toEntryId", "field", "predicate", "position"]), workspaceId: w })));
    await insertChunks(db, entryTaxonomyNodes, b.entryTaxonomyNodes.map((r) => ({ ...pick(r, ["entryId", "nodeId", "entryComponentValues"]), workspaceId: w })));
    await insertChunks(db, assetTaxonomyNodes, b.assetTaxonomyNodes.map((r) => ({ ...pick(r, ["assetId", "nodeId"]), workspaceId: w })));

    const kbFiles: KbFile[] = b.kb ? await importKb(ctx, w, b.kb, downloadOf) : [];

    const adapter = ctx.services.storage.adapter;
    const files = await Promise.all(
      uploads.map(async (u) => ({
        id: u.id,
        filename: u.filename,
        mime: u.mime,
        size: u.size,
        sourceUrl: u.sourceUrl,
        upload: await adapter.presignUpload(u.storageKey, u.mime, 3600),
      })),
    );
    return {
      workspace: { id: ws.id, slug: ws.slug },
      counts: {
        contentTypes: b.contentTypes.length,
        components: b.components.length,
        templates: b.templates.length,
        partials: b.partials.length,
        taxonomies: b.taxonomies.length,
        entries: b.entries.length,
        assets: b.assets.length,
        ...(b.kb ? { sources: b.kb.sources.length, statements: b.kb.statements.length, entities: b.kb.entities.length } : {}),
      },
      files,
      /** A knowledge base's own files: send each to its upload address — there is nothing to confirm */
      kbFiles,
    };
  },
  auditPayload: (i, o) => ({ from: i.bundle.source.slug, into: i.into, counts: o.counts }),
});
