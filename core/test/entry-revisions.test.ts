/**
 * Saved changes to a published entry (78-IMPL): a save does not change what is public; publishing again does.
 * Runs under either workflow — `publishEntry` walks the steps the edition's workflow asks for.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { entries, entryRelations } from "../src/db/schema/index.js";
import { contentTypeCreate, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { entryCreate, entryGet, entryList, entryUpdate } from "../src/modules/entry/commands.js";
import { entryListByDocument } from "../src/modules/entry/document-commands.js";
import { entrySetSeo } from "../src/modules/entry/seo.js";
import { entryDiscardDraft, entryTransition } from "../src/modules/entry/transition-commands.js";
import { deliveryGet, deliveryList, type DeliveryCtx } from "../src/modules/delivery/service.js";
import { sameJson } from "../src/modules/entry/revision.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const stored = async (id: string) => (await t.db.select().from(entries).where(eq(entries.id, id)))[0]!;
const dctx = (includeDraft = false): DeliveryCtx => ({
  db: t.db,
  services: t.ctx.services,
  workspace: { id: t.ctx.workspaceId, slug: t.workspaceSlug, settings: {} },
  includeDraft,
});
const working = async (id: string) => (await entryGet.run({ typeUid: "rv_post", id }, t.ctx)).entry;
const live = async (id: string) => (await deliveryGet(dctx(), "rv_post", id)).values;

/** a published post */
async function published(values: Record<string, unknown>) {
  const { entry } = await entryCreate.run({ typeUid: "rv_post", values }, t.ctx);
  await publishEntry(t.ctx, "rv_post", entry.id);
  return entry.id;
}

beforeAll(async () => {
  t = await setupTestContext();
  await contentTypeCreate.run(
    { uid: "rv_tag", name: "Tag", definition: { displayField: "name", fields: [{ name: "name", type: "text" }] } },
    t.ctx,
  );
  await contentTypeCreate.run(
    {
      uid: "rv_post",
      name: "Post",
      options: { seo: { enabled: true, urlPattern: "/posts/{slug}" } },
      definition: {
        displayField: "title",
        fields: [
          { name: "title", type: "text", required: true },
          { name: "slug", type: "uid", targetField: "title" },
          { name: "body", type: "text" },
          { name: "tags", type: "relation", target: "rv_tag", relationKind: "manyToMany" },
        ],
      },
    },
    t.ctx,
  );
});
afterAll(async () => t.cleanup());

