// @vitest-environment jsdom
/** Entry widgets for the field options of 76-IMPL F0: a text field's format and an enum taking several options */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FieldType, type FieldDef } from "../../../api/types";
import { EnumWidget, TextWidget } from "./BasicWidgets";

afterEach(cleanup);

const field = (extra: Record<string, unknown>) => ({ name: "f", ...extra }) as unknown as FieldDef;

describe("EnumWidget", () => {
  const topics = field({ type: FieldType.Enum, options: ["news", "events", "jobs"], multiple: true });

  it("several options: one tick per option, and the value keeps the order the field defines", () => {
    const onChange = vi.fn();
    render(<EnumWidget field={topics} value={["jobs"]} onChange={onChange} />);
    expect((screen.getByLabelText("jobs") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("news") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText("news"));
    expect(onChange).toHaveBeenLastCalledWith(["news", "jobs"]);
  });

  it("several options: unticking the last one clears the field", () => {
    const onChange = vi.fn();
    render(<EnumWidget field={topics} value={["events"]} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText("events"));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("without the option it stays a single choice", () => {
    render(<EnumWidget field={field({ type: FieldType.Enum, options: ["a", "b"] })} value="b" onChange={() => {}} />);
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("b");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("TextWidget", () => {
  it("picks the input for the field's format", () => {
    const { rerender } = render(<TextWidget field={field({ type: FieldType.Text, format: "email" })} value={null} onChange={() => {}} />);
    expect((screen.getByRole("textbox") as HTMLInputElement).type).toBe("email");
    rerender(<TextWidget field={field({ type: FieldType.Text })} value={null} onChange={() => {}} />);
    expect((screen.getByRole("textbox") as HTMLInputElement).type).toBe("text");
  });
});
