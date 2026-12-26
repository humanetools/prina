/**
 * EE dynamic loader (IMPL-ee-boundary) — the only core→ee reference is this file's single non-literal import.
 *
 * OSS build = `src/ee` physically removed. So core cannot statically import ee (§0.3);
 * this loader only imports it dynamically after checking the file exists. tsc does not
 * follow non-literal paths, so type checking passes even in trees without ee.
 * (.ts candidate is for vitest/tsx source execution — in compiled output .js matches first)
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Db } from "./db/client.js";
import type { EntryEventHook, Services, TransitionGuardHook } from "./commands/context.js";
import type { AppEnv } from "./app.js";

/** bootstrap workflow seed preset — core default is 2-state (draft↔published), ee provides 4-state */
export interface WorkflowPreset {
  states: string[];
  transitions: Array<[string, string]>;
}

export interface EeRegisterCtx {
  app: FastifyInstance;
  db: Db;
  services: Services;
  env: AppEnv;
}

export interface EeModule {
  /** T2.3 transition guard implementation — allowAll when not provided (OSS) */
  transitionGuard?: TransitionGuardHook;
  /** Whitelabel (T8.5) — injects branding into admin index.html. Original served when not provided */
  transformIndexHtml?: (html: string, env: AppEnv) => string;
  /** Submit/approve workflow seed (4-state) — core 2-state when not provided */
  workflowPreset?: WorkflowPreset;
  /** Called right after core route registration — EE route/command registration point */
  register?: (ctx: EeRegisterCtx) => void;
  /** Assistant tools this edition adds (06-IMPL-ai-assistant P2 — roles/workflow) */
  assistantTools?: () => import("./modules/ai/assistant-tools.js").AssistantTool[];
  /** Entry lifecycle fan-out (10-IMPL-chatbot C0) — core awaits it but swallows errors */
  onEntryEvent?: EntryEventHook;
  /** 46-IMPL: protected-asset enforcement (original access control, watermarked derivatives) */
  assetProtection?: import("./commands/context.js").AssetProtectionHook;
  /** 91-IMPL: what happens to assets, for an edition that makes something of them (knowledge base sources) */
  assetEvents?: import("./commands/context.js").AssetEventsHook;
  /**
   * 49-IMPL: asked after a password was verified — an edition that enforces single sign-on answers
   * with the reason this account may not sign in with a password; null lets it through.
   */
  passwordLoginGuard?: (db: Db, user: { id: string; isInstanceAdmin: boolean }) => Promise<string | null>;
  /** 50-IMPL: true when single sign-on has a usable connection — accounts may then be made without a password */
  ssoSignInReady?: (db: Db) => Promise<boolean>;
  /**
   * 57-IMPL: tools of the knowledge surface for a delivery-plane MCP session — scope-aware reads
   * (retrieve / traverse / path). A private workspace's delivery tokens get these and nothing else.
   */
  knowledgeMcpTools?: (deps: {
    db: Db;
    services: import("./commands/context.js").Services;
    workspace: { id: string; slug: string; settings: Record<string, unknown> };
    token: { name: string; localeScope: string | null; knowledgeScope: string[] | null };
  }) => Promise<Array<{ tool: { name: string; description: string; inputSchema: Record<string, unknown> }; handler: (args: Record<string, unknown>) => Promise<unknown> }>>;
  /**
   * 59-IMPL: management-plane MCP tools of the edition — running the knowledge surface and the chatbot
   * (settings, health, questions, graph, overlays, widget keys …). Each runs a command as the session's actor.
   */
  managementMcpTools?: (deps: {
    db: Db;
    services: import("./commands/context.js").Services;
    ctx: import("./commands/context.js").CommandCtx;
  }) => Promise<Array<{ tool: { name: string; description: string; inputSchema: Record<string, unknown> }; handler: (args: Record<string, unknown>) => Promise<unknown> }>>;
  /** 59-IMPL: OpenAPI declarations of the edition's token-reachable routes */
  openApiOps?: () => import("./http/openapi/types.js").OpDecl[];
  /**
   * 75-IMPL: what the edition adds to GET /delivery/site.js — the one script a site built on Prina loads on
   * every page (e.g. the chat launcher when the chatbot is installed on that site). "" = nothing to add.
   * `origin` is where this project is reached from the browser.
   */
  siteScript?: (deps: { db: Db; origin: string; workspace: string }) => Promise<string>;
  /** 11-IMPL: the active embedding provider switched — re-derive EE knowledge vectors */
  onEmbeddingProviderSwitch?: (db: Db) => Promise<void>;
}

export async function loadEe(): Promise<EeModule | null> {
  // Run a source tree that still holds src/ee as OSS — local verification against an OSS install
  // (hik-local, 2026-11-02). Images never set this: OSS images have no src/ee at all.
  if (process.env.PRINA_EDITION === "oss") return null;
  for (const candidate of ["./ee/index.js", "./ee/index.ts"]) {
    const p = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(p)) {
      const mod = (await import(pathToFileURL(p).href)) as { eeModule: EeModule };
      return mod.eeModule;
    }
  }
  return null;
}
