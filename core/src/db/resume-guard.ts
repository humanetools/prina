/**
 * Connections that died while the machine was frozen.
 *
 * Some hosts pause a whole machine when it is idle and resume it on the next request (Fly "suspend",
 * a laptop's sleep, a paused container). The process does not notice: its pooled Postgres sockets look
 * open, but the server closed its end long ago — a serverless database even went to sleep itself. The
 * first query written to such a socket gets no answer and no error until the kernel gives up on the
 * connection, about two minutes later. That was the first request after every wake-up.
 *
 * A freeze shows as a jump of the wall clock between two looks at it. On a jump, every idle connection
 * is dropped before anything uses it; the pool dials fresh ones. A false alarm — the event loop blocked
 * for a while — costs a reconnect and nothing else.
 */
import type pg from "pg";

/** A gap this long between two beats means the machine was not running in between */
export const RESUME_GAP_MS = 20_000;
const BEAT_MS = 1_000;

export interface ResumeGuard {
  /** Look at the clock; drop the idle connections if the machine was frozen. Resolves when the pool is safe to use. */
  check(): Promise<void>;
  stop(): void;
}

/** Take every idle client out of the pool and destroy it. No I/O: an idle client is handed over as it is. */
export async function dropIdleConnections(pool: pg.Pool): Promise<number> {
  const held: pg.PoolClient[] = [];
  for (let n = pool.idleCount; n > 0 && pool.idleCount > 0; n--) held.push(await pool.connect());
  // release(true) = destroy instead of returning to the pool
  for (const client of held) client.release(true);
  return held.length;
}

export function createResumeGuard(
  pool: pg.Pool,
  opts: { gapMs?: number; now?: () => number; beat?: boolean; onResume?: (gapMs: number, dropped: number) => void } = {},
): ResumeGuard {
  const gapMs = opts.gapMs ?? RESUME_GAP_MS;
  const now = opts.now ?? Date.now;
  let last = now();
  let running: Promise<void> | null = null;

  const check = (): Promise<void> => {
    // requests arriving together after a wake-up wait for the same clean-up
    if (running) return running;
    const t = now();
    const gap = t - last;
    last = t;
    if (gap <= gapMs) return Promise.resolve();
    running = dropIdleConnections(pool)
      .then((dropped) => opts.onResume?.(gap, dropped))
      .catch(() => {})
      .finally(() => {
        last = now();
        running = null;
      });
    return running;
  };

  // The beat keeps `last` fresh while the process runs, and notices a wake-up even when no request comes
  // (the background workers use the pool too). Requests check on their own as well: the request that
  // woke the machine must not race the timer.
  const timer = opts.beat === false ? null : setInterval(() => void check(), BEAT_MS);
  timer?.unref();
  return { check, stop: () => { if (timer) clearInterval(timer); } };
}
