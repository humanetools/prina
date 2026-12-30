/**
 * Addresses in rich text (security review follow-up, 2026-12-14): a link or image address is followed by the
 * visitor's browser, so only the kinds a site may carry are saved, and only those are written out.
 */
import { describe, expect, it } from "vitest";
import { validateRichtext } from "../src/content/richtext/index.js";
import { richtextToHtml } from "../src/content/richtext/html.js";
import { isSafeImageSrc, isSafeLinkHref } from "../src/content/richtext/url-safety.js";

const linkDoc = (href: unknown) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "click", marks: [{ type: "link", attrs: { href } }] }] }],
});
const imageDoc = (src: unknown) => ({ type: "doc", content: [{ type: "image", attrs: { src, alt: "x" } }] });

describe("link addresses", () => {
  it.each([
    "https://example.com/a?b=1#c", "http://example.com", "HTTPS://EXAMPLE.COM", "mailto:hi@example.com", "tel:+82-2-123-4567",
    "/stories/kyoto", "#section", "?page=2", "../up", "page.html", "//cdn.example.com/x", "",
  ])("%s is allowed", (href) => expect(isSafeLinkHref(href)).toBe(true));

  it.each([
    "javascript:alert(1)", "JavaScript:alert(1)", "  javascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "file:///etc/passwd", "blob:https://x/1", "intent://x",
  ])("%j is refused", (href) => expect(isSafeLinkHref(href)).toBe(false));

  it("is not a string → refused", () => {
    expect(isSafeLinkHref(null)).toBe(false);
    expect(isSafeLinkHref({ toString: () => "https://x" })).toBe(false);
  });
});

describe("image addresses", () => {
  it.each(["https://example.com/a.png", "/img/a.png", "a.png", "data:image/png;base64,AAAA", "data:image/JPEG;base64,AAAA"])(
    "%s is allowed",
    (src) => expect(isSafeImageSrc(src)).toBe(true),
  );
  it.each(["javascript:alert(1)", "data:text/html;base64,AAAA", "data:image/svg+xml;base64,AAAA", "file:///x.png"])(
    "%s is refused",
    (src) => expect(isSafeImageSrc(src)).toBe(false),
  );
});

describe("saving", () => {
  it("a script link is refused with a message that says what is allowed", () => {
    const issues = validateRichtext(linkDoc("javascript:alert(document.cookie)"));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/link address must be http\(s\), mailto, tel/);
    expect(validateRichtext(linkDoc("java\tscript:alert(1)"))).toHaveLength(1);
  });
  it("ordinary links and images save as before", () => {
    expect(validateRichtext(linkDoc("https://example.com"))).toEqual([]);
    expect(validateRichtext(linkDoc("/stories/kyoto"))).toEqual([]);
    expect(validateRichtext(imageDoc("https://example.com/a.png"))).toEqual([]);
    expect(validateRichtext({ type: "doc", content: [{ type: "image", attrs: { assetId: "a1", src: null, alt: "" } }] })).toEqual([]);
  });
  it("a script image address is refused", () => {
    expect(validateRichtext(imageDoc("javascript:alert(1)"))[0]).toMatch(/image address must be/);
  });
});

describe("writing out HTML", () => {
  it("a script link already in the data comes out as its text, not as something to click", () => {
    const html = richtextToHtml(linkDoc("javascript:alert(document.cookie)"));
    expect(html).toBe("<p>click</p>");
    expect(html).not.toContain("javascript");
  });
  it("a bad link keeps its other marks; a good link is unchanged", () => {
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "vbscript:x" } }, { type: "bold" }] }] }] };
    expect(richtextToHtml(doc)).toBe("<p><strong>x</strong></p>");
    expect(richtextToHtml(linkDoc("https://example.com/?a=1&b=2"))).toBe('<p><a href="https://example.com/?a=1&amp;b=2">click</a></p>');
  });
  it("an image with a script address is left out", () => {
    expect(richtextToHtml(imageDoc("javascript:alert(1)"))).toBe("");
    expect(richtextToHtml(imageDoc("https://example.com/a.png"))).toBe('<img src="https://example.com/a.png" alt="x">');
  });
});
