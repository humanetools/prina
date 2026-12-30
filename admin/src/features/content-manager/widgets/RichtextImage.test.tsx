// @vitest-environment jsdom
/** Pictures in rich text: inserted at the cursor, described, changed, removed — and stored as the server's image node */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FieldType, type FieldDef } from "../../../api/types";
import { RichtextWidget } from "./RichtextWidget";

const A = { id: "11111111-1111-4111-8111-111111111111", filename: "a.png", mime: "image/png", alt: "A machine", downloadUrl: "/a.png" };
const B = { ...A, id: "22222222-2222-4222-8222-222222222222", filename: "b.png", alt: null };
let next: unknown = A;
vi.mock("../../media/AssetPickerModal", () => ({ AssetPickerModal: ({ onPick }: { onPick(a: unknown): void }) => <button onClick={() => onPick(next)}>pick</button> }));
vi.mock("../../../hooks/queries", () => ({ useAsset: () => ({ data: A }) }));
beforeAll(() => {
  // jsdom has no layout — the editor asks for it when it scrolls the selection into view
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterEach(cleanup);

const p = (text?: string) => ({ type: "paragraph", ...(text ? { content: [{ type: "text", text }] } : {}) });
const doc = (...content: object[]) => ({ type: "doc", content });
const open = async (value: unknown) => {
  const onChange = vi.fn();
  // the form gives back what the field wrote, as the entry page does
  const Form = () => {
    const [v, setV] = useState(value);
    return <RichtextWidget field={{ name: "body", type: FieldType.Richtext } as FieldDef} value={v} onChange={(x) => { onChange(x); setV(x); }} />;
  };
  render(<QueryClientProvider client={new QueryClient()}><Form /></QueryClientProvider>);
  await screen.findByLabelText("Insert picture");
  return () => (onChange.mock.lastCall![0] as { content: Array<{ type: string; attrs?: Record<string, unknown> }> } | null);
};
const pick = (asset: unknown, button = "Insert picture") => { next = asset; fireEvent.click(screen.getByLabelText(button)); fireEvent.click(screen.getByText("pick")); };

describe("a picture in the text", () => {
  it("goes in with the library's description, which can be written over", async () => {
    const last = await open(null);
    pick(A);
    expect(last()!.content).toEqual([{ type: "image", attrs: { src: null, alt: "A machine", assetId: A.id } }]);
    fireEvent.change(screen.getByLabelText("Alt text"), { target: { value: "Robot arm" } });
    // the picture stays selected while its description is typed
    fireEvent.change(screen.getByLabelText("Alt text"), { target: { value: "Robot arm at work" } });
    expect(last()!.content[0]!.attrs!.alt).toBe("Robot arm at work");
  });
  it("is changed and removed, the text around it untouched", async () => {
    const last = await open(doc(p("before"), p("after")));
    pick(A);
    expect(last()!.content.map((n) => n.type).filter((t) => t === "image")).toHaveLength(1);
    pick(B, "Change picture");
    expect(last()!.content.find((n) => n.type === "image")!.attrs).toEqual({ src: null, alt: "", assetId: B.id });
    fireEvent.click(screen.getByLabelText("Remove picture"));
    expect(last()!.content.filter((n) => n.type !== "paragraph" || "content" in n)).toMatchObject([p("before"), p("after")]);
    expect(screen.queryByLabelText("Alt text")).toBeNull();
  });
  it("a second one follows the one selected", async () => {
    const last = await open(null);
    pick(A); pick(B);
    expect(last()!.content.map((n) => n.attrs?.assetId)).toEqual([A.id, B.id]);
  });
  it("only pictures", async () => {
    await open(null);
    pick({ ...A, filename: "x.pdf", mime: "application/pdf" });
    expect(screen.queryByLabelText("Alt text")).toBeNull();
  });
});
