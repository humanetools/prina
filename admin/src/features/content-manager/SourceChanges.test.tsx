// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FieldType, type FieldDef, type SourceChange } from "../../api/types";
import { SourceChangeBox, SourceChangesBar, type SourceBoxProps } from "./SourceChanges";

afterEach(cleanup);
const change = (extra: Partial<SourceChange> = {}): SourceChange => ({ field: "title", state: "open", was: "3만원 이상 무료", now: "5만원 이상 무료", at: "2026-12-24T01:00:00Z", by: "kim", ...extra });
const text = { name: "title", type: FieldType.Text } as FieldDef;
const box = (extra: Partial<SourceBoxProps> = {}) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  const props: SourceBoxProps = { change: change(), field: text, mine: "Free over 30,000 won", language: "Korean", pending: false, live: true, onUse: vi.fn(), onDismiss: vi.fn(async () => {}), ...extra };
  return { props, ...render(<QueryClientProvider client={qc}><SourceChangeBox {...props} /></QueryClientProvider>) };
};
const marks = (el: Element) => [...el.querySelectorAll("mark")].map((m) => m.textContent);

describe("the box under a field", () => {
  it("shows the source before and now with what differs marked, who and when", () => {
    const { container } = box();
    expect(container.querySelector(".was")!.textContent).toBe("3만원 이상 무료");
    expect(container.querySelector(".now")!.textContent).toBe("5만원 이상 무료");
    expect([marks(container.querySelector(".was")!), marks(container.querySelector(".now")!)]).toEqual([["3만원"], ["5만원"]]);
    expect(container.textContent).toContain("Korean changed");
    expect(container.textContent).toContain("kim");
  });

  it("a long text shows the lines that changed, and all of it on demand", () => {
    const { container } = box({ change: change({ was: "a\nb\nc", now: "a\nB\nc" }) });
    expect(container.querySelector(".now")!.textContent).toBe("B");
    fireEvent.click(screen.getByText(/Show the whole text \(2/));
    expect(container.querySelector(".now")!.textContent).toBe("aBc");
  });

  it("numbers, switches and rich text formatting are told in words", () => {
    expect(box({ change: change({ was: 0, now: null }), field: { name: "n", type: FieldType.Number } as FieldDef }).container.querySelector(".was")!.textContent).toBe("0");
    cleanup();
    expect(box({ change: change({ was: null, now: true }), field: { name: "b", type: FieldType.Boolean } as FieldDef }).container.querySelector(".was")!.textContent).toBe("Off");
    cleanup();
    const doc = (marks: unknown[]) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks }] }] });
    box({ change: change({ was: doc([]), now: doc([{ type: "bold" }]) }), field: { name: "r", type: FieldType.Richtext } as FieldDef });
    screen.getByText(/only its formatting changed/);
  });

  it("the buttons fill the field or dismiss; translation is offered only where there is text to translate", async () => {
    const { props } = box();
    expect(screen.queryByText("Translate with AI")).toBeNull();
    fireEvent.click(screen.getByText("Use Korean value"));
    expect(props.onUse).toHaveBeenCalledWith("5만원 이상 무료");
    fireEvent.click(screen.getByText("Dismiss"));
    await waitFor(() => expect(props.onDismiss).toHaveBeenCalled());
    cleanup();
    box({ onTranslate: async () => "comes out the same" });
    fireEvent.click(screen.getByText("Translate with AI"));
    await screen.findByText("comes out the same");
  });

  it("keeps the comparison while the field is being edited, and says what is left to do", () => {
    const { container } = box({ pending: true });
    expect(container.querySelector(".was")).not.toBeNull();
    screen.getByText("Edited — save, then re-publish.");
    expect(screen.queryByText("Dismiss")).toBeNull();
    cleanup();
    expect(box({ change: change({ state: "edited" }) }).container.textContent).toContain("re-publish to finish");
  });

  it("does not show what the person may not read", () => {
    const { container } = box({ change: change({ hidden: true, was: null, now: null }) });
    expect(container.querySelector(".was")).toBeNull();
    expect(screen.queryByText("Use Korean value")).toBeNull();
    screen.getByText("Dismiss");
  });
});

describe("the bar above the form", () => {
  const bar = (changes: SourceChange[], onJump = vi.fn()) => ({ onJump, ...render(<SourceChangesBar changes={changes} language="Korean" labelOf={(c) => c.field} onJump={onJump} onDismissAll={() => {}} />) });
  it("names the open ones and goes to them; edited ones are not counted", () => {
    const { onJump } = bar([change(), change({ field: "price" }), change({ field: "body", state: "edited" })]);
    screen.getByText("2 fields changed in Korean");
    fireEvent.click(screen.getByText("price"));
    expect(onJump.mock.calls[0]![0].field).toBe("price");
    cleanup();
    expect(bar([change({ state: "edited" })]).container.innerHTML).toBe("");
  });
});
