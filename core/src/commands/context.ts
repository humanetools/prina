/**
 * Command context (T1.4) — execution environment shared by UI (REST) and MCP.
 * Permission hook and transition guard implementations are injected in Phase 2 (default: allow all).
 */
import type { EventEmitter } from "node:events";
import type { ActorType } from "@prina/shared";
import type { Db } from "../db/client.js";
import type { FieldTypeRegistry } from "../content/field-types/registry.js";
import type { SchemaCache } from "../content/schema-compiler.js";
import type { StorageServices } from "../storage/index.js";

export interface Actor {
  type: ActorType;
  /** human=user id, ai=MCP client identifier (e.g. mcp:ops-01) */
  id?: string;
  label?: string;
  /** Role bindings for ai actors — filled by MCP token↔role mapping (T6.1) */
  roleIds?: string[];
  /**
   * Explicit permission rows for ai actors (REST access tokens, 20-IMPL) — when present they
   * replace role lookup: the token's grants are its rights.
   */
  permissions?: Array<{ action: string; subject: string; fields: string[] | null; locales: string[] | null }>;
  /**
   * What an ai actor may do with the entries of form types (76-IMPL): absent = nothing. Set only from a
   * token issued with the `forms` scope or grant — being allowed "content" does not reach what visitors sent.
   */
  forms?: { level: "read" | "edit"; types?: string[] };
}

/** Permission requirement declared by a command (T2.2): type×CRUD×field×locale */
export interface PermissionRequest {
  /** A PermissionAction value or an extension string */
  action: string;
  /** contentSubject(uid) or a SystemSubject value */
  subject: string;
  locale?: string;
  /** Fields targeted by the write — used for field-level save denial */
  fields?: string[];
}

export interface CommandMeta {
  name: string;
  resource: string;
  permission: PermissionRequest | null;
}

/** Permission hook signature — replaced by the RBAC implementation in Phase 2 (T2.2) */
export type AuthorizeHook = (
  command: CommandMeta,
  input: unknown,
  ctx: CommandCtx,
) => Promise<void>;

/** Workflow transition guard hook — replaced by the implementation in Phase 2 (T2.3) */
export type TransitionGuardHook = (
  args: { typeUid: string; from: string; to: string },
  ctx: CommandCtx,
) => Promise<void>;

/**
 * Entry lifecycle event handed to the edition hook (EE chatbot knowledge derivation, C0).
 * "updated" fires when changes to a published entry go live (re-publish, 78-IMPL) — saves are not a lifecycle event here.
 */
export interface EntryEvent {
  kind: "published" | "unpublished" | "updated" | "deleted";
  entryId: string;
  workspaceId: string;
  typeUid: string;
  locale?: string;
  /** "deleted" only: was the entry live when it went? A draft that is deleted never showed anywhere (70-IMPL). */
  wasPublished?: boolean;
}

/**
 * Edition entry-event hook — receives the caller's db handle so any queue write joins the
 * command transaction (and rolls back with it). Implementations must be DML-only and use
 * read-only capability probes (no DDL inside a caller's transaction — CI-CD §6-2).
 */
export type EntryEventHook = (ev: EntryEvent, db: Db) => Promise<void>;

