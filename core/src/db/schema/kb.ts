/**
 * Knowledge base (82-IMPL) — what people put in, and what the system makes of it.
 *
 * A person adds a source (a file, pasted text, a correction, an answer to an open question). The system
 * reads it into statements — one or two sentences each, every one tied to the source it came from — and
 * into the things those statements are about (entities). Nothing here is edited in place: a correction is
 * a new statement that supersedes the old one, and removing a source takes everything read from it along.
 *
 * The tables are part of the core schema (every edition migrates the same database); the code that
 * fills and reads them lives in the commercial edition. An OSS build never writes them.
 */
import { boolean, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users, workspaces } from "./identity.js";

/** What reading a source produced — shown to the person who added it */
export interface KbReadResult {
  passages: number;
  statements: number;
  /** entities that did not exist before this source */
  newEntities: number;
  /** statements another source already made */
  same: number;
  /** older statements this source superseded */
  superseded: number;
  conflicts: number;
  /** statements the model offered whose quote is not in the source — dropped */
  dropped: number;
  /** questions the text raises and does not answer */
  questions: string[];
  ms: number;
}

/**
 * One thing a person put in. The row is also the reading queue: `state`, `attempts`, `nextAttemptAt`.
 * Removing a source clears its text and title and keeps the row — who added it and who took it out.
 */
export const kbSources = pgTable(
  "kb_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** the number people see and cite (S12) — counts up within the workspace and is never reused */
    no: integer("no").notNull(),
    /** file | text | correction | answer */
    kind: text("kind").notNull(),
    /** how much weight it carries (86-IMPL): policy · system · person · internal · external · ai · minutes · conversation — `kind` is how it came in */
    authority: text("authority").default("internal").notNull(),
    title: text("title"),
    /** where the uploaded file is kept (storage key) — outside the media library, removed with the source */
    storageKey: text("storage_key"),
    /**
     * The file is an asset of the workspace's media library (91-IMPL): the source reads the asset's file and keeps
     * none of its own. No foreign key — the asset's deletion takes the source out through the asset hook.
     */
    assetId: uuid("asset_id"),
    /**
     * The file this text was picked out of (93-IMPL): the minutes of a meeting, kept in the media library. The source
     * is only what a person confirmed; the file itself is not read by it. No foreign key — the file may be deleted.
     */
    originAssetId: uuid("origin_asset_id"),
    /** what a record's lines are (94-IMPL): decision · fact · task, as the person confirmed them. Null for a document */
    notes: jsonb("notes").$type<Array<{ kind: "decision" | "fact" | "task"; text: string }>>(),
    filename: text("filename"),
    mime: text("mime"),
    /** the source as text; null until a file is converted, and again after removal */
    body: text("body"),
    /** sha256 of the normalized text (or of the file's bytes until it is converted) */
    contentHash: text("content_hash"),
    chars: integer("chars").default(0).notNull(),
    addedBy: text("added_by"),
    addedByLabel: text("added_by_label"),
    /** admin | mcp | api */
    addedVia: text("added_via").default("admin").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true }).defaultNow().notNull(),
    /** the date the material itself carries (YYYY-MM-DD); the day it was added when it carries none */
    asOf: text("as_of"),
    /** nobody wrote that date: it is the moment the source was put in — never a reason to call it the later one */
    asOfAuto: boolean("as_of_auto").default(false).notNull(),
    /** received → reading → read · unreadable (no way to turn it into text yet) · failed · removed */
    state: text("state").default("received").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
    error: text("error"),
    result: jsonb("result").$type<KbReadResult>(),
    /** tokens spent reading it (input + output, as the provider counted or as estimated) */
    tokens: integer("tokens").default(0).notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    /** unused — shipped in 1.0.20; dropped with the next minor (a patch only adds) */
    draft: jsonb("draft"),
    /** the open question this answers (kind = answer) */
    gapId: uuid("gap_id"),
    removedBy: text("removed_by"),
    removedByLabel: text("removed_by_label"),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [
    index("kb_sources_ws_added_idx").on(t.workspaceId, t.addedAt),
    index("kb_sources_queue_idx").on(t.state, t.nextAttemptAt),
    index("kb_sources_hash_idx").on(t.workspaceId, t.contentHash),
    uniqueIndex("kb_sources_no_idx").on(t.workspaceId, t.no),
  ],
);

