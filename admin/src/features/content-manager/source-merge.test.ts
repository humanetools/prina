/** "Use English value" puts in what changed in English and leaves the rest of the translation alone */
import { describe, expect, it } from "vitest";
import { FieldType, type ComponentDef, type FieldDef } from "../../api/types";
import { sourceValueFor } from "./source-merge";

const f = (name: string, type: string, extra: object = {}) => ({ name, type, ...extra }) as unknown as FieldDef;
const comp = (uid: string, fields: FieldDef[]) => ({ uid, name: uid, definition: { fields } }) as unknown as ComponentDef;
const components = [
  comp("c.link", [f("label", FieldType.Text), f("path", FieldType.Text)]),
  comp("c.hero", [f("title", FieldType.Text), f("image", FieldType.Media), f("link", FieldType.Component, { component: "c.link" })]),
  comp("c.chips", [f("chips", FieldType.Component, { component: "c.link", repeatable: true })]),
];
const zone = f("sections", FieldType.DynamicZone), one = f("search", FieldType.Component, { component: "c.hero" });
const use = (field: FieldDef, was: unknown, now: unknown, mine: unknown) => sourceValueFor(field, was, now, mine, components);

describe("one component", () => {
  const was = { title: "Search", image: "img-1", link: { label: "Go", path: "/en/search" } };
  const mine = { _id: "m", title: "検索", image: "img-1", link: { label: "移動", path: "/jp/search" } };
  it("only the picture changed: the words and the path of this language stay", () => {
    expect(use(one, was, { ...was, image: "img-2" }, mine)).toEqual({ value: { ...mine, image: "img-2" }, whole: false });
  });
  it("one value of a part inside changed", () => {
    expect(use(one, was, { ...was, link: { label: "Find", path: "/en/search" } }, mine).value).toEqual({ ...mine, link: { label: "Find", path: "/jp/search" } });
  });
  it("a value emptied in the source is emptied", () => {
    expect(use(one, was, { ...was, image: null }, mine).value).toEqual({ ...mine, image: null });
  });
});

describe("sections", () => {
  const hero = (id: string | undefined, title: string, image = "i") => ({ ...(id ? { _id: id } : {}), __component: "c.hero", title, image, link: null });
  const chips = (id: string | undefined, ...labels: string[]) => ({ ...(id ? { _id: id } : {}), __component: "c.chips", chips: labels.map((label) => ({ label, path: "/" })) });
  it("a change in one section leaves the headings of the others", () => {
    const was = [hero("a", "Guide"), chips("b", "All")], mine = [hero("a", "Leitfaden"), chips("b", "Alle")];
    const now = [hero("a", "Guide"), chips("b", "All", "New")];
    expect(use(zone, was, now, mine).value).toEqual([mine[0], { ...mine[1], chips: [{ label: "Alle", path: "/" }, { label: "New", path: "/" }] }]);
  });
  it("added, removed and moved", () => {
    const was = [hero("a", "A"), hero("b", "B"), hero("c", "C")], mine = [hero("a", "가"), hero("b", "나"), hero("c", "다")];
    expect(use(zone, was, [hero("c", "C"), hero("a", "A"), hero("d", "D")], mine).value).toEqual([mine[2], mine[0], hero("d", "D")]);
  });
  it("a section only this language has stays after the one it followed; one it left out does not come back", () => {
    const was = [hero("a", "A"), hero("b", "B"), hero("c", "C")];
    const own = hero("x", "우리만");
    const mine = [hero("a", "가"), own, hero("c", "다")];
    const now = [hero("a", "A"), hero("b", "B2"), hero("c", "C", "i2")];
    expect(use(zone, was, now, mine).value).toEqual([mine[0], own, { ...mine[2], image: "i2" }]);
  });
  it("without ids, the same sections in the same places are the same sections", () => {
    const was = [hero(undefined, "A"), chips(undefined, "All")], mine = [hero("m1", "가"), chips("m2", "전체")];
    expect(use(zone, was, [hero(undefined, "A", "i2"), chips(undefined, "All")], mine).value).toEqual([{ ...mine[0], image: "i2" }, mine[1]]);
  });
  it("sections that cannot be told apart: the whole value, and it says so", () => {
    const was = [hero(undefined, "A"), chips(undefined, "All")], now = [hero(undefined, "A2"), chips(undefined, "All")];
    expect(use(zone, was, now, [chips(undefined, "전체")])).toEqual({ value: now, whole: true });
  });
});

describe("plain values and lists", () => {
  it("a text is the source's text; a list takes what joined and drops what left", () => {
    expect(use(f("t", FieldType.Text), "a", "b", "가")).toEqual({ value: "b", whole: false });
    const media = f("m", FieldType.Media, { multiple: true });
    expect(use(media, [{ id: "1", alt: "one" }, "2"], [{ id: "1", alt: "one" }, "3"], [{ id: "1", alt: "하나" }, "2", "9"]).value).toEqual([{ id: "1", alt: "하나" }, "3", "9"]);
  });
  it("nothing here yet: the source value", () => expect(use(zone, [], [{ _id: "a", __component: "c.hero" }], null).value).toEqual([{ _id: "a", __component: "c.hero" }]));
});
