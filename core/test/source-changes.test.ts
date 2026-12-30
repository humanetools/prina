/**
 * Source change notices (87-IMPL): publishing the default language with other values tells the document's other
 * language versions which fields changed; the notice stays until someone edits, translates or dismisses the field.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { entries } from "../src/db/schema/index.js";
import { componentCreate, componentUpdate } from "../src/modules/content-type/component-commands.js";
import { contentTypeCreate, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { entryAiTranslate } from "../src/modules/ai/translate-commands.js";
import { entryCreate, entryDelete, entryDismissSourceChanges, entryGet, entryList, entryUpdate } from "../src/modules/entry/commands.js";
import { entryListByDocument } from "../src/modules/entry/document-commands.js";
import { entrySetSeo } from "../src/modules/entry/seo.js";
import { entryDiscardDraft, entryTransition } from "../src/modules/entry/transition-commands.js";
import { localeCreate, localeUpdate } from "../src/modules/locale/commands.js";
import { deliveryGet } from "../src/modules/delivery/service.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const typeUid = "sc_post";
let source: string;
const stored = async (id: string) => (await t.db.select().from(entries).where(eq(entries.id, id)))[0]!;

const save = (id: string, values: Record<string, unknown>) => entryUpdate.run({ typeUid, id, values }, t.ctx);
const publish = (id: string) => publishEntry(t.ctx, typeUid, id);
/** save and publish */
const change = async (id: string, values: Record<string, unknown>) => { await save(id, values); await publish(id); };
/** field → [state, was, now] */
const notices = async (id: string) =>
  Object.fromEntries(((await entryGet.run({ typeUid, id }, t.ctx)).sourceChanges?.changes ?? []).map((c) => [c.field, [c.state, c.was, c.now]]));

/** a published source and one other version of it, published or not */
async function pair(values: Record<string, unknown> = {}, opts: { otherLive?: boolean; sourceLive?: boolean } = {}) {
  const ko = (await entryCreate.run({ typeUid, locale: source, values: { title: "3만원 이상 무료", body: "본문", price: 10, ...values } }, t.ctx)).entry;
  if (opts.sourceLive !== false) await publish(ko.id);
  const en = (await entryCreate.run({ typeUid, locale: "en", documentId: ko.documentId, values: { title: "Free over $30", body: "Body", price: 10, ...values } }, t.ctx)).entry;
  if (opts.otherLive !== false) await publish(en.id);
  return { ko: ko.id, en: en.id, documentId: ko.documentId };
}

beforeAll(async () => {
  t = await setupTestContext();
  const { defaultLocale } = await import("../src/modules/entry/save-helpers.js");
  source = await defaultLocale(t.ctx);
  for (const code of ["en", "ja"]) await localeCreate.run({ code, name: code }, t.ctx).catch(() => {});
  await componentCreate.run({ uid: "sc.card", name: "Card", definition: { fields: [{ name: "label", type: "text" }] } }, t.ctx);
  await contentTypeCreate.run(
    { uid: typeUid, name: "Post", definition: { displayField: "title", fields: [
      { name: "title", type: "text", required: true }, { name: "body", type: "text" }, { name: "price", type: "number" }, { name: "pinned", type: "boolean" },
      { name: "cards", type: "component", component: "sc.card", repeatable: true },
    ] } },
    t.ctx,
  );
});
afterAll(async () => t.cleanup());

