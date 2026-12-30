/**
 * Required fields inside components and blocks (hikirobot QA request 7, 2026-12): a page built from blocks
 * could be published with its blocks' required fields empty — only the type's own fields were looked at.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EntryStatus } from "@prina/shared";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate, entryGet, entryUpdate } from "../src/modules/entry/commands.js";
import { entryTransition } from "../src/modules/entry/transition-commands.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const doc = (text: string) => ({ type: "doc", content: text ? [{ type: "paragraph", content: [{ type: "text", text }] }] : [{ type: "paragraph" }] });
type Missing = Array<{ field: string; label?: string }>;
const missingIn = (e: unknown): Missing | undefined => (e as { details?: { missing?: Missing } }).details?.missing;
/**
 * Publish through whatever workflow this build has: straight to published (core default), or through
 * review and approval (the 4-stage workflow). Returns the missing list when the gate stops it, else null.
 */
const tryPublish = async (id: string): Promise<Missing | null> => {
  const go = (to: EntryStatus) => entryTransition.run({ typeUid: "cn_page", id, to }, t.ctx);
  try {
    await go(EntryStatus.Published);
    return null;
  } catch (e) {
    const missing = missingIn(e);
    if (missing) return missing;
  }
  try {
    for (const to of [EntryStatus.Review, EntryStatus.Approved, EntryStatus.Published]) await go(to);
    return null;
  } catch (e) {
    const missing = missingIn(e);
    if (missing) return missing;
    throw e;
  }
};
const publish = async (id: string) => {
  const missing = await tryPublish(id);
  if (missing) throw new Error(`not publishable: ${JSON.stringify(missing)}`);
};
const missingOf = async (id: string) => {
  const missing = await tryPublish(id);
  return missing ? missing.map((m) => `${m.field}|${m.label ?? ""}`) : null;
};

beforeAll(async () => {
  t = await setupTestContext();
  await componentCreate.run({ uid: "cn.card", name: "Card", definition: { fields: [{ name: "title", type: "text", label: "Card title", required: true }, { name: "note", type: "text" }] } }, t.ctx);
  await componentCreate.run(
    { uid: "cn.article", name: "Article", definition: { fields: [{ name: "body", type: "richtext", label: "Body", required: true }, { name: "cards", type: "component", component: "cn.card", repeatable: true, label: "Cards" }] } },
    t.ctx,
  );
  await contentTypeCreate.run(
    {
      uid: "cn_page",
      name: "Page",
      definition: {
        displayField: "title",
        fields: [
          { name: "title", type: "text", required: true },
          { name: "hero", type: "component", component: "cn.card", label: "Hero" },
          { name: "sections", type: "dynamic_zone", components: ["cn.article", "cn.card"], label: "Sections" },
        ],
      },
    },
    t.ctx,
  );
});
afterAll(async () => {
  await t.cleanup();
});

describe("publishing looks for required fields at every depth", () => {
  it("a block with its required field empty stops the publish, and says where", async () => {
    const { entry } = await entryCreate.run(
      { typeUid: "cn_page", values: { title: "About", sections: [{ __component: "cn.article", body: doc(""), cards: [{ title: "One" }, { note: "no title" }] }, { __component: "cn.card", title: "" }] } },
      t.ctx,
    );
    // saving a draft like this is fine — drafts may be incomplete
    expect(entry.status).toBe(EntryStatus.Draft);
    expect(await missingOf(entry.id)).toEqual([
      "sections[0].body|Sections 1 › Body",
      "sections[0].cards[1].title|Sections 1 › Cards 2 › Card title",
      "sections[1].title|Sections 2 › Card title",
    ]);
    // the detail shows the same list and a score that counts the nested fields (2 of 5 filled)
    const detail = await entryGet.run({ typeUid: "cn_page", id: entry.id }, t.ctx);
    expect(detail.completeness.missing.map((m) => m.field)).toEqual(["sections[0].body", "sections[0].cards[1].title", "sections[1].title"]);
    expect(detail.completeness.score).toBe(40);

    await entryUpdate.run(
      { typeUid: "cn_page", id: entry.id, values: { sections: [{ __component: "cn.article", body: doc("Hello"), cards: [{ title: "One" }, { title: "Two" }] }, { __component: "cn.card", title: "Three" }] } },
      t.ctx,
    );
    await publish(entry.id);
    expect((await entryGet.run({ typeUid: "cn_page", id: entry.id }, t.ctx)).entry.status).toBe(EntryStatus.Published);
  });

  it("a component that is not filled in asks for nothing; one that is there must be complete", async () => {
    const a = (await entryCreate.run({ typeUid: "cn_page", values: { title: "No hero" } }, t.ctx)).entry;
    await publish(a.id); // hero absent, sections absent
    const b = (await entryCreate.run({ typeUid: "cn_page", values: { title: "Hero without title", hero: { note: "x" } } }, t.ctx)).entry;
    expect(await missingOf(b.id)).toEqual(["hero.title|Hero › Card title"]);
  });

  it("the top level reads as before", async () => {
    const c = (await entryCreate.run({ typeUid: "cn_page", values: { sections: [] } }, t.ctx)).entry;
    // a top-level field keeps its plain name and no path in the label
    expect(await missingOf(c.id)).toEqual(["title|"]);
  });
});
