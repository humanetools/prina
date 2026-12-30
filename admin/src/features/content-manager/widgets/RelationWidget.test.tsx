// @vitest-environment jsdom
/** Relation field: same language, found by title past the first page, linked entries always by name */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { FieldType, type FieldDef } from "../../../api/types";
import { EntryLocaleContext } from "../EntryLocaleContext";
import { RelationWidget } from "./RelationWidget";

type E = { id: string; locale: string; documentId: string; status: string; values: { title: string } };
let entries: E[] = [];
const asked: Array<Record<string, string>> = [];
vi.mock("../../../hooks/queries", () => ({
  useContentTypes: () => ({ data: [{ uid: "news", name: "News", definition: { displayField: "title", fields: [{ name: "title", type: "text" }] } }] }),
  // the list API, as far as this field uses it
  useEntries: (uid: string | undefined, q: Record<string, string>) => {
    if (!uid) return { data: undefined };
    asked.push(q);
    const term = q["filters[title][$contains]"]?.toLowerCase();
    const all = entries.filter((e) => (!q.ids || q.ids.split(",").includes(e.id)) && (!q.locale || e.locale === q.locale) && (!term || e.values.title.toLowerCase().includes(term)));
    return { data: { items: all.slice(0, Number(q.pageSize)), pagination: { total: all.length } } };
  },
}));
const entry = (n: number, locale = "en"): E => ({ id: `${locale}-${n}`, locale, documentId: `d${n}`, status: "published", values: { title: `${locale} story ${n}` } });
beforeEach(() => { entries = Array.from({ length: 150 }, (_, i) => [entry(i), entry(i, "de")]).flat(); asked.length = 0; });
afterEach(cleanup);

const open = (value: unknown, kind = "manyToMany", locale = "en") => {
  const onChange = vi.fn();
  render(<MemoryRouter><EntryLocaleContext.Provider value={locale}>
    <RelationWidget field={{ name: "news", type: FieldType.Relation, target: "news", relationKind: kind } as unknown as FieldDef} value={value} onChange={onChange} self={{ id: "en-3", documentId: "d3" }} />
  </EntryLocaleContext.Provider></MemoryRouter>);
  return { onChange, input: screen.getByRole("combobox") };
};
const options = () => screen.queryAllByRole("option").map((o) => o.textContent);

describe("relation field", () => {
  it("offers entries of the edited language only, never itself", () => {
    const { input } = open(null);
    fireEvent.focus(input);
    expect(options().length).toBe(49);
    expect(options().every((t) => t!.startsWith("en "))).toBe(true);
    expect(options()).not.toContain("en story 3");
    screen.getByText("Show more (50 of 150)");
  });
  it("finds an entry far past the first hundred by its title and links it", async () => {
    const { input, onChange } = open(["en-1"]);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "story 149" } });
    await waitFor(() => expect(options()).toEqual(["en story 149"]));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["en-1", "en-149"]);
  });
  it("what is linked shows its title wherever it stands; another language is marked, not dropped", () => {
    const { onChange } = open(["en-140", "de-7", "gone-1"]);
    screen.getByText("en story 140");
    expect(screen.getByText("de story 7").parentElement!.textContent).toContain("de");
    screen.getByText("Entry not found (gone-1)");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Remove en story 140"));
    expect(onChange).toHaveBeenCalledWith(["de-7", "gone-1"]);
  });
  it("searching for what is linked says so", async () => {
    const { input } = open(["en-149"]);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "story 149" } });
    await screen.findByText("Already linked");
  });
  it("the list is drawn outside the card, which clips what sticks out of it", () => {
    const { input } = open(null);
    fireEvent.focus(input);
    expect(screen.getByRole("listbox").parentElement).toBe(document.body);
    fireEvent.blur(input);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  it("one link: picking replaces it", () => {
    const { input, onChange } = open("en-1", "manyToOne");
    fireEvent.focus(input);
    fireEvent.click(screen.getByText("en story 5"));
    expect(onChange).toHaveBeenCalledWith("en-5");
  });
  it("a type with nothing in this language offers what there is, and says so", () => {
    const { input } = open(null, "manyToMany", "ja");
    fireEvent.focus(input);
    screen.getByText(/Nothing in this language yet/);
    expect(options().length).toBeGreaterThan(0);
  });
});
