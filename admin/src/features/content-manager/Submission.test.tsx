// @vitest-environment jsdom
/**
 * What a visitor sent is text from a stranger (76-IMPL F3): shown as text, linked only where it is safe,
 * and kept from running as a formula when the list is exported.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { FieldType, type FieldDef } from "../../api/types";
import { csvCell } from "./SubmissionListPage";
import { ReadValue } from "./SubmissionPage";

afterEach(cleanup);
const field = (extra: Record<string, unknown>) => ({ name: "f", ...extra }) as unknown as FieldDef;
const show = (f: FieldDef, value: unknown) => render(<ReadValue field={f} value={value} />).container;

describe("a submitted value, read", () => {
  it("an address is something to press: mail, phone, and a web address that is http(s)", () => {
    expect(show(field({ type: FieldType.Text, format: "email" }), "a@example.com").querySelector("a")!.getAttribute("href")).toBe("mailto:a@example.com");
    expect(show(field({ type: FieldType.Text, format: "tel" }), "+82 (10) 1234-5678").querySelector("a")!.getAttribute("href")).toBe("tel:+821012345678");
    const web = show(field({ type: FieldType.Text, format: "url" }), "https://example.com/x").querySelector("a")!;
    expect(web.getAttribute("href")).toBe("https://example.com/x");
    expect(web.getAttribute("rel")).toMatch(/noopener/);
    expect(web.getAttribute("target")).toBe("_blank");
  });

  it("a web address field holding anything else is shown as text, not as a link", () => {
    // stored before the field got its format, or written by hand — never a link a click would run
    for (const v of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", " JAVASCRIPT:alert(1)"]) {
      const el = show(field({ type: FieldType.Text, format: "url" }), v);
      expect(el.querySelector("a"), v).toBeNull();
      expect(el.textContent).toBe(v);
    }
  });

  it("markup is text; long text keeps its lines; nothing sent reads as a dash", () => {
    const el = show(field({ type: FieldType.Text, multiline: true }), "<img src=x onerror=alert(1)>\nsecond line");
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelector(".sub-long")!.textContent).toBe("<img src=x onerror=alert(1)>\nsecond line");
    for (const v of [null, undefined, "", []]) expect(show(field({ type: FieldType.Text }), v).textContent).toBe("—");
  });

  it("choices read as chips, a tick as Yes or No", () => {
    const el = show(field({ type: FieldType.Enum, options: ["a", "b"], multiple: true }), ["a", "b"]);
    expect([...el.querySelectorAll(".chip")].map((c) => c.textContent)).toEqual(["a", "b"]);
    expect(show(field({ type: FieldType.Boolean }), true).textContent).toBe("Yes");
    expect(show(field({ type: FieldType.Boolean }), false).textContent).toBe("No");
  });
});

describe("a cell of the exported list", () => {
  it("text that a spreadsheet would run as a formula is kept text", () => {
    for (const v of ["=HYPERLINK(\"http://evil\")", "+1+1", "-2+3", "@SUM(A1)", "\tcmd"]) {
      expect(csvCell(v).replace(/^"/, "").startsWith("'"), v).toBe(true);
    }
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell(12)).toBe("12");
    expect(csvCell(-5)).toBe("-5"); // a number field's own value, not text
  });

  it("commas, quotes and line breaks stay inside one cell; a list becomes one cell", () => {
    expect(csvCell('a, "b"\nc')).toBe('"a, ""b""\nc"');
    expect(csvCell(["x", "y"])).toBe('"x, y"');
    expect(csvCell(null)).toBe("");
  });
});
