/**
 * hikirobot requests (2026-12): a duplicated block must not keep its original's `_id`, and taxonomy nodes
 * keep an order among their siblings that can be set (admin drag, REST, MCP).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate, entryUpdate } from "../src/modules/entry/commands.js";
import { taxonomyCreate, taxonomyNodeCreate, taxonomyNodeMove, taxonomyNodeReorder, taxonomyNodeUpdate, taxonomyTree } from "../src/modules/taxonomy/commands.js";
import { orderNodes } from "../src/modules/taxonomy/order.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
type Block = { _id: string; __component: string; title?: string; inner?: Block[] };

beforeAll(async () => {
  t = await setupTestContext();
  await componentCreate.run({ uid: "bo.card", name: "Card", definition: { fields: [{ name: "title", type: "text" }] } }, t.ctx);
  await componentCreate.run({ uid: "bo.group", name: "Group", definition: { fields: [{ name: "title", type: "text" }, { name: "inner", type: "dynamic_zone", components: ["bo.card"] }] } }, t.ctx);
  await contentTypeCreate.run(
    { uid: "bo_page", name: "Page", definition: { displayField: "title", fields: [{ name: "title", type: "text" }, { name: "sections", type: "dynamic_zone", components: ["bo.card", "bo.group"] }] } },
    t.ctx,
  );
});
afterAll(async () => {
  await t.cleanup();
});

describe("block ids stay unique when a block is duplicated", () => {
  it("a copy that repeats its original's _id — and the ids of the blocks inside it — gets new ones; the original keeps its own", async () => {
    const { entry } = await entryCreate.run(
      { typeUid: "bo_page", values: { title: "P", sections: [{ __component: "bo.group", title: "G", inner: [{ __component: "bo.card", title: "a" }] }, { __component: "bo.card", title: "c" }] } },
      t.ctx,
    );
    const [group, card] = (entry.values as { sections: Block[] }).sections;
    // the editor duplicates the group: an exact copy, ids included, placed right after it
    const copy = JSON.parse(JSON.stringify(group)) as Block;
    const saved = await entryUpdate.run({ typeUid: "bo_page", id: entry.id, values: { sections: [group, copy, card] } }, t.ctx);
    const after = (saved.entry.values as { sections: Block[] }).sections;
    expect(after[0]!._id).toBe(group!._id);
    expect(after[0]!.inner![0]!._id).toBe(group!.inner![0]!._id);
    expect(after[1]!._id).not.toBe(group!._id);
    expect(after[1]!.inner![0]!._id).not.toBe(group!.inner![0]!._id);
    expect(after[2]!._id).toBe(card!._id);
    const all = [after[0]!._id, after[0]!.inner![0]!._id, after[1]!._id, after[1]!.inner![0]!._id, after[2]!._id];
    expect(new Set(all).size).toBe(all.length);
    // saving again changes nothing
    const again = await entryUpdate.run({ typeUid: "bo_page", id: entry.id, values: { sections: after } }, t.ctx);
    expect((again.entry.values as { sections: Block[] }).sections.map((b) => b._id)).toEqual(after.map((b) => b._id));
  });
});

describe("taxonomy nodes keep an order among their siblings", () => {
  const names = async () => (await taxonomyTree.run({ taxonomyUid: "bo_gnb" }, t.ctx)).map((n) => n.slug);
  const id: Record<string, string> = {};
  const make = async (slug: string, parent: string | null = null, position?: number) =>
    (id[slug] = (await taxonomyNodeCreate.run({ taxonomyUid: "bo_gnb", name: slug, slug, parentId: parent ? id[parent]! : null, entryComponentUid: null, ...(position !== undefined ? { position } : {}) }, t.ctx)).id);

  it("a new node goes after the last sibling, not to the front", async () => {
    await taxonomyCreate.run({ uid: "bo_gnb", name: "GNB" }, t.ctx);
    for (const slug of ["products", "company", "support"]) await make(slug);
    await make("robots", "products");
    await make("arms", "products");
    expect(await names()).toEqual(["products", "robots", "arms", "company", "support"]);
  });

  it("reorder sets the order of one parent's children; it must name exactly those children", async () => {
    await taxonomyNodeReorder.run({ taxonomyUid: "bo_gnb", parentId: null, nodeIds: [id.support!, id.products!, id.company!] }, t.ctx);
    expect(await names()).toEqual(["support", "products", "robots", "arms", "company"]);
    await taxonomyNodeReorder.run({ taxonomyUid: "bo_gnb", parentId: id.products!, nodeIds: [id.arms!, id.robots!] }, t.ctx);
    expect(await names()).toEqual(["support", "products", "arms", "robots", "company"]);
    await expect(taxonomyNodeReorder.run({ taxonomyUid: "bo_gnb", parentId: null, nodeIds: [id.support!, id.products!] }, t.ctx)).rejects.toThrow(/exactly the children/);
    await expect(taxonomyNodeReorder.run({ taxonomyUid: "bo_gnb", parentId: null, nodeIds: [id.support!, id.robots!, id.company!] }, t.ctx)).rejects.toThrow(/exactly the children/);
  });

  it("update takes a position; move puts the node after its new siblings unless told otherwise", async () => {
    await taxonomyNodeUpdate.run({ nodeId: id.company!, position: 0 }, t.ctx);
    // a tie with support (also 0) falls back to path order
    expect((await names()).slice(0, 2)).toEqual(["company", "support"]);
    await taxonomyNodeMove.run({ nodeId: id.support!, newParentId: id.products! }, t.ctx);
    expect(await names()).toEqual(["company", "products", "arms", "robots", "support"]);
    await taxonomyNodeMove.run({ nodeId: id.robots!, newParentId: null, position: 0 }, t.ctx);
    expect((await names())[0]).toBe("company"); // company 0, robots 0 → path order
    expect(await names()).toContain("robots");
  });

  it("with every position equal the order is the old path order", () => {
    const rows = [
      { id: "a", parentId: null, position: 0 },
      { id: "a1", parentId: "a", position: 0 },
      { id: "b", parentId: null, position: 0 },
      { id: "orphan", parentId: "gone", position: 0 },
    ];
    expect(orderNodes(rows).map((r) => r.id)).toEqual(["a", "a1", "b", "orphan"]);
  });
});