describe("saving a published entry", () => {
  it("keeps the site as it was: the save becomes the entry's saved changes", async () => {
    const id = await published({ title: "First", body: "live text" });
    const before = await stored(id);

    const saved = await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "edited text" } }, t.ctx);
    expect(saved.entry.status).toBe("published");
    expect(saved.entry.draftStatus).toBe("draft");
    expect(saved.entry.values.body).toBe("edited text");

    // the public side reads what was published
    expect((await live(id)).body).toBe("live text");
    const list = await deliveryList(dctx(), "rv_post");
    expect(list.items.find((i) => i.id === id)!.values.body).toBe("live text");
    // nothing derived from the public values moved: search text, last-updated
    const row = await stored(id);
    expect(row.values.body).toBe("live text");
    expect(row.searchText).toBe(before.searchText);
    expect(row.updatedAt.getTime()).toBe(before.updatedAt.getTime());

    // the editors see their saved changes
    const w = await working(id);
    expect(w.values.body).toBe("edited text");
    expect(w.draftStatus).toBe("draft");
    expect(w.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect("draftValues" in w).toBe(false);
    // …and can still ask for what is on the site
    const pub = (await entryGet.run({ typeUid: "rv_post", id, published: "1" }, t.ctx)).entry;
    expect(pub.values.body).toBe("live text");
    expect(pub.draftStatus).toBe("draft");
  });

  it("goes live when published again — with everything derived from it", async () => {
    const { entry: tag } = await entryCreate.run({ typeUid: "rv_tag", values: { name: "news" } }, t.ctx);
    const id = await published({ title: "Second", body: "v1" });
    await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "v2 searchable-zebra", tags: [tag.id] } }, t.ctx);
    // a relation only in the saved changes is not in the public index yet
    const rels = () => t.db.select().from(entryRelations).where(eq(entryRelations.fromEntryId, id));
    expect(await rels()).toHaveLength(0);

    await publishEntry(t.ctx, "rv_post", id);
    const row = await stored(id);
    expect(row.status).toBe("published");
    expect(row.draftStatus).toBeNull();
    expect(row.draftValues).toBeNull();
    expect(row.values.body).toBe("v2 searchable-zebra");
    expect(row.searchText).toContain("searchable-zebra");
    expect(await rels()).toHaveLength(1);
    expect((await live(id)).body).toBe("v2 searchable-zebra");
    // nothing left to publish
    await expect(entryTransition.run({ typeUid: "rv_post", id, to: "published" }, t.ctx)).rejects.toThrow(/Already in 'published'/);
  });

  it("drops saved changes that equal what is live, and discards them on request", async () => {
    const id = await published({ title: "Third", body: "same" });
    await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "different" } }, t.ctx);
    // changing it back leaves nothing to publish
    const back = await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "same" } }, t.ctx);
    expect(back.entry.draftStatus).toBeNull();
    expect((await stored(id)).draftValues).toBeNull();

    await expect(entryDiscardDraft.run({ typeUid: "rv_post", id }, t.ctx)).rejects.toThrow(/no saved changes/);
    await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "throw me away" } }, t.ctx);
    const discarded = await entryDiscardDraft.run({ typeUid: "rv_post", id }, t.ctx);
    expect(discarded.entry.draftStatus).toBeNull();
    expect(discarded.entry.values.body).toBe("same");
    expect((await live(id)).body).toBe("same");
  });

  it("keeps the SEO record of a published entry in the saved changes too", async () => {
    const id = await published({ title: "Fourth" });
    await entrySetSeo.run({ typeUid: "rv_post", id, seo: { metaTitle: "Live title" } }, t.ctx);
    // the first SEO save on a published entry is a change like any other
    expect((await stored(id)).seo ?? null).toBeNull();
    expect((await working(id)).seo).toEqual({ metaTitle: "Live title" });
    await publishEntry(t.ctx, "rv_post", id);
    expect((await stored(id)).seo).toEqual({ metaTitle: "Live title" });

    await entrySetSeo.run({ typeUid: "rv_post", id, seo: { metaTitle: "Pending title" } }, t.ctx);
    expect((await stored(id)).seo).toEqual({ metaTitle: "Live title" });
    expect((await deliveryGet(dctx(), "rv_post", id)).entry.seo).toEqual({ metaTitle: "Live title" });
    expect((await working(id)).seo).toEqual({ metaTitle: "Pending title" });
    // an edit to the values keeps the pending SEO record
    await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "x" } }, t.ctx);
    expect((await working(id)).seo).toEqual({ metaTitle: "Pending title" });
  });

  it("taking the entry off the site leaves the working copy as the draft", async () => {
    const id = await published({ title: "Fifth", body: "was live" });
    await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "latest edit" } }, t.ctx);
    const out = await entryTransition.run({ typeUid: "rv_post", id, to: "draft", unpublish: true }, t.ctx);
    expect(out.entry.status).toBe("draft");
    const row = await stored(id);
    expect(row.status).toBe("draft");
    expect(row.values.body).toBe("latest edit");
    expect(row.draftStatus).toBeNull();
    await expect(deliveryGet(dctx(), "rv_post", id)).rejects.toThrow(/not found/i);
  });

  it("holds a unique value for the entry whose saved changes use it", async () => {
    const a = await published({ title: "Alpha", slug: "alpha" });
    await entryUpdate.run({ typeUid: "rv_post", id: a, values: { slug: "taken-soon" } }, t.ctx);
    await expect(entryCreate.run({ typeUid: "rv_post", values: { title: "Beta", slug: "taken-soon" } }, t.ctx)).rejects.toThrow(/validation failed/i);
    // and the live value is still Alpha's as well
    await expect(entryCreate.run({ typeUid: "rv_post", values: { title: "Gamma", slug: "alpha" } }, t.ctx)).rejects.toThrow(/validation failed/i);
  });

  it("lists the working copy, finds it by its new text, and filters on 'modified'", async () => {
    const id = await published({ title: "Listed" });
    await entryUpdate.run({ typeUid: "rv_post", id, values: { title: "Listed quokka-edit" } }, t.ctx);
    const found = await entryList.run({ typeUid: "rv_post", search: "quokka-edit" }, t.ctx);
    expect(found.items.map((i) => i.id)).toEqual([id]);
    expect(found.items[0]!.values.title).toBe("Listed quokka-edit");
    expect(found.items[0]!.draftStatus).toBe("draft");
    const modified = await entryList.run({ typeUid: "rv_post", status: "modified", pageSize: 100 }, t.ctx);
    expect(modified.items.some((i) => i.id === id)).toBe(true);
    expect(modified.items.every((i) => i.status === "published" && i.draftStatus)).toBe(true);
    const docs = await entryListByDocument.run({ typeUid: "rv_post", documentId: found.items[0]!.documentId }, t.ctx);
    expect(docs[0]!.values.title).toBe("Listed quokka-edit");
    expect(docs[0]!.draftStatus).toBe("draft");
  });

  it("shows the saved changes through delivery only with a draft token", async () => {
    const id = await published({ title: "Preview", body: "public" });
    await entryUpdate.run({ typeUid: "rv_post", id, values: { body: "being previewed" } }, t.ctx);
    expect((await deliveryGet(dctx(false), "rv_post", id)).values.body).toBe("public");
    expect((await deliveryGet(dctx(true), "rv_post", id)).values.body).toBe("being previewed");
    const items = (await deliveryList(dctx(true), "rv_post")).items;
    expect(items.find((i) => i.id === id)!.values.body).toBe("being previewed");
  });

  it("publish: true saves and publishes in one call — or saves nothing when publishing is refused", async () => {
    const id = await published({ title: "One call", body: "before" });
    const call = entryUpdate.run({ typeUid: "rv_post", id, values: { body: "after" }, publish: true }, t.ctx);
    const outcome = await call.then(() => "published" as const, (e: Error) => e.message);
    if (outcome === "published") {
      // a workflow that lets a draft be published directly
      expect((await live(id)).body).toBe("after");
      expect((await stored(id)).draftStatus).toBeNull();
    } else {
      // an approval workflow: changes are reviewed first — and the refused call left nothing behind
      expect(outcome).toMatch(/Transition not allowed: draft → published/);
      const row = await stored(id);
      expect(row.values.body).toBe("before");
      expect(row.draftStatus).toBeNull();
    }
  });

  it("an entry that is not published is saved as before", async () => {
    const { entry } = await entryCreate.run({ typeUid: "rv_post", values: { title: "Draft only" } }, t.ctx);
    const saved = await entryUpdate.run({ typeUid: "rv_post", id: entry.id, values: { body: "draft body" } }, t.ctx);
    expect(saved.entry.draftStatus ?? null).toBeNull();
    expect((await stored(entry.id)).values.body).toBe("draft body");
  });
});