/** A stretch of a source, cut along its headings. Some are kept whole on an entity's page (a procedure, a table, code). */
export const kbPassages = pgTable(
  "kb_passages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => kbSources.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** the headings above it, outermost first, joined with " › " */
    heading: text("heading").default("").notNull(),
    body: text("body").notNull(),
    bodyNorm: text("body_norm").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("kb_passages_source_seq_idx").on(t.sourceId, t.seq),
    index("kb_passages_ws_idx").on(t.workspaceId),
    index("kb_passages_norm_trgm_idx").using("gin", sql`${t.bodyNorm} gin_trgm_ops`),
  ],
);

/** Something statements are about: a system, a person, a setting, a decision, a term. No fixed kinds. */
export const kbEntities = pgTable(
  "kb_entities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** the number people see and cite (E7) — counts up within the workspace and is never reused */
    no: integer("no").notNull(),
    name: text("name").notNull(),
    description: text("description").default("").notNull(),
    /** a loose tag the reader chose ("system", "person", …) — decides nothing */
    label: text("label"),
    /** the summary at the top of a long page, written from the statements; and what it was written from */
    summary: text("summary"),
    summaryKey: text("summary_key"),
    /** set when this entity was folded into another one — the row stays so the merge can be undone */
    mergedInto: uuid("merged_into"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("kb_entities_ws_idx").on(t.workspaceId, t.mergedInto), uniqueIndex("kb_entities_no_idx").on(t.workspaceId, t.no)],
);

/** Every name an entity goes by, the first one included */
export const kbEntityNames = pgTable(
  "kb_entity_names",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => kbEntities.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nameNorm: text("name_norm").notNull(),
    /** the source that brought the name; null when a person gave it */
    sourceId: uuid("source_id").references(() => kbSources.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("kb_entity_names_norm_idx").on(t.workspaceId, t.nameNorm),
    index("kb_entity_names_entity_idx").on(t.entityId),
    index("kb_entity_names_trgm_idx").using("gin", sql`${t.nameNorm} gin_trgm_ops`),
  ],
);

/** One statement: a sentence or two that one source makes */
export const kbStatements = pgTable(
  "kb_statements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** the number people see and cite (ST134) — counts up within the workspace and is never reused */
    no: integer("no").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => kbSources.id, { onDelete: "cascade" }),
    passageId: uuid("passage_id").references(() => kbPassages.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    bodyNorm: text("body_norm").notNull(),
    /** stated — the source says it in so many words (the quote is in it) · inferred — inferred from it */
    basis: text("basis").default("stated").notNull(),
    quote: text("quote"),
    /** how the first entity relates to the second, when the statement is about two */
    relation: text("relation"),
    /** a figure: what it is, on which basis, for which period */
    value: jsonb("value").$type<{ value: string; basis?: string; period?: string }>(),
    asOf: text("as_of"),
    /** the day from which it holds, when the source says it starts later (YYYY-MM-DD) — until then it waits */
    startsOn: text("starts_on"),
    /** misread — a person said the source does not say this; the statement no longer holds */
    void: text("void"),
    voidBy: text("void_by"),
    voidByLabel: text("void_by_label"),
    voidAt: timestamp("void_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("kb_statements_ws_idx").on(t.workspaceId),
    uniqueIndex("kb_statements_no_idx").on(t.workspaceId, t.no),
    index("kb_statements_source_idx").on(t.sourceId),
    index("kb_statements_norm_trgm_idx").using("gin", sql`${t.bodyNorm} gin_trgm_ops`),
  ],
);

/** Which entities a statement is about */
export const kbStatementEntities = pgTable(
  "kb_statement_entities",
  {
    statementId: uuid("statement_id")
      .notNull()
      .references(() => kbStatements.id, { onDelete: "cascade" }),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => kbEntities.id, { onDelete: "cascade" }),
    /** 0 = the subject, 1 = the object of a relation, 2+ = also mentioned */
    position: integer("position").default(0).notNull(),
  },
  (t) => [primaryKey({ columns: [t.statementId, t.entityId] }), index("kb_statement_entities_entity_idx").on(t.entityId)],
);

