/**
 * Knowledge surface (57-IMPL) — the questions asked of it.
 *
 * One row per `retrieve` call that carried a question: what was asked, by which token and scope, how much
 * evidence came back, and — when the answering side reports it — whether that was enough to answer.
 * The table lives in core, the feature in EE (same split as asset protection): an OSS build never writes it.
 */
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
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
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("knowledge_queries_ws_created_idx").on(t.workspaceId, t.createdAt)],
);
