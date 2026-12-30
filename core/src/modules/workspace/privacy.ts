/**
 * Private workspaces (57-IMPL) — a workspace whose content is knowledge for chosen readers, not a public site.
 *
 * Publishing in Prina means "anyone can read it on the delivery plane". A private workspace keeps the
 * meaning of publishing (checked, current) but closes that plane: its entries leave only through the
 * knowledge surface (/knowledge/*, the knowledge MCP tools), with a token that may carry a scope.
 *
 * The switch is `workspaces.settings.knowledge.private`. Core only enforces the closing — it does not know
 * what the knowledge surface is (that is the edition's). A build without the edition keeps a private
 * workspace closed: the safe side.
 */
import { eq } from "drizzle-orm";
import { workspaces } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";

const TTL_MS = 15_000;
const bySlug = new Map<string, { at: number; value: boolean }>();
const byId = new Map<string, { at: number; value: boolean }>();

/**
 * What a workspace is for (57-IMPL). `cms` — a site's content, the default. `knowledge` — knowledge for
 * chosen readers: the knowledge surface, scoped tokens and the field meanings exist only here. Chosen
 * when the workspace is created (`workspaces.settings.kind`); core stores it, the edition acts on it.
 * `kb` — a knowledge base (82-IMPL): people put sources in, the system reads them into statements and
 * entities, anyone asks. It has no content types or entries of its own.
 */
export type WorkspaceKind = "cms" | "knowledge" | "kb";
export const WORKSPACE_KINDS = ["cms", "knowledge", "kb"] as const;

export const workspaceKindOf = (settings: unknown): WorkspaceKind => {
  const kind = (settings as { kind?: unknown } | null | undefined)?.kind;
  return kind === "knowledge" || kind === "kb" ? kind : "cms";
};

export async function workspaceKind(db: Db, id: string): Promise<WorkspaceKind> {
  const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, id)).limit(1);
  return workspaceKindOf(ws?.settings);
}

/** A knowledge base is private whatever else its settings say: what people put in it is read by asking, or by who may look */
export const isPrivateSettings = (settings: unknown): boolean =>
  workspaceKindOf(settings) === "kb" ||
  (settings as { knowledge?: { private?: unknown } } | null | undefined)?.knowledge?.private === true;

const fresh = (hit: { at: number; value: boolean } | undefined) => (hit && Date.now() - hit.at < TTL_MS ? hit.value : null);

/** Unknown slugs are not private — the route itself answers 404 for them */
export async function isPrivateWorkspaceSlug(db: Db, slug: string): Promise<boolean> {
  const cached = fresh(bySlug.get(slug));
  if (cached !== null) return cached;
  const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
  const value = isPrivateSettings(ws?.settings);
  bySlug.set(slug, { at: Date.now(), value });
  if (bySlug.size > 2000) bySlug.clear();
  return value;
}

export async function isPrivateWorkspaceId(db: Db, id: string): Promise<boolean> {
  const cached = fresh(byId.get(id));
  if (cached !== null) return cached;
  const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, id)).limit(1);
  const value = isPrivateSettings(ws?.settings);
  byId.set(id, { at: Date.now(), value });
  if (byId.size > 2000) byId.clear();
  return value;
}

/** After a settings change (and in tests) */
export function invalidateWorkspacePrivacy(): void {
  bySlug.clear();
  byId.clear();
}

/**
 * Public surfaces that serve a workspace's published content to anyone: the delivery plane, the hosted
 * chat page, the Flow pages. The workspace is the `ws` query parameter (default workspace when absent).
 * /delivery/assets/:id has no workspace in its address and checks the asset's own workspace.
 *
 * Left out on purpose: the chat endpoints a widget calls (/delivery/chat*, /chat-frame, /chatbot.js).
 * A widget key pins its own workspace and may carry a scope that opens a private workspace to it — only
 * the edition that owns those routes can tell, so it enforces privacy there. A build without the edition
 * has no such routes.
 */
const PUBLIC_SURFACE = /^\/(delivery|chat|flow|flow-assets)(\/|$)/;
const WIDGET_CHAT = /^\/delivery\/chat(\/|$)/;

export function publicSurfaceWorkspace(url: string): string | null {
  const q = url.indexOf("?");
  const path = q === -1 ? url : url.slice(0, q);
  if (!PUBLIC_SURFACE.test(path) || WIDGET_CHAT.test(path)) return null;
  const ws = q === -1 ? null : new URLSearchParams(url.slice(q + 1)).get("ws");
  return ws || "default";
}
