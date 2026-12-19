/**
 * One instance at a time (65-IMPL): the lease behind periodic work, and scheduled publishing on top of it.
 * A second "instance" is another lease holder id.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { EntryStatus } from "@prina/shared";
import { entries, entrySchedules } from "../src/db/schema/index.js";
import { runExclusive } from "../src/db/exclusive.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { entryTransition } from "../src/modules/entry/transition-commands.js";
import { entryScheduleSet, scheduleWorkerRound } from "../src/modules/entry/schedule-commands.js";
import { setupTestContext, type TestContext } from "./helpers.js";
import { articleDefinition } from "./fixtures.js";

let t: TestContext;
const run = randomUUID().slice(0, 8);
const leaseName = (label: string) => `test-${run}-${label}`;

beforeAll(async () => {
  t = await setupTestContext();
  await contentTypeCreate.run({ uid: "article", name: "Article", definition: articleDefinition }, t.ctx);
});
afterAll(async () => {
  await t.db.execute(sql`DELETE FROM instance_settings WHERE key LIKE ${`worker-lease:test-${run}-%`}`);
  await t.cleanup();
});

describe("runExclusive", () => {
  it("lets one holder in at a time, and the next one once the first is done", async () => {
    const name = leaseName("one");
    let secondRanInside: boolean | null = null;
    const first = await runExclusive(
      t.db,
      name,
      async () => {
        secondRanInside = await runExclusive(t.db, name, async () => {}, { holder: "instance-b" });
      },
      { holder: "instance-a" },
    );
    expect(first).toBe(true);
    expect(secondRanInside).toBe(false);
    expect(await runExclusive(t.db, name, async () => {}, { holder: "instance-b" })).toBe(true);
  });

  it("gives the lease back when the work throws", async () => {
    const name = leaseName("throws");
    await expect(
      runExclusive(t.db, name, async () => { throw new Error("boom"); }, { holder: "instance-a" }),
    ).rejects.toThrow("boom");
    expect(await runExclusive(t.db, name, async () => {}, { holder: "instance-b" })).toBe(true);
  });

  it("takes over from a holder that died, but only after its lease ran out", async () => {
    const name = leaseName("dead");
    const key = `worker-lease:${name}`;
    // a holder that took the lease and never came back
    await t.db.execute(sql`
      INSERT INTO instance_settings (key, value, updated_at)
      VALUES (${key}, jsonb_build_object('holder', 'gone'::text), now() - interval '30 seconds')`);
    expect(await runExclusive(t.db, name, async () => {}, { holder: "instance-b", ttlMs: 120_000 })).toBe(false);
    expect(await runExclusive(t.db, name, async () => {}, { holder: "instance-b", ttlMs: 10_000 })).toBe(true);
  });

  it("does not give back a lease that another holder took over in the meantime", async () => {
    const name = leaseName("taken-over");
    const key = `worker-lease:${name}`;
    await runExclusive(
      t.db,
      name,
      async () => {
        await t.db.execute(sql`UPDATE instance_settings SET value = jsonb_build_object('holder', 'instance-b'::text) WHERE key = ${key}`);
      },
      { holder: "instance-a" },
    );
    const [row] = (await t.db.execute(sql`SELECT value->>'holder' AS holder FROM instance_settings WHERE key = ${key}`)).rows as Array<{ holder: string | null }>;
    expect(row!.holder).toBe("instance-b");
  });
});

describe("scheduled publishing with more than one instance", () => {
  const inMinutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
  const later = () => new Date(Date.now() + 3_600_000);
  const statusOf = async (id: string) => (await t.db.select({ s: entries.status }).from(entries).where(eq(entries.id, id)))[0]!.s;
  const scheduleStatus = async (id: string) => (await t.db.select({ s: entrySchedules.status }).from(entrySchedules).where(eq(entrySchedules.id, id)))[0]!.s;

  async function scheduled(title: string): Promise<{ entryId: string; scheduleId: string }> {
    const { entry } = await entryCreate.run({ typeUid: "article", values: { title } }, t.ctx);
    for (const to of [EntryStatus.Review, EntryStatus.Approved]) {
      await entryTransition.run({ typeUid: "article", id: entry.id, to }, t.ctx).catch(() => {});
    }
    const s = await entryScheduleSet.run({ typeUid: "article", entryId: entry.id, action: "publish", runAt: inMinutes(5) }, t.ctx);
    return { entryId: entry.id, scheduleId: s.id };
  }

  afterEach(async () => {
    await t.db.update(entrySchedules).set({ status: "cancelled" }).where(and(eq(entrySchedules.status, "pending"), eq(entrySchedules.workspaceId, t.workspaceId)));
  });

  it("an instance that comes up does not requeue what another instance is running", async () => {
    const { entryId, scheduleId } = await scheduled("Running elsewhere");
    let roundRan: boolean | null = null;
    // instance A is in the middle of its round: it holds the lease and has claimed the schedule
    await runExclusive(
      t.db,
      "entry-schedules",
      async () => {
        await t.db.update(entrySchedules).set({ status: "running" }).where(eq(entrySchedules.id, scheduleId));
        // instance B starts and runs its first round
        roundRan = await scheduleWorkerRound(t.db, t.services, { now: later(), onlyWorkspaceId: t.workspaceId, holder: "instance-b" });
        expect(await scheduleStatus(scheduleId)).toBe("running");
      },
      { holder: "instance-a" },
    );
    expect(roundRan).toBe(false);
    expect(await statusOf(entryId)).not.toBe(EntryStatus.Published);
  });

  it("a run that was cut short is picked up by the next round", async () => {
    const { entryId, scheduleId } = await scheduled("Cut short");
    // the instance that claimed it is gone — nobody holds the lease
    await t.db.update(entrySchedules).set({ status: "running" }).where(eq(entrySchedules.id, scheduleId));
    expect(await scheduleWorkerRound(t.db, t.services, { now: later(), onlyWorkspaceId: t.workspaceId, holder: "instance-b" })).toBe(true);
    expect(await scheduleStatus(scheduleId)).toBe("done");
    expect(await statusOf(entryId)).toBe(EntryStatus.Published);
  });
});
