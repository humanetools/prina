/**
 * Knowledge surface (57-IMPL) — the questions asked of it.
 *
 * One row per `retrieve` call that carried a question: what was asked, by which token and scope, how much
 * evidence came back, and — when the answering side reports it — whether that was enough to answer.
 * The table lives in core, the feature in EE (same split as asset protection): an OSS build never writes it.
 */
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { workspaces } from "./identity.js";

export const knowledgeQueries = pgTable(
  "knowledge_queries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** name of the delivery token that asked (kept as text: the log outlives the token) */
    tokenName: text("token_name"),
    question: text("question").notNull(),
    /** lower-cased, whitespace-collapsed question — what the admin list groups by */
    questionKey: text("question_key").notNull(),
    /** the token's scope and the call's, as given */
    scope: jsonb("scope").$type<{ token: string[] | null; call: string[] | null }>(),
    evidenceCount: integer("evidence_count").default(0).notNull(),
    /** matches left out because they are replaced, expired or not valid yet */
    notCurrent: integer("not_current").default(0).notNull(),
    /** ids of the first entries handed out */
    entryIds: jsonb("entry_ids").$type<string[]>(),
    /** reported by the answering side: answered | unanswered */
    outcome: text("outcome"),
    note: text("note"),
    /**
     * What the answer looked up outside the knowledge (63-IMPL): which connector and tool, a reference to
     * what was read (address, path, commit — never the content), and when. Null when nothing outside was used.
     */
    external: jsonb("external").$type<Array<{ connector: string; tool: string; ref: string; at: string }>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("knowledge_queries_ws_created_idx").on(t.workspaceId, t.createdAt)],
);

/** How one tool of a connector may be used — set by an administrator, never taken from the server */
export interface ConnectorToolRule {
  /** read = usable while answering · act = only proposed to a person, never run by the model · off = not used */
  kind: "read" | "act" | "off";
  /** arguments the caller cannot change (e.g. the repository owner) */
  fixed?: Record<string, unknown>;
  /** arguments limited to a list of values (e.g. which repositories) */
  allow?: Record<string, string[]>;
}

/** A tool as the server described it the last time the connector was checked */
export interface ConnectorSeenTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** the server's own hint — a suggestion for the administrator, not a rule */
  readOnlyHint?: boolean;
}

/**
 * Knowledge connectors (63-IMPL P2) — remote MCP servers a knowledge workspace may look things up in.
 *
 * What the answering model may call is decided here, by an administrator: each tool is `read`, `act` or
 * `off` (unlisted = off), arguments can be pinned or limited, and `readScopes` names which readers may use
 * the read tools at all — empty means nobody. Credentials are kept sealed (`secret`) and are never returned.
 * The table lives in core, the feature in EE.
 */
export const knowledgeConnectors = pgTable(
  "knowledge_connectors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** short name used in tool names and permissions: lowercase letters, digits, underscore */
    name: text("name").notNull(),
    label: text("label"),
    url: text("url").notNull(),
    /** auto (try streamable HTTP, then SSE) | http | sse */
    transport: text("transport").default("auto").notNull(),
    /** none | headers | oauth */
    authKind: text("auth_kind").default("none").notNull(),
    /** sealed JSON — request headers, or the OAuth client secret and tokens */
    secret: text("secret"),
    /** OAuth settings that are not secret: client id, scopes, discovered endpoints, who connected and when */
    oauth: jsonb("oauth").$type<Record<string, unknown>>(),
    tools: jsonb("tools").$type<Record<string, ConnectorToolRule>>().default({}).notNull(),
    seenTools: jsonb("seen_tools").$type<ConnectorSeenTool[]>(),
    /** knowledge scope specs (`<taxonomy>:<path>`) whose readers may use the read tools; "*" = every reader */
    readScopes: jsonb("read_scopes").$type<string[]>().default([]).notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("knowledge_connectors_ws_name_uq").on(t.workspaceId, t.name)],
);
