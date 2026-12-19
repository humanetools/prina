/**
 * Tokens that MCP clients got by signing in (67-IMPL-mcp-sign-in-connections).
 *
 * Every OAuth sign-in of an MCP client leaves a token behind, and a client that reconnects signs in again
 * (some register as a brand-new client each time), so these rows pile up. They are connections, not
 * credentials a person manages: the console lists them apart, and one left unused is closed by itself —
 * the client then gets 401 on its next call and signs in again.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { runExclusive } from "../../db/exclusive.js";

/** A sign-in token unused for this long is revoked */
export const SIGN_IN_TOKEN_IDLE_DAYS = 30;

/** `oauth-<client slug>-<6 hex>` — the name exchangeCode gives */
const SIGN_IN_NAME = /^oauth-([a-z0-9_-]+)-[0-9a-f]{6}$/;

/**
 * Was this token issued by an MCP sign-in? New rows say so (`issuedVia`). A row from before the column is
 * told by its name and by carrying neither scopes nor grants — what a person issues from the console has one.
 */
export function isSignInToken(row: { issuedVia?: string | null; name: string; scopes?: unknown; grants?: unknown }): boolean {
  if (row.issuedVia) return row.issuedVia === "oauth";
  return SIGN_IN_NAME.test(row.name) && row.scopes == null && row.grants == null;
}

/** The client's name as it registered, from the token name (`oauth-claude-code-3bb0e2` → `claude-code`) */
export function signInClientLabel(name: string): string {
  return SIGN_IN_NAME.exec(name)?.[1] ?? name;
}

export interface SweepResult {
  /** rows from before the column that were classified */
  classified: number;
  /** sign-in tokens revoked for being unused */
  revoked: number;
}

/**
 * Fills in `issued_via` on rows from before the column (the audit log says which ones a sign-in made; the
 * name rule covers rows whose audit record is gone), then revokes sign-in tokens unused for `idleDays`.
 * Tokens a person issued are never touched.
 */
export async function sweepSignInTokens(db: Db, opts: { now?: Date; idleDays?: number; onlyWorkspaceId?: string } = {}): Promise<SweepResult> {
  const now = opts.now ?? new Date();
  const idleDays = opts.idleDays ?? SIGN_IN_TOKEN_IDLE_DAYS;
  const ws = opts.onlyWorkspaceId ? sql`AND t.workspace_id = ${opts.onlyWorkspaceId}` : sql``;
  const classified = await db.execute(sql`
    UPDATE mcp_tokens t
    SET issued_via = CASE
      WHEN EXISTS (
        SELECT 1 FROM audit_log a
        WHERE a.action = 'mcp_token.create' AND a.resource_id = t.id::text AND a.payload->>'via' = 'oauth'
      ) OR (t.name ~ '^oauth-[a-z0-9_-]+-[0-9a-f]{6}$' AND t.scopes IS NULL AND t.grants IS NULL)
      THEN 'oauth' ELSE 'console' END
    WHERE t.issued_via IS NULL ${ws}
    RETURNING t.id`);
  const cutoff = new Date(now.getTime() - idleDays * 86_400_000);
  const revoked = await db.execute(sql`
    UPDATE mcp_tokens t
    SET revoked_at = ${now}
    WHERE t.issued_via = 'oauth' AND t.revoked_at IS NULL AND COALESCE(t.last_used_at, t.created_at) < ${cutoff} ${ws}
    RETURNING t.id, t.workspace_id, t.name`);
  for (const row of revoked.rows as Array<{ id: string; workspace_id: string; name: string }>) {
    await db.execute(sql`
      INSERT INTO audit_log (workspace_id, actor_type, actor_id, actor_label, action, resource_type, resource_id, payload)
      VALUES (${row.workspace_id}, 'system', NULL, 'idle sign-in sweep', 'mcp_token.revoke', 'mcp_token', ${row.id},
              ${JSON.stringify({ name: row.name, reason: "idle", idleDays })}::jsonb)`);
  }
  return { classified: classified.rows.length, revoked: revoked.rows.length };
}

/** Four times a day, on one instance at a time (65-IMPL). The first round runs shortly after start. */
export function startSignInTokenSweeper(db: Db, intervalMs = 6 * 3_600_000): () => void {
  const round = () =>
    void runExclusive(db, "mcp-sign-in-sweep", async () => void (await sweepSignInTokens(db))).catch(() => {
      /* a failed round retries on the next one */
    });
  const first = setTimeout(round, 120_000);
  const timer = setInterval(round, intervalMs);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
