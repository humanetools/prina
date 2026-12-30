/**
 * One instance at a time (65-IMPL-multi-instance-safety).
 *
 * Periodic work runs inside every instance of the core. `runExclusive` lets only one of them run a given
 * piece of work at a time, with a lease kept in `instance_settings` (key `worker-lease:<name>`):
 *
 * - taking the lease is one statement, and only one instance's statement wins;
 * - while the work runs, the holder renews the lease; when it ends, the holder gives it back;
 * - a holder that died keeps nothing — its lease runs out after `ttlMs` and the next instance takes it.
 *
 * A lease row rather than a Postgres advisory lock on purpose: an advisory lock needs a connection (or an
 * open transaction) held for as long as the work runs, which takes a connection from the pool per worker
 * and does not survive a pooler or an idle-in-transaction timeout. Time is always the database's `now()`,
 * so the instances' clocks do not matter.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

/** This process, as lease holder */
const HOLDER = randomUUID();

const DEFAULT_TTL_MS = 120_000;

export interface ExclusiveOptions {
  /** How long a lease lasts without renewal — the time after which a dead holder's work is taken over */
  ttlMs?: number;
  /** Lease holder id — a test passes its own to act as another instance */
  holder?: string;
}

const keyOf = (name: string): string => `worker-lease:${name}`;

/** Runs `fn` unless another instance holds the lease for `name`. Returns whether it ran. */
export async function runExclusive(db: Db, name: string, fn: () => Promise<void>, opts: ExclusiveOptions = {}): Promise<boolean> {
  const key = keyOf(name);
  const holder = opts.holder ?? HOLDER;
  const ttlSeconds = (opts.ttlMs ?? DEFAULT_TTL_MS) / 1000;
  const taken = await db.execute(sql`
    INSERT INTO instance_settings (key, value, updated_at)
    VALUES (${key}, jsonb_build_object('holder', ${holder}::text), now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    WHERE instance_settings.value->>'holder' IS NULL
       OR instance_settings.value->>'holder' = ${holder}
       OR instance_settings.updated_at < now() - make_interval(secs => ${ttlSeconds})
    RETURNING key`);
  if (taken.rows.length === 0) return false;

  const renew = setInterval(
    () => {
      void db
        .execute(sql`UPDATE instance_settings SET updated_at = now() WHERE key = ${key} AND value->>'holder' = ${holder}`)
        .catch(() => {});
    },
    Math.max(1_000, (ttlSeconds * 1000) / 4),
  );
  renew.unref?.();
  try {
    await fn();
  } finally {
    clearInterval(renew);
    // given back only when still ours — a lease that ran out and was taken over belongs to the other instance
    await db
      .execute(sql`UPDATE instance_settings SET value = '{}'::jsonb, updated_at = now() WHERE key = ${key} AND value->>'holder' = ${holder}`)
      .catch(() => {});
  }
  return true;
}
