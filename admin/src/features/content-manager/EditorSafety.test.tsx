// @vitest-environment jsdom
/** 88-IMPL — what a language switch, a slow list, a trash click and a refused save look like in the form */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FieldType, type FieldDef } from "../../api/types";
import { ConfirmHost } from "../../components/common/ConfirmDialog";
import { allows } from "../../hooks/usePermissions";
import { sameValue } from "../../hooks/useOutsideChange";
import { FieldProblemsContext } from "./fieldPath";
import { FieldRow } from "./widgets/FieldRow";
import { hasContent } from "./widgets/ComponentWidget";

vi.mock("../../auth/AuthProvider", () => ({ useAuth: () => ({ state: { status: "anon" } }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const zone = { name: "sections", label: "Sections", type: FieldType.DynamicZone, components: ["c.text"] } as unknown as FieldDef;
const comp = { uid: "c.text", name: "Text", definition: { fields: [{ name: "body", type: FieldType.Richtext }, { name: "data", type: FieldType.Json }] } };

function show(first: unknown, opts: { components?: unknown[]; problems?: Map<string, string> } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (opts.components !== undefined || !("components" in opts)) qc.setQueryData(["components"], opts.components ?? [comp]);
  let put: (v: unknown) => void = () => {};
  const seen: unknown[] = [];
  function Host() {
    const [value, set] = useState(first);
    put = set;
    return <FieldRow field={zone} value={value} onChange={(v) => { seen.push(v); set(v); }} />;
  }
  const view = render(
    <QueryClientProvider client={qc}><FieldProblemsContext.Provider value={opts.problems ?? null}><Host /></FieldProblemsContext.Provider><ConfirmHost /></QueryClientProvider>,
  );
  return { ...view, seen, put: (v: unknown) => put(v) };
}
const body = (c: HTMLElement) => c.querySelector(".ProseMirror")?.textContent;

describe("rich text and JSON inside a section", () => {
  it("show the other language's text when the value changes from outside, and write nothing by themselves", async () => {
    const v = show([{ __component: "c.text", body: doc("한국어 본문"), data: { a: 1 } }]);
    await waitFor(() => expect(body(v.container)).toBe("한국어 본문"));
    v.put([{ __component: "c.text", body: doc("English body"), data: { a: 2 } }]);
    await waitFor(() => expect(body(v.container)).toBe("English body"));
    expect(v.container.querySelector<HTMLTextAreaElement>("textarea.json-area")!.value).toContain("2");
    expect(v.seen).toEqual([]);
  });
  it("follow their section when it moves", async () => {
    const v = show([{ __component: "c.text", body: doc("one") }, { __component: "c.text", body: doc("two") }]);
    await waitFor(() => expect(body(v.container)).toBe("one"));
    fireEvent.click(screen.getAllByTitle("Move down")[0]!);
    await waitFor(() => expect([...v.container.querySelectorAll(".ProseMirror")].map((e) => e.textContent)).toEqual(["two", "one"]));
  });
  it("key order and null against absent are not a change", () => {
    expect(sameValue({ a: 1, b: { c: null } }, { b: {}, a: 1 })).toBe(true);
    expect(sameValue(doc("a"), doc("b"))).toBe(false);
    expect(sameValue([1, 2], [1])).toBe(false);
  });
});

describe("a section", () => {
  it("whose component list is still loading says so, not 'not found'", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const v = show([{ __component: "c.text" }], { components: undefined });
    expect(v.container.textContent).toContain("Loading fields…");
    expect(v.container.textContent).not.toMatch(/not found|no longer exists/);
  });
  it("is not removed without asking when it has content; an empty one goes at once", async () => {
    const v = show([{ __component: "c.text", body: doc("keep me") }, { __component: "c.text", _id: "x", body: null }]);
    fireEvent.click(screen.getAllByTitle(/remove|delete/i)[1]!);
    await waitFor(() => expect(v.seen).toHaveLength(1));
    fireEvent.click(screen.getAllByTitle(/remove|delete/i)[0]!);
    await screen.findByText(/Remove 'Text' and everything in it/);
    fireEvent.click(screen.getByText("Cancel"));
    await new Promise((r) => setTimeout(r, 20));
    expect(v.seen).toHaveLength(1);
    fireEvent.click(screen.getAllByTitle(/remove|delete/i)[0]!);
    fireEvent.click(await screen.findByText("Remove"));
    await waitFor(() => expect(v.seen.at(-1)).toBeNull());
  });
  it("counts defaults and switches left off as empty", () => {
    const fields = [{ name: "size", type: FieldType.Enum, default: "m" }] as unknown as FieldDef[];
    expect([hasContent({ size: "m", on: false, list: [{}] }, fields), hasContent({ size: "l" }, fields), hasContent({ list: [{ t: "x" }] }, fields)]).toEqual([false, true, true]);
  });
  it("a refused field says what is wrong, right there", () => {
    const v = show([{ __component: "c.text" }], { problems: new Map([["sections[0].body", "needs at least 2 items — it has 1"]]) });
    expect(v.container.querySelector('[data-path="sections[0].body"] .field-missing')!.textContent).toBe("Needs at least 2 items — it has 1");
    expect(v.container.textContent).toContain("1 to fix");
  });
});

it("rights: prefixes, everything, languages, and a server that does not send them", () => {
  const rows = [{ action: "publish", subject: "content:*", locales: ["ko"] }];
  expect([allows(rows, "publish", "content:page"), allows(rows, "publish", "content:page", "en"), allows(rows, "read", "system:mcp"), allows("all", "x", "y"), allows(undefined, "x", "y")]).toEqual([true, false, false, true, true]);
});