describe("when a notice appears", () => {
  it("on publishing the default language, not on saving it — with the text before and now, and every kind of field alike", async () => {
    const { ko, en } = await pair();
    await save(ko, { title: "5만원 이상 무료", price: 20 });
    expect(await notices(en)).toEqual({});
    await publish(ko);
    expect(await notices(en)).toEqual({ title: ["open", "3만원 이상 무료", "5만원 이상 무료"], price: ["open", 10, 20] });
    expect(await notices(ko)).toEqual({});
    // nothing was written into the translation, and nothing about it is public
    expect((await entryGet.run({ typeUid, id: en }, t.ctx)).entry).toMatchObject({ draftStatus: null, values: { title: "Free over $30", price: 10 } });
    const site = await deliveryGet({ db: t.db, services: t.ctx.services, workspace: { id: t.ctx.workspaceId, slug: t.workspaceSlug, settings: {} }, includeDraft: false }, typeUid, en);
    expect(JSON.stringify(site)).not.toContain("5만원");
  });

  it("keeps the first text over several changes, and goes away when the source returns to it", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "4만원" });
    await change(ko, { title: "5만원" });
    expect(await notices(en)).toEqual({ title: ["open", "3만원 이상 무료", "5만원"] });
    await change(ko, { title: "3만원 이상 무료" });
    expect(await notices(en)).toEqual({});
    expect((await stored(en)).sourceChanges).toBeNull();
  });

  it("a source that was never published tells on its first publication what changed since the translation", async () => {
    const { ko, en } = await pair({}, { sourceLive: false, otherLive: false });
    await save(ko, { title: "고친 초안" });
    expect(await notices(en)).toEqual({});
    expect((await entryList.run({ typeUid, status: "source_changed" }, t.ctx)).items.map((i) => i.id)).not.toContain(en);
    await publish(ko);
    expect(await notices(en)).toEqual({ title: ["open", "3만원 이상 무료", "고친 초안"] });
    // off the site it says nothing; published again it does
    await entryTransition.run({ typeUid, id: ko, to: "draft" }, t.ctx);
    expect(await notices(en)).toEqual({});
    await change(ko, { body: "새 본문" });
    expect(Object.keys(await notices(en))).toEqual(["title", "body"]);
  });

  it("not for a version made afterwards, nor when only block ids differ or an untouched switch is stored as off", async () => {
    const { ko, en, documentId } = await pair({ cards: [{ label: "하나" }] });
    await change(ko, { title: "새 제목", pinned: false, cards: [{ label: "하나" }] });
    expect(Object.keys(await notices(en))).toEqual(["title"]);
    const ja = (await entryCreate.run({ typeUid, locale: "ja", documentId, values: { title: "新しい" } }, t.ctx)).entry;
    expect(await notices(ja.id)).toEqual({});
    await change(ko, { cards: [{ label: "둘" }] });
    expect(Object.keys(await notices(en))).toEqual(["title", "cards"]);
    expect(Object.keys(await notices(ja.id))).toEqual(["cards"]);
  });

  it("for the SEO record too", async () => {
    const { ko, en } = await pair();
    await entrySetSeo.run({ typeUid, id: ko, seo: { metaTitle: "새 메타" } }, t.ctx);
    expect(await notices(en)).toEqual({});
    await publish(ko);
    expect(await notices(en)).toEqual({ "$seo.metaTitle": ["open", null, "새 메타"] });
    await entrySetSeo.run({ typeUid, id: en, seo: { metaTitle: "New meta" } }, t.ctx);
    await publish(en);
    expect(await notices(en)).toEqual({});
  });
});

describe("what ends a notice", () => {
  it("editing: it waits for the re-publish, and comes back when the edit is thrown away or undone", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "5만원" });
    await save(en, { title: "Free over $50" });
    expect(await notices(en)).toEqual({ title: ["edited", "3만원 이상 무료", "5만원"] });
    await entryDiscardDraft.run({ typeUid, id: en }, t.ctx);
    expect(await notices(en)).toEqual({ title: ["open", "3만원 이상 무료", "5만원"] });
    await save(en, { title: "Free over $50" });
    await save(en, { title: "Free over $30" });
    expect(await notices(en)).toEqual({ title: ["open", "3만원 이상 무료", "5만원"] });
    await change(en, { title: "Free over $50" });
    expect(await notices(en)).toEqual({});
    expect((await stored(en)).sourceChanges).toBeNull();
  });

  it("editing a version that is not published ends it at once", async () => {
    const { ko, en } = await pair({}, { otherLive: false });
    await change(ko, { title: "5만원", body: "새 본문" });
    await save(en, { title: "Free over $50" });
    expect(Object.keys(await notices(en))).toEqual(["body"]);
  });

  it("re-publishing with another field edited leaves it", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "5만원" });
    await change(en, { body: "Other text" });
    expect(await notices(en)).toEqual({ title: ["open", "3만원 이상 무료", "5만원"] });
  });

  it("the source changing again after the edit opens it from the text the editor saw", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "5만원" });
    await save(en, { title: "Free over $50" });
    await change(ko, { title: "7만원" });
    expect(await notices(en)).toEqual({ title: ["open", "5만원", "7만원"] });
    await publish(en);
    expect(await notices(en)).toEqual({ title: ["open", "5만원", "7만원"] });
  });

  it("dismissing: one field or all, undone, and told again when the source moves on", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "5만원", price: 20 });
    expect((await entryDismissSourceChanges.run({ typeUid, id: en, fields: ["title"] }, t.ctx)).fields).toEqual(["title"]);
    expect(Object.keys(await notices(en))).toEqual(["price"]);
    expect((await stored(en)).draftStatus).toBeNull();
    const when = (await stored(en)).sourceChanges!.title!.at;
    await entryDismissSourceChanges.run({ typeUid, id: en, fields: ["title"], undo: true }, t.ctx);
    // the date is the source's, not that of the undo
    expect((await stored(en)).sourceChanges!.title!.at).toBe(when);
    expect(Object.keys(await notices(en))).toEqual(["title", "price"]);
    expect((await entryDismissSourceChanges.run({ typeUid, id: en }, t.ctx)).fields.sort()).toEqual(["price", "title"]);
    expect(await notices(en)).toEqual({});
    await change(ko, { title: "7만원" });
    expect(await notices(en)).toEqual({ title: ["open", "5만원", "7만원"] });
  });
});

