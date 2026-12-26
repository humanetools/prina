/**
 * Connections that died while the machine was frozen (db/resume-guard.ts): a jump of the wall clock
 * drops every idle connection before anything queries, and the pool dials fresh ones.
 */
import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { createDb, ensureFreshConnections } from "../src/db/client.js";
import { createResumeGuard, dropIdleConnections, RESUME_GAP_MS } from "../src/db/resume-guard.js";

const pools: pg.Pool[] = [];
const makePool = () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL!, max: 5 });
  pools.push(pool);
  return pool;
};
/** Open `n` connections and leave them idle in the pool */
async function warm(pool: pg.Pool, n: number): Promise<number[]> {
  const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
  const pids = await Promise.all(clients.map(async (c) => (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number));
  for (const c of clients) c.release();
  return pids;
}

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end().catch(() => {});
});

describe("resume guard", () => {
  it("does nothing while the clock moves normally", async () => {
    const pool = makePool();
    await warm(pool, 2);
    let t = 1_000_000;
    const resumed: Array<[number, number]> = [];
    const guard = createResumeGuard(pool, { now: () => t, beat: false, onResume: (gap, dropped) => resumed.push([gap, dropped]) });
    t += 900;
    await guard.check();
    t += RESUME_GAP_MS; // exactly the threshold is still a normal gap
    await guard.check();
    expect(resumed).toEqual([]);
    expect(pool.idleCount).toBe(2);
  });

  it("after a jump, drops every idle connection — the next query runs on a fresh one", async () => {
    const pool = makePool();
    const before = await warm(pool, 3);
    let t = 1_000_000;
    const resumed: Array<[number, number]> = [];
    const guard = createResumeGuard(pool, { now: () => t, beat: false, onResume: (gap, dropped) => resumed.push([gap, dropped]) });
    t += 7 * 60_000; // the machine slept seven minutes
    await guard.check();
    expect(resumed).toEqual([[7 * 60_000, 3]]);
    expect(pool.idleCount).toBe(0);
    expect(pool.totalCount).toBe(0);
    const after = (await pool.query("select pg_backend_pid() as pid")).rows[0].pid as number;
    expect(before).not.toContain(after);
    // and it is over: the next look sees a normal gap
    t += 500;
    await guard.check();
    expect(resumed).toHaveLength(1);
  });

  it("requests arriving together after a wake-up share one clean-up", async () => {
    const pool = makePool();
    await warm(pool, 2);
    let t = 5_000_000;
    let calls = 0;
    const guard = createResumeGuard(pool, { now: () => t, beat: false, onResume: () => { calls++; } });
    t += 10 * 60_000;
    await Promise.all([guard.check(), guard.check(), guard.check()]);
    expect(calls).toBe(1);
    expect(pool.totalCount).toBe(0);
  });

  it("leaves a connection that is in use alone", async () => {
    const pool = makePool();
    await warm(pool, 2);
    const busy = await pool.connect();
    expect(await dropIdleConnections(pool)).toBe(1);
    expect((await busy.query("select 1 as ok")).rows[0].ok).toBe(1);
    busy.release();
  });

  it("createDb watches its pool until the pool is closed", async () => {
    const { pool, db } = createDb(process.env.TEST_DATABASE_URL!);
    await db.execute("select 1");
    await ensureFreshConnections(); // nothing happened: a clock read, the connection stays
    expect(pool.idleCount).toBe(1);
    await pool.end();
    await ensureFreshConnections(); // a closed pool is no longer asked
  });
});