describe("schema changes and saved changes", () => {
  it("renames a field inside the saved changes as well", async () => {
    await contentTypeCreate.run(
      { uid: "rv_note", name: "Note", definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "memo", type: "text" }] } },
      t.ctx,
    );
    const { entry } = await entryCreate.run({ typeUid: "rv_note", values: { title: "N", memo: "live memo" } }, t.ctx);
    await publishEntry(t.ctx, "rv_note", entry.id);
    await entryUpdate.run({ typeUid: "rv_note", id: entry.id, values: { memo: "pending memo" } }, t.ctx);
    await contentTypeUpdate.run(
      {
        uid: "rv_note",
        definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "remark", type: "text" }] },
        renames: { memo: "remark" },
      },
      t.ctx,
    );
    const [row] = await t.db.select().from(entries).where(and(eq(entries.id, entry.id)));
    expect(row!.values).toMatchObject({ remark: "live memo" });
    expect(row!.draftValues).toMatchObject({ remark: "pending memo" });
    expect(row!.status).toBe("published");
  });
});

describe("sameJson", () => {
  it("ignores key order and tells real differences", () => {
    expect(sameJson({ a: 1, b: [{ x: 1, y: 2 }] }, { b: [{ y: 2, x: 1 }], a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 1, b: null })).toBe(false);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameJson(null, undefined)).toBe(true);
  });
});
