/**
 * Visitor sign-in (81-IMPL) — people who visit a site built on Prina sign in there with their own
 * account at a provider (Google). The tables are part of the core schema (every edition migrates the
 * same database); the code that reads them lives in the commercial edition and runs on Prina Cloud only.
 *
 * Who signed in is content: members and their sign-ins are entries of two record types of the workspace
 * (never published, never read by a public surface). What is kept here is the machinery around them —
 * the workspace's setup and the sessions handed to the site.
 */
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { entries } from "./content.js";
import { workspaces } from "./identity.js";

/** One row per workspace that has ever been set up */
export const siteAuthSettings = pgTable("site_auth_settings", {
  workspaceId: uuid("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").default(false).notNull(),
  /** The site owner's own OAuth client at Google */
  googleClientId: text("google_client_id"),
  /** Its secret, sealed with PRINA_SECRET_KEY (lib/secret-box) — never stored in the clear */
  googleSecretEnc: text("google_secret_enc"),
  /** Origins (scheme + host) a visitor may be sent back to, besides the workspace's site address */
  returnOrigins: jsonb("return_origins").$type<string[]>().default([]).notNull(),
  /** Member fields the site is told about, besides the ones every member has */
  memberFields: jsonb("member_fields").$type<string[]>().default([]).notNull(),
  /** How long a visitor stays signed in */
  sessionDays: integer("session_days").default(30).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A visitor's session. It starts as a one-time code carried to the site through the browser and becomes
 * a token when the site exchanges the code. Only hashes are stored: the table alone signs nobody in.
 */
export const siteSessions = pgTable(
  "site_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The member entry — deleting the member ends every session of theirs */
    memberEntryId: uuid("member_entry_id")
      .notNull()
      .references(() => entries.id, { onDelete: "cascade" }),
    /** sha256 of the one-time code; cleared when the code is exchanged */
    codeHash: text("code_hash"),
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
    /** When the site started the sign-in with a challenge, the exchange has to present what hashes to it */
    codeChallenge: text("code_challenge"),
    /** sha256 of the session token; null until the code is exchanged */
    tokenHash: text("token_hash"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("site_sessions_code_idx").on(t.codeHash),
    uniqueIndex("site_sessions_token_idx").on(t.tokenHash),
    index("site_sessions_member_idx").on(t.memberEntryId),
  ],
);