export interface Services {
  registry: FieldTypeRegistry;
  schemas: SchemaCache;
  authorize: AuthorizeHook;
  transitionGuard: TransitionGuardHook;
  /** Storage adapter + imgproxy signer (T4.1/T4.2) */
  storage: StorageServices;
  /** Internal event bus — 'content-types-changed'(workspaceId) → MCP listChanged (T6.2) */
  events: EventEmitter;
  /** BYOK LLM caller (T7.3) — if not injected, created from instance settings; feature disabled without either */
  llm?: import("../modules/ai/llm.js").LlmCaller;
  /** BYOK tool-calling caller (06-IMPL-ai-assistant) — same injection pattern as llm */
  llmTools?: import("../modules/ai/llm-tools.js").LlmToolCaller;
  /** Extra assistant tools contributed by the edition (EE: roles/workflow) — empty in OSS */
  assistantTools?: import("../modules/ai/assistant-tools.js").AssistantTool[];
  /** Entry lifecycle fan-out (EE chatbot knowledge derivation) — absent in OSS */
  onEntryEvent?: EntryEventHook;
  /** Protected-asset enforcement (46-IMPL) — absent in OSS, where assets.protection is never set */
  assetProtection?: AssetProtectionHook;
  /** 91-IMPL: an edition that makes something of assets (a knowledge base reading files) hears what happens to them */
  assetEvents?: AssetEventsHook;
  /** Workflow of new workspaces (48-IMPL) — the edition's preset (EE 4-state), absent = core 2-state */
  workflowPreset?: import("../ee-loader.js").WorkflowPreset;
  /**
   * 50-IMPL: can people sign in without a password here (single sign-on with a usable connection)?
   * Absent in OSS — an account then always needs a password.
   */
  ssoSignInReady?: (db: import("../db/client.js").Db) => Promise<boolean>;
  /** 57-IMPL: knowledge-surface tools for a delivery MCP session — undefined in OSS */
  knowledgeMcpTools?: import("../ee-loader.js").EeModule["knowledgeMcpTools"];
  /** 59-IMPL: the edition's management-plane MCP tools and OpenAPI declarations — undefined in OSS */
  managementMcpTools?: import("../ee-loader.js").EeModule["managementMcpTools"];
  openApiOps?: import("../ee-loader.js").EeModule["openApiOps"];
}

/** URL set of an asset as one actor may see it on the admin surface */
export interface AssetAdminView {
  renditions: Record<string, string> | null;
  downloadUrl: string;
  attachmentUrl: string;
  /** true when this actor may fetch the original */
  originalAllowed: boolean;
  /** true when that is granted by the network the request came from, not by a permission (46-IMPL G6) */
  safeZone?: boolean;
}

/**
 * 46-IMPL — the two places an original leaves the system ask this hook first.
 * Both answer "not my concern" (null / false) for unprotected assets, so core keeps its usual behaviour.
 */
export interface AssetProtectionHook {
  adminView(
    ctx: CommandCtx,
    asset: typeof import("../db/schema/index.js").assets.$inferSelect,
  ): Promise<AssetAdminView | null>;
  /** Answers the public delivery request itself; false = unprotected, core serves it */
  deliver(
    deps: { db: Db; storage: StorageServices },
    asset: typeof import("../db/schema/index.js").assets.$inferSelect,
    reply: import("fastify").FastifyReply,
  ): Promise<boolean>;
}

/**
 * 91-IMPL — what happens to an asset, said to the edition inside the command that does it: a refusal (a throw)
 * undoes the change. Absent, or not this workspace's concern, nothing happens.
 */
export interface AssetEventsHook {
  /** the asset's taxonomy nodes were set — `before` and `after` are all of them, as `<taxonomyUid>` + node slug */
  taxonomiesSet(
    ctx: CommandCtx,
    asset: typeof import("../db/schema/index.js").assets.$inferSelect,
    change: { before: Array<{ taxonomy: string; slug: string; nodeId: string }>; after: Array<{ taxonomy: string; slug: string; nodeId: string }> },
  ): Promise<void>;
  /** another file took the asset's place — `asset` is as it is now */
  fileReplaced(ctx: CommandCtx, asset: typeof import("../db/schema/index.js").assets.$inferSelect): Promise<void>;
  /** the asset is about to be deleted */
  deleted(ctx: CommandCtx, asset: typeof import("../db/schema/index.js").assets.$inferSelect): Promise<void>;
}

export interface CommandCtx {
  db: Db;
  workspaceId: string;
  actor: Actor;
  services: Services;
  /** Where an HTTP request really came from (http/client-ip.ts) — absent for MCP, jobs and tests */
  clientIp?: string | null;
  /** Aborted when the HTTP caller goes away (closed tab, cancelled request, proxy timeout) — long commands stop and save nothing */
  signal?: AbortSignal;
}

export const allowAllAuthorize: AuthorizeHook = async () => {};
export const allowAllTransitionGuard: TransitionGuardHook = async () => {};

/**
 * Fire the edition entry-event hook — no-op without EE. Failures are logged and swallowed:
 * an EE hook must never break the core command that triggered it.
 */
export async function emitEntryEvent(ctx: CommandCtx, ev: EntryEvent): Promise<void> {
  if (!ctx.services.onEntryEvent) return;
  try {
    await ctx.services.onEntryEvent(ev, ctx.db);
  } catch (err) {
    console.error(`[entry-event] ${ev.kind} hook failed for entry ${ev.entryId}:`, err);
  }
}
