/**
 * A ceiling on the number of accounts (61-IMPL) — `PRINA_MAX_USERS`, set by whoever hosts the install
 * (a hosted plan with one account). Unset = no ceiling, as on every self-hosted install.
 *
 * Only growth is refused: an install already above the ceiling keeps its accounts; it cannot add
 * another or bring a deactivated one back. Deactivated accounts do not take a seat.
 */
import { count, eq } from "drizzle-orm";
import { users } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";
import { AppError } from "../../lib/errors.js";

/** The ceiling, or null when there is none. Read from the environment on each call (a plan change restarts the machine). */
export function maxUsers(): number | null {
  const raw = process.env.PRINA_MAX_USERS;
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

type Queryable = Pick<Db, "select">;

export async function activeUserCount(db: Queryable): Promise<number> {
  const [row] = await db.select({ n: count() }).from(users).where(eq(users.isActive, true));
  return Number(row?.n ?? 0);
}

/** Refuse when one more active account would exceed the ceiling */
export async function assertUserSeat(db: Queryable): Promise<void> {
  const max = maxUsers();
  if (max === null) return;
  const used = await activeUserCount(db);
  if (used >= max) {
    throw new AppError(
      "USER_LIMIT",
      max === 1 ? "This plan includes one account — upgrade to add more people" : `This plan includes ${max} accounts — upgrade to add more people`,
      409,
      { max, used },
    );
  }
}

/** What the Users screen shows next to its list */
export async function userSeats(db: Queryable): Promise<{ max: number | null; used: number }> {
  return { max: maxUsers(), used: await activeUserCount(db) };
}