describe("AI translation", () => {
  const translate = (sourceEntryId: string, targetLocale: string, extra: Record<string, unknown> = {}, answer = (v: string) => `[${v}]`) =>
    entryAiTranslate.run({ typeUid, sourceEntryId, targetLocale, ...extra }, {
      ...t.ctx,
      services: { ...t.ctx.services, llm: async ({ user }: { user: string }) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(user) as Record<string, string>).map(([k, v]) => [k, answer(v)]))) },
    } as typeof t.ctx);

  it("again into an existing version ends the notice of the fields it translated, even when the text comes out the same", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "5만원", body: "새 본문" });
    await translate(ko, "en", { mode: "update", fields: ["title"] });
    expect(await notices(en)).toMatchObject({ title: ["edited", "3만원 이상 무료", "5만원"], body: ["open", "본문", "새 본문"] });
    await translate(ko, "en", { mode: "update", fields: ["body"] }, () => "Body");
    expect(Object.keys(await notices(en))).toEqual(["title"]);
  });

  it("made from changes the source has not published yet is not told of them when they are — unless they changed again", async () => {
    const { ko, en } = await pair();
    await save(ko, { title: "5만원" });
    const ja = (await translate(ko, "ja")).entry.id;
    await translate(ko, "en", { mode: "update", fields: ["title"] });
    expect([await notices(ja), await notices(en)]).toEqual([{}, {}]);
    await publish(ko);
    // the new text of the published version still waits for its own re-publish
    expect([await notices(ja), await notices(en)]).toEqual([{}, { title: ["edited", "3만원 이상 무료", "5만원"] }]);
    await publish(en);
    expect(await notices(en)).toEqual({});
    await change(ko, { title: "7만원" });
    expect(await notices(ja)).toEqual({ title: ["open", "5만원", "7만원"] });
    expect(await notices(en)).toEqual({ title: ["open", "5만원", "7만원"] });
  });

  it("can be asked for the published source, which is what the notice compares with", async () => {
    const { ko } = await pair();
    await save(ko, { title: "아직 초안" });
    const out = await translate(ko, "en", { mode: "update", fields: ["title"], dryRun: true, published: true });
    expect(out.entry.values.title).toBe("[3만원 이상 무료]");
  });

  it("from another translation is as far behind as that one", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "5만원" });
    const ja = (await translate(en, "ja")).entry.id;
    expect(await notices(ja)).toEqual({ title: ["open", "3만원 이상 무료", "5만원"] });
  });
});