/** A line between two statements: one supersedes the other, says the same, or cannot hold together with it */
export const kbStatementLinks = pgTable(
  "kb_statement_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    fromId: uuid("from_id")
      .notNull()
      .references(() => kbStatements.id, { onDelete: "cascade" }),
    toId: uuid("to_id")
      .notNull()
      .references(() => kbStatements.id, { onDelete: "cascade" }),
    /** supersedes — `from` replaces `to` · same — both say one thing · conflicts — both cannot be true ·
     *  overrules — `from` weighs more than `to` (86-IMPL), which says otherwise · both — a person decided both are true */
    kind: text("kind").notNull(),
    /** "system", or the id of the person who drew it */
    by: text("by").default("system").notNull(),
    /** what the comparison found, apart from what follows from it: same · from_later · to_later · unclear */
    judged: text("judged"),
    /** …and why, in the comparer's words */
    why: text("why"),
    /** what decided the kind (authority.ts) */
    rule: text("rule"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("kb_statement_links_pair_idx").on(t.fromId, t.toId, t.kind), index("kb_statement_links_to_idx").on(t.toId, t.kind)],
);

/** Passages kept whole on an entity's page — a procedure, a table, code, a clause */
export const kbKept = pgTable(
  "kb_kept",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => kbSources.id, { onDelete: "cascade" }),
    passageId: uuid("passage_id").references(() => kbPassages.id, { onDelete: "cascade" }),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => kbEntities.id, { onDelete: "cascade" }),
    /** procedure | table | code | clause */
    kind: text("kind").notNull(),
    title: text("title").default("").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("kb_kept_entity_idx").on(t.entityId), index("kb_kept_source_idx").on(t.sourceId)],
);

/** Two entities that might be one thing — and what a person decided about them */
export const kbEntityPairs = pgTable(
  "kb_entity_pairs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** the lower id of the two */
    a: uuid("a")
      .notNull()
      .references(() => kbEntities.id, { onDelete: "cascade" }),
    b: uuid("b")
      .notNull()
      .references(() => kbEntities.id, { onDelete: "cascade" }),
    /** possible_duplicate | different | merged */
    state: text("state").default("possible_duplicate").notNull(),
    score: real("score").default(0).notNull(),
    /** merged: which entity went into which, and what moved — enough to undo it */
    moved: jsonb("moved").$type<{ from: string; into: string; names: string[]; statements: string[]; both?: string[]; kept: string[] }>(),
    decidedBy: text("decided_by"),
    decidedByLabel: text("decided_by_label"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("kb_entity_pairs_pair_idx").on(t.a, t.b), index("kb_entity_pairs_ws_idx").on(t.workspaceId, t.state)],
);

/** "The source does not say this" — remembered so the same reading does not come back */
export const kbSuppressed = pgTable(
  "kb_suppressed",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sourceHash: text("source_hash").notNull(),
    bodyNorm: text("body_norm").notNull(),
    by: text("by"),
    byLabel: text("by_label"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("kb_suppressed_idx").on(t.workspaceId, t.sourceHash)],
);

/**
 * What a person decided about two statements that could not both be true. Kept by what the two say (not by
 * their ids): when either source is read again its statements are new rows, and the decision still stands.
 */
export const kbDecisions = pgTable(
  "kb_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** sha256 of the two normalized texts, in order */
    pairKey: text("pair_key").notNull(),
    /** sha256 of the normalized text that holds; null = both are true; "disputed" = what the comparison made of it was sent back, undecided */
    winnerKey: text("winner_key"),
    /** the person's reason, when they gave one */
    why: text("why"),
    by: text("by"),
    byLabel: text("by_label"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("kb_decisions_pair_idx").on(t.workspaceId, t.pairKey)],
);

/** Which sources a person has opened — one not opened yet is marked New in their list */
export const kbSourceViews = pgTable(
  "kb_source_views",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => kbSources.id, { onDelete: "cascade" }),
    seenAt: timestamp("seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.sourceId] })],
);

