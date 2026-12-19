/**
 * A ceiling on submissions per calendar month, across every form of the install (76-IMPL) —
 * `PRINA_MAX_FORM_SUBMISSIONS`, set by whoever hosts the install (a hosted plan). Unset = no ceiling,
 * as on every self-hosted install. A form's own daily number (its settings) applies besides it.
 *
 * The public plane writes here, and what it writes fills the database: a hosted free project without
 * a ceiling would be a place to park data.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";

/** The ceiling, or null when there is none. Read on each call (a plan change restarts the machine). */
export function maxFormSubmissionsPerMonth(): number | null {
  const raw = process.env.PRINA_MAX_FORM_SUBMISSIONS;
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Entries of form types created since the first of the month (the server's), in every workspace of the install */
export async function formSubmissionsThisMonth(db: Db): Promise<number> {
  const res = await db.execute(sql`
    SELECT count(*)::int AS n
    FROM entries e JOIN content_types ct ON ct.id = e.content_type_id
    WHERE ct.is_form AND e.created_at >= date_trunc('month', now())
      -- a record type the system writes (81-IMPL: members, sign-ins) holds no submissions
      AND coalesce(ct.options->'form'->>'closed', 'false') <> 'true'`);
  return Number((res.rows[0] as { n?: number } | undefined)?.n ?? 0);
}