describe("lists", () => {
  it("are narrowed to what has to be looked at, per version and per document", async () => {
    const { ko, en, documentId } = await pair();
    await change(ko, { title: "5만원", price: 20 });
    const mine = (items: Array<{ documentId: string }>) => items.filter((i) => i.documentId === documentId);
    expect(mine((await entryList.run({ typeUid, status: "source_changed", pageSize: 200 }, t.ctx)).items)).toMatchObject([{ id: en, sourceChanged: [{ id: en, locale: "en", fields: 2 }] }]);
    expect(mine((await entryList.run({ typeUid, status: "source_changed", documents: "1", pageSize: 200 }, t.ctx)).items)).toMatchObject([{ id: ko, sourceChanged: [{ id: en, locale: "en", fields: 2 }] }]);
    expect((await entryListByDocument.run({ typeUid, documentId }, t.ctx)).map((e) => [e.locale, e.sourceChangeCount]).sort()).toEqual([["en", 2], [source, 0]].sort());
    await entryDismissSourceChanges.run({ typeUid, id: en }, t.ctx);
    expect(mine((await entryList.run({ typeUid, status: "source_changed", documents: "1", pageSize: 200 }, t.ctx)).items)).toEqual([]);
  });

  it("never carry the stored notices themselves: they hold another version's values", async () => {
    const { ko, en } = await pair();
    await change(ko, { title: "비밀 문구" });
    await change(ko, { title: "5만원" });
    const answers = [await entryList.run({ typeUid, pageSize: 200 }, t.ctx), (await entryGet.run({ typeUid, id: en }, t.ctx)).entry, (await entryGet.run({ typeUid, id: en, published: "1" }, t.ctx)).entry, await save(en, { body: "x" }), await entryDiscardDraft.run({ typeUid, id: en }, t.ctx)];
    for (const a of answers) expect(JSON.stringify(a)).not.toContain("\"was\"");
  });
});

describe("what moves under the notices", () => {
  it("a renamed field keeps its notice, a removed one takes it along", async () => {
    const uid = "sc_moves";
    await contentTypeCreate.run({ uid, name: "Moves", definition: { fields: [{ name: "a", type: "text" }, { name: "b", type: "text" }, { name: "cards", type: "component", component: "sc.card", repeatable: true }] } }, t.ctx);
    const ko = (await entryCreate.run({ typeUid: uid, locale: source, values: { a: "1", b: "1", cards: [{ label: "x" }] } }, t.ctx)).entry;
    await publishEntry(t.ctx, uid, ko.id);
    const en = (await entryCreate.run({ typeUid: uid, locale: "en", documentId: ko.documentId, values: { a: "one", b: "one", cards: [{ label: "x" }] } }, t.ctx)).entry.id;
    await entryUpdate.run({ typeUid: uid, id: ko.id, values: { a: "2", b: "2", cards: [{ label: "y" }] } }, t.ctx);
    await publishEntry(t.ctx, uid, ko.id);
    await contentTypeUpdate.run({ uid, definition: { fields: [{ name: "a2", type: "text" }, { name: "cards", type: "component", component: "sc.card", repeatable: true }] }, renames: { a: "a2" }, confirm: true }, t.ctx);
    await componentUpdate.run({ uid: "sc.card", definition: { fields: [{ name: "name", type: "text" }] }, renames: { label: "name" }, confirm: true }, t.ctx);
    const left = (await entryGet.run({ typeUid: uid, id: en }, t.ctx)).sourceChanges!.changes;
    expect(left.map((c) => c.field)).toEqual(["a2", "cards"]);
    expect(left[0]).toMatchObject({ was: "1", now: "2" });
    expect(left[1]).toMatchObject({ was: [{ name: "x" }], now: [{ name: "y" }] });
    expect(Object.keys((await stored(en)).sourceChanges!)).toEqual(expect.arrayContaining(["a2", "cards"]));
    expect(Object.keys((await stored(en)).sourceChanges!)).toHaveLength(2);
  });

  it("without a source, or with another default language, there is nothing to compare with", async () => {
    const first = await pair();
    await change(first.ko, { title: "5만원" });
    await entryDelete.run({ typeUid, id: first.ko }, t.ctx);
    expect((await stored(first.en)).sourceChanges).toBeNull();

    const second = await pair();
    await change(second.ko, { title: "5만원" });
    await localeUpdate.run({ code: "en", isDefault: true }, t.ctx);
    expect((await stored(second.en)).sourceChanges).toBeNull();
    await localeUpdate.run({ code: source, isDefault: true }, t.ctx);
  });
});