/** A question the knowledge could not answer */
export const kbGaps = pgTable(
  "kb_gaps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    question: text("question").notNull(),
    questionKey: text("question_key").notNull(),
    /** what the answerer said was missing */
    missing: text("missing"),
    asked: integer("asked").default(1).notNull(),
    firstAt: timestamp("first_at", { withTimezone: true }).defaultNow().notNull(),
    lastAt: timestamp("last_at", { withTimezone: true }).defaultNow().notNull(),
    /** open | filled */
    state: text("state").default("open").notNull(),
    filledBy: uuid("filled_by").references(() => kbSources.id, { onDelete: "set null" }),
    filledAt: timestamp("filled_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("kb_gaps_key_idx").on(t.workspaceId, t.questionKey), index("kb_gaps_state_idx").on(t.workspaceId, t.state, t.lastAt)],
);

/** One question asked of the knowledge base, and how it went */
export const kbQuestions = pgTable(
  "kb_questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    askedBy: text("asked_by"),
    askedByLabel: text("asked_by_label"),
    via: text("via").default("admin").notNull(),
    question: text("question").notNull(),
    answer: text("answer"),
    answered: boolean("answered").default(false).notNull(),
    /** the statements and passages the answer rests on */
    cited: jsonb("cited").$type<Array<{ marker: string; statementId?: string; passageId?: string; sourceId: string }>>(),
    steps: jsonb("steps").$type<Array<{ tool: string; target: string; ok: boolean; ms: number }>>(),
    ms: integer("ms").default(0).notNull(),
    tokens: integer("tokens").default(0).notNull(),
    limited: boolean("limited").default(false).notNull(),
    helpful: boolean("helpful"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("kb_questions_ws_created_idx").on(t.workspaceId, t.createdAt)],
);

/** Tokens spent on reading and answering, a row per workspace and day — what the daily budget is checked against */
export const kbSpend = pgTable(
  "kb_spend",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** YYYY-MM-DD (UTC) */
    day: text("day").notNull(),
    readTokens: integer("read_tokens").default(0).notNull(),
    askTokens: integer("ask_tokens").default(0).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.day] })],
);

/**
 * The last number given out, per workspace and kind (source · entity · statement). Numbers are what people
 * see and cite — S12, E7, ST134 — so they count up from 1 in each knowledge base and are never reused.
 */
export const kbCounters = pgTable(
  "kb_counters",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    last: integer("last").default(0).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.kind] })],
);

/** x, y of the top left corner, width, height */
export type KbMapBox = [number, number, number, number];

/**
 * The map of a knowledge base (89-IMPL): statements that belong together share an area, and an area keeps
 * its place — so any part of the picture can be fetched on its own, and what is added later moves nothing.
 */
export const kbMapAreas = pgTable(
  "kb_map_areas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text("title").default("").notNull(),
    /** its place in each layout; the network one is the square around its circle */
    flow: jsonb("flow").$type<KbMapBox>().notNull(),
    network: jsonb("network").$type<KbMapBox>().notNull(),
    tree: jsonb("tree").$type<KbMapBox>().notNull(),
    /** height its cards were estimated to take in the flow layout — the box has room beyond it */
    used: integer("used").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("kb_map_areas_ws_idx").on(t.workspaceId)],
);

/** The one area a statement stands in */
export const kbMapMembers = pgTable(
  "kb_map_members",
  {
    statementId: uuid("statement_id")
      .primaryKey()
      .references(() => kbStatements.id, { onDelete: "cascade" }),
    areaId: uuid("area_id")
      .notNull()
      .references(() => kbMapAreas.id, { onDelete: "cascade" }),
  },
  (t) => [index("kb_map_members_area_idx").on(t.areaId)],
);

/** One input of an operation, as its system's description gives it */
export interface KbOperationParam {
  name: string;
  in: "path" | "query";
  required: boolean;
  type: string;
  description: string;
  options?: string[];
}

/**
 * A connected system (90-IMPL): somewhere the knowledge base asks when a question needs what only that system
 * knows. Its description is a source like any other (`system` authority) — what it means is read from that
 * source; how it is called stands here and in kb_operations. Its data is not kept.
 */
export const kbSystems = pgTable(
  "kb_systems",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => kbSources.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    baseUrl: text("base_url").notNull(),
    specUrl: text("spec_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("kb_systems_source_idx").on(t.sourceId), index("kb_systems_ws_idx").on(t.workspaceId)],
);

/** Something a connected system can be asked (or, later, told) */
export const kbOperations = pgTable(
  "kb_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    systemId: uuid("system_id")
      .notNull()
      .references(() => kbSystems.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    /** what its operations are grouped by: the path without its parameters */
    topic: text("topic").default("").notNull(),
    summary: text("summary").default("").notNull(),
    params: jsonb("params").$type<KbOperationParam[]>().default([]).notNull(),
    /** the fields it gives back, as far as the description says */
    returns: text("returns").default("").notNull(),
    /** it changes something in the system */
    writes: boolean("writes").default(false).notNull(),
    /** the description asks for no credentials */
    open: boolean("open").default(true).notNull(),
    enabled: boolean("enabled").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("kb_operations_name_idx").on(t.systemId, t.name), index("kb_operations_ws_idx").on(t.workspaceId, t.enabled)],
);
