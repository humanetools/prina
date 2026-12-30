import { describe, expect, it } from "vitest";
import { compareTexts } from "../../lib/compare-text";
import { compareBlocks, richtextLines, sameValue } from "./source-compare";

const p = (text: string, marks?: unknown[]) => ({ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });

describe("text", () => {
  it("marks the words that differ", () => {
    const { rows } = compareTexts("30,000원 이상 무료", "50,000원 이상 무료");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.left!.filter((x) => !x.same).map((x) => x.text)).toEqual(["30"]);
    expect(rows[0]!.right!.filter((x) => !x.same).map((x) => x.text)).toEqual(["50"]);
  });
  it("a rich text document reads as its lines, lists and tables included; marks alone change nothing in it", () => {
    const doc = { type: "doc", content: [p("하나"), { type: "bulletList", content: [{ type: "listItem", content: [p("둘")] }] }, { type: "paragraph" }, { type: "image", attrs: { alt: "그림" } }] };
    expect(richtextLines(doc)).toBe("하나\n둘\n[image: 그림]");
    expect(richtextLines({ type: "doc", content: [p("하나", [{ type: "bold" }])] })).toBe("하나");
    expect(richtextLines(null)).toBe("");
  });
});

describe("blocks", () => {
  const b = (id: string | null, t: string, c = "ds.a") => ({ ...(id ? { _id: id } : {}), __component: c, t });
  const kinds = (r: ReturnType<typeof compareBlocks>) => r.changes.map((c) => [c.kind, c.at]);

  it("moving blocks is an order, not a removal and an addition", () => {
    const r = compareBlocks([b("1", "a"), b("2", "b"), b("3", "c")], [b("3", "c"), b("1", "a"), b("2", "b")]);
    expect([kinds(r), r.reordered, r.same]).toEqual([[], true, 3]);
  });
  it("an insertion leaves the blocks after it alone; a block follows its id when it moves and changes", () => {
    const r = compareBlocks([b("1", "a"), b("2", "b")], [b("9", "new"), b("1", "a"), b("2", "B")]);
    expect([kinds(r), r.reordered, r.same]).toEqual([[["added", 1], ["changed", 3]], false, 1]);
  });
  it("without ids: equal ones first, then the same place and kind; the rest came or went", () => {
    const r = compareBlocks([b(null, "a"), b(null, "b"), b(null, "x", "ds.z")], [b(null, "a"), b(null, "B"), b(null, "y")]);
    expect(kinds(r)).toEqual([["changed", 2], ["added", 3], ["removed", 3]]);
  });
  it("a single component is one block, added when there was none", () => {
    expect(kinds(compareBlocks({ t: "a" }, { t: "b" }))).toEqual([["changed", 1]]);
    expect(kinds(compareBlocks(null, { t: "b" }))).toEqual([["added", 1]]);
  });
  it("ids, key order and empties do not make a difference", () => {
    expect(sameValue({ _id: "1", a: 1, b: "" }, { a: 1, _id: "2" })).toBe(true);
    expect(sameValue([], null)).toBe(true);
    expect(sameValue(false, null)).toBe(true);
    expect(sameValue(0, null)).toBe(false);
  });
});
