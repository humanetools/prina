/**
 * Field options (76-IMPL F0): a text field's `format` and an enum that takes several options.
 * Both apply to every kind of type; a field without them behaves as before.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate, contentTypeGet, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { entryCreate, entryUpdate } from "../src/modules/entry/commands.js";
import { ValidationError } from "../src/lib/errors.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let app: FastifyInstance;

const create = (values: Record<string, unknown>) => entryCreate.run({ typeUid: "signup", values }, t.ctx);
const issuesOf = async (p: Promise<unknown>): Promise<string[]> => {
  try {
    await p;
    return [];
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    return ((e.details as { issues?: string[] } | undefined)?.issues ?? [e.message]).map(String);
  }
};

beforeAll(async () => {
  t = await setupTestContext();
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" },
    db,
    services: t.services,
  });
  await contentTypeCreate.run(
    {
      uid: "signup",
      name: "Signup",
      definition: {
        displayField: "name",
        fields: [
          { name: "name", type: "text" },
          { name: "email", type: "text", format: "email" },
          { name: "site", type: "text", format: "url" },
          { name: "phone", type: "text", format: "tel" },
          { name: "code", type: "text", format: "url", pattern: "example" },
          { name: "topics", type: "enum", options: ["news", "events", "jobs"], multiple: true },
          { name: "plan", type: "enum", options: ["free", "pro"] },
        ],
      },
    },
    t.ctx,
  );
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("text format", () => {
  it("accepts well-formed values and an empty field", async () => {
    const r = await create({
      name: "Ada",
      email: "ada@example.com",
      site: "https://example.com/소개?x=1",
      phone: "+82 (10) 1234-5678",
      code: "https://example.com/a",
    });
    expect(r.entry.values).toMatchObject({ email: "ada@example.com", site: "https://example.com/소개?x=1" });
    await expect(create({ name: "Empty", email: null, site: null, phone: null })).resolves.toBeTruthy();
  });

  it("refuses a value that is not what the format says", async () => {
    expect((await issuesOf(create({ email: "not-an-address" }))).join(" ")).toMatch(/email/);
    expect((await issuesOf(create({ site: "javascript:alert(1)" }))).join(" ")).toMatch(/site/);
    expect((await issuesOf(create({ site: "https://exa mple.com" }))).join(" ")).toMatch(/site/);
    expect((await issuesOf(create({ phone: "call me" }))).join(" ")).toMatch(/phone/);
  });

  it("the format's rule and the field's own pattern both apply", async () => {
    expect((await issuesOf(create({ code: "https://other.org/a" }))).join(" ")).toMatch(/code/);
    expect((await issuesOf(create({ code: "example" }))).join(" ")).toMatch(/code/);
  });

  it("an unknown format is refused when the type is saved", async () => {
    await expect(
      contentTypeCreate.run(
        { uid: "badfmt", name: "Bad", definition: { fields: [{ name: "a", type: "text", format: "zip" }] } },
        t.ctx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("an enum that takes several options", () => {
  it("stores a list of options; one option alone, a repeat or an unknown option is refused", async () => {
    const r = await create({ name: "Lin", topics: ["news", "jobs"] });
    expect(r.entry.values.topics).toEqual(["news", "jobs"]);
    await expect(create({ name: "None", topics: [] })).resolves.toBeTruthy();
    expect((await issuesOf(create({ topics: "news" }))).join(" ")).toMatch(/topics/);
    expect((await issuesOf(create({ topics: ["news", "news"] }))).join(" ")).toMatch(/topics/);
    expect((await issuesOf(create({ topics: ["sports"] }))).join(" ")).toMatch(/topics/);
    // an enum without the option still takes one value, not a list
    expect((await issuesOf(create({ plan: ["free"] }))).join(" ")).toMatch(/plan/);
  });

  it("has no default and cannot be the subject", async () => {
    const bad = (extra: Record<string, unknown>) =>
      contentTypeCreate.run(
        { uid: `m${Object.keys(extra)[0]}`, name: "M", definition: { fields: [{ name: "a", type: "enum", options: ["x", "y"], multiple: true, ...extra }] } },
        t.ctx,
      );
    await expect(bad({ default: "x" })).rejects.toBeInstanceOf(ValidationError);
    await expect(bad({ role: "subject" })).rejects.toBeInstanceOf(ValidationError);
  });

  it("filters by membership on the public list, REST and GraphQL", async () => {
    const mk = async (name: string, topics: string[] | null) => {
      const r = await create({ name, topics });
      await publishEntry(t.ctx, "signup", r.entry.id);
    };
    await mk("f-news", ["news"]);
    await mk("f-both", ["news", "events"]);
    await mk("f-jobs", ["jobs"]);
    await mk("f-none", null);
    const names = async (qs: string) => {
      const res = await app.inject({ method: "GET", url: `/delivery/signup?ws=${t.workspaceSlug}&pageSize=100&${qs}` });
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { items: Array<{ values: { name: string } }> }).items.map((e) => e.values.name).filter((n) => n.startsWith("f-")).sort();
    };
    expect(await names("filters[topics]=news")).toEqual(["f-both", "f-news"]);
    expect(await names("filters[topics][$ne]=news")).toEqual(["f-jobs", "f-none"]);
    expect(await names("filters[topics][$in]=events,jobs")).toEqual(["f-both", "f-jobs"]);
    expect(await names("filters[topics][$notIn]=events,jobs")).toEqual(["f-news", "f-none"]);
    expect(await names("filters[topics][$null]=true")).toEqual(["f-none"]);
    // "contains text" has no meaning on a list
    const res = await app.inject({ method: "GET", url: `/delivery/signup?ws=${t.workspaceSlug}&filters[topics][$contains]=new` });
    expect(res.statusCode).toBe(422);

    const gql = await app.inject({
      method: "POST",
      url: `/delivery/graphql?ws=${t.workspaceSlug}`,
      payload: { query: `{ signups(where: { topics: { eq: "events" } }) { items { name topics plan } } }` },
    });
    expect(gql.statusCode, gql.body).toBe(200);
    expect(gql.json().data.signups.items).toEqual([{ name: "f-both", topics: ["news", "events"], plan: null }]);
  });

  it("turning the option on for a field with stored values asks first (56-IMPL), and the entry says what to fix", async () => {
    const r = await create({ name: "Switch", plan: "pro" });
    await publishEntry(t.ctx, "signup", r.entry.id);
    const current = await contentTypeGet.run({ uid: "signup" }, t.ctx);
    const fields = (current.definition.fields as unknown as Array<Record<string, unknown>>).map((f) =>
      f.name === "plan" ? { ...f, multiple: true } : f,
    );
    const next = { ...current.definition, fields };
    await expect(contentTypeUpdate.run({ uid: "signup", definition: next } as never, t.ctx)).rejects.toMatchObject({
      code: "SCHEMA_CHANGE_NEEDS_CONFIRMATION",
    });
    await contentTypeUpdate.run({ uid: "signup", definition: next, confirm: true } as never, t.ctx);
    // the stored single value no longer fits; saving the list form does
    const fixed = await entryUpdate.run({ typeUid: "signup", id: r.entry.id, values: { plan: ["pro"] } } as never, t.ctx);
    expect(fixed.entry.values.plan).toEqual(["pro"]);
  });
});
