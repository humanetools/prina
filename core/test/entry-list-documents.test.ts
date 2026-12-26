/** entry.list `documents=1` — one row per document; other languages ride along as `locales[]` */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { entryCreate, entryList } from "../src/modules/entry/commands.js";
import { localeCreate } from "../src/modules/locale/commands.js";
import { entryAiTranslate } from "../src/modules/ai/translate-commands.js";
import { setupTestContext, type TestContext } from "./helpers.js";
import { articleDefinition } from "./fixtures.js";

let t: TestContext;

beforeAll(async () => {
  t = await setupTestContext();
  await localeCreate.run({ code: "en", name: "English" }, t.ctx);
  await localeCreate.run({ code: "ja", name: "Japanese" }, t.ctx);
  await contentTypeCreate.run({ uid: "article", name: "Article", definition: articleDefinition }, t.ctx);
  t.services.llm = async ({ user }) => {
    const segments = JSON.parse(user) as Record<string, string>;
    return JSON.stringify(Object.fromEntries(Object.entries(segments).map(([k, v]) => [k, `[t] ${v}`])));
  };
  // A: default locale + two translations · B: default locale only · C: only an English version
  const a = await entryCreate.run({ typeUid: "article", values: { title: "A", publishDate: "2026-01-01" } }, t.ctx);
  for (const targetLocale of ["en", "ja"]) {
    await entryAiTranslate.run({ typeUid: "article", sourceEntryId: a.entry.id, targetLocale }, t.ctx);
  }
  await entryCreate.run({ typeUid: "article", values: { title: "B", publishDate: "2026-01-02" } }, t.ctx);
  await entryCreate.run({ typeUid: "article", locale: "en", values: { title: "C", publishDate: "2026-01-03" } }, t.ctx);
});

afterAll(async () => t.cleanup());

describe("entry.list documents=1", () => {
  it("lists every language version without it", async () => {
    const out = await entryList.run({ typeUid: "article" }, t.ctx);
    expect(out.pagination.total).toBe(5);
    expect(out.items.every((r) => !("locales" in r))).toBe(true);
  });

  it("collapses each document to one row — the default-locale version, else the one it has", async () => {
    const out = await entryList.run({ typeUid: "article", documents: "1", sort: "createdAt:asc" }, t.ctx);
    expect(out.pagination.total).toBe(3);
    const rows = out.items.map((r) => [r.values.title, r.locale, r.locales]);
    expect(rows).toEqual([
      ["A", "ko", ["ko", "en", "ja"]],
      ["B", "ko", ["ko"]],
      ["C", "en", ["en"]],
    ]);
  });

  it("a locale filter still lists that language's versions", async () => {
    const out = await entryList.run({ typeUid: "article", documents: "1", locale: "en" }, t.ctx);
    expect(out.pagination.total).toBe(2);
    expect(out.items.every((r) => r.locale === "en")).toBe(true);
  });
});
