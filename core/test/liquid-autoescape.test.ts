/**
 * Template output is HTML-escaped (2026-12-14): a value typed into an entry is text, so `{{ value }}` writes
 * text even when the template forgot `| escape`. What templates already write must come out the same.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { escapeOutput, renderLiquid } from "../src/delivery/liquid.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let ctx: TestContext;
beforeAll(async () => { ctx = await setupTestContext(); });
afterAll(async () => ctx.cleanup());
afterEach(() => { delete process.env.PRINA_TEMPLATE_AUTOESCAPE; });

const render = (liquid: string, scope: Record<string, unknown>) => renderLiquid({ liquid, scope: scope as never, storage: ctx.services.storage });
const ATTACK = `<script>alert(1)</script>`;

describe("escapeOutput", () => {
  it("escapes markup characters and leaves existing entities alone", () => {
    expect(escapeOutput(`a < b & c > "d" 'e'`)).toBe("a &lt; b &amp; c &gt; &#34;d&#34; &#39;e&#39;");
    // already escaped (by `| escape`, or stored that way): the same text, not &amp;lt;
    expect(escapeOutput("Tom &amp; Jerry &lt;3 &#39;x&#39; &quot;y&quot; &#x27; &nbsp;")).toBe("Tom &amp; Jerry &lt;3 &#39;x&#39; &quot;y&quot; &#x27; &nbsp;");
    // an ampersand that only looks like one
    expect(escapeOutput("R&D; AT&T &; &#; &123")).toBe("R&amp;D; AT&amp;T &amp;; &amp;#; &amp;123");
  });
  it("prints what liquid would print for non-strings", () => {
    expect(escapeOutput(null)).toBe("");
    expect(escapeOutput(undefined)).toBe("");
    expect(escapeOutput(42)).toBe("42");
    expect(escapeOutput(true)).toBe("true");
    expect(escapeOutput(["a", "<b>", 3])).toBe("a&lt;b&gt;3");
  });
});

describe("templates", () => {
  it("a value without `| escape` comes out as text, in an element and in an attribute", async () => {
    const html = await render(`<p>{{ values.note }}</p><a title="{{ values.note }}">x</a>`, { values: { note: `${ATTACK} "q"` } });
    expect(html).toBe(`<p>&lt;script&gt;alert(1)&lt;/script&gt; &#34;q&#34;</p><a title="&lt;script&gt;alert(1)&lt;/script&gt; &#34;q&#34;">x</a>`);
    expect(html).not.toContain("<script>");
  });

  it("what templates already write is unchanged: `| escape` is not escaped twice, wherever it sits", async () => {
    const scope = { values: { title: `Tom & Jerry <3 "x"`, n: 7, slug: "kyoto-in-the-blue-hour" } };
    const tpl = `<h1>{{ values.title | escape }}</h1><i>{{ values.title | escape | upcase }}</i><b data-n="{{ values.n }}" id="{{ values.slug }}">{{ values.n | plus: 1 }}</b>`;
    const on = await render(tpl, scope);
    process.env.PRINA_TEMPLATE_AUTOESCAPE = "off";
    const off = await render(tpl, scope);
    expect(on).toBe(off);
    expect(on).toContain("Tom &amp; Jerry &lt;3 &#34;x&#34;");
    expect(on).not.toContain("&amp;amp;");
  });

  it("markup on purpose: `| raw`, and the filters that make markup themselves", async () => {
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a < b" }] }] };
    const html = await render(
      `{{ values.embed | raw }}|{{ values.body | richtext_to_html }}|{{ values.lines | newline_to_br }}`,
      { values: { embed: `<iframe src="https://x"></iframe>`, body: doc, lines: "one <b>\ntwo" } },
    );
    expect(html).toBe(`<iframe src="https://x"></iframe>|<p>a &lt; b</p>|one &lt;b&gt;<br />\ntwo`);
  });

  it("markup the template built itself (capture) is written out as it is — its values were escaped inside", async () => {
    const tpl = `{% capture link %}<a href="/x">{{ values.t }}</a>{% endcapture %}{{ link }}|{{ link | strip }}|{% assign l2 = link | strip %}{{ l2 }}`;
    const one = `<a href="/x">T&amp;C &lt;b&gt;</a>`;
    expect(await render(tpl, { values: { t: "T&C <b>" } })).toBe(`${one}|${one}|${one}`);
  });

  it("captured markup joined with append / prepend stays markup; joined with a raw value it does not", async () => {
    const tpl = `{% capture a %}<i>{{ values.t }}</i>{% endcapture %}{% capture b %}<b>x</b>{% endcapture %}` +
      `{% assign all = "" | append: a | append: b | prepend: "ok " %}{{ all }}|{% assign bad = a | append: values.raw %}{{ bad }}`;
    expect(await render(tpl, { values: { t: "1<2", raw: "<script>x</script>" } })).toBe(
      `ok <i>1&lt;2</i><b>x</b>|&lt;i&gt;1&lt;2&lt;/i&gt;&lt;script&gt;x&lt;/script&gt;`,
    );
  });

  it("rich text kept in a variable first is still markup; a link put into an escaped sentence stays a link", async () => {
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a < b" }] }] };
    const tpl =
      `{%- assign rich = values.body | richtext_to_html | strip -%}{% if rich != "" %}<div>{{ rich }}</div>{% endif %}` +
      `{%- assign text = values.consent | escape -%}{%- assign label = values.label | escape -%}` +
      `{%- capture link -%}<a href="{{ values.href | escape }}">{{ label }}</a>{%- endcapture -%}` +
      `{%- assign text = text | replace_first: label, link -%}<span>{{ text }}</span>`;
    expect(await render(tpl, { values: { body: doc, consent: "Agree to the Privacy & Terms <now>.", label: "Privacy & Terms", href: "/privacy" } })).toBe(
      `<div><p>a &lt; b</p></div><span>Agree to the <a href="/privacy">Privacy &amp; Terms</a> &lt;now&gt;.</span>`,
    );
  });

  it("replace does not make raw text trusted, and markup with a quote or bracket taken out is not trusted", async () => {
    const tpl =
      `{% capture m %}<a title="{{ values.t }}">x</a>{% endcapture %}` +
      `{{ values.raw | replace: "a", m }}|{{ m | remove: '"' }}|{{ m | replace: "x", "y" }}`;
    const html = await render(tpl, { values: { t: "t onmouseover=alert(1)", raw: "<i>a</i>" } });
    const [first, second, third] = html.split("|");
    expect(first).not.toContain("<i>"); // raw text stays text even with markup put into it
    expect(second).not.toContain("<a "); // the quote was taken out of the markup: written as text
    expect(third).toBe(`<a title="t onmouseover=alert(1)">y</a>`); // harmless swap inside markup
  });

  it("a captured value written with `| escape` is the same text as before (no &amp;amp;)", async () => {
    const tpl = `{% capture c %}{{ values.city }}, {{ values.country }}{% endcapture %}<p>{{ c | escape }}</p><p>{{ c }}</p>`;
    expect(await render(tpl, { values: { city: "A&B", country: `C "D"` } })).toBe(`<p>A&amp;B, C &#34;D&#34;</p><p>A&amp;B, C &#34;D&#34;</p>`);
  });

  it("a value that equals no captured markup is escaped even when it looks like markup", async () => {
    const tpl = `{% capture m %}<b>{{ values.t }}</b>{% endcapture %}{{ m }}{{ values.evil }}`;
    expect(await render(tpl, { values: { t: "x", evil: "<b>y</b><script>1</script>" } })).toBe(`<b>x</b>&lt;b&gt;y&lt;/b&gt;&lt;script&gt;1&lt;/script&gt;`);
  });

  it("inside <script> and <style> nothing is entity-escaped — JSON and code stay intact — but the element cannot be closed", async () => {
    const tpl =
      `<script type="application/json">{{ values.data | json }}</script>` +
      `{% capture src %}{"home":"{{ values.home }}"}{% endcapture %}<script type="application/json">{{ src | replace: "<", "\\u003c" }}</script>` +
      `<script type="text/plain">{{ values.code }}</script><style>.a > .b { color: {{ values.color }} }</style>`;
    const html = await render(tpl, { values: { data: { t: `a "q" & </script><script>alert(1)` }, home: "Home", code: `if (a < b && c > "d") go();`, color: "red" } });
    expect(html).not.toMatch(/<\/script><script>alert/);
    const first = /^<script type="application\/json">(.*?)<\/script>/.exec(html)![1]!;
    expect(JSON.parse(first)).toEqual({ t: `a "q" & </script><script>alert(1)` });
    expect(html).toContain(`<script type="application/json">{"home":"Home"}</script>`);
    expect(html).toContain(`<script type="text/plain">if (a < b && c > "d") go();</script>`);
    expect(html).toContain(`<style>.a > .b { color: red }</style>`);
  });

  it("the same output outside a script is escaped; a partial's script is handled like a template's", async () => {
    const partials = new Map([["p", `<script type="application/json">{{ blk.v }}</script><i>{{ blk.v }}</i>`]]);
    const html = await renderLiquid({ liquid: `{% render 'p' with values.b as blk %}`, scope: { values: { b: { v: `{"a":"<x>"}` } } } as never, storage: ctx.services.storage, partials });
    expect(html).toBe(`<script type="application/json">{"a":"<x>"}</script><i>{&#34;a&#34;:&#34;&lt;x&gt;&#34;}</i>`);
  });

  it("asset_url output is an address, escaped like any attribute value", async () => {
    const html = await render(`<img src="{{ values.img | asset_url: 800 }}">`, { values: { img: "11111111-1111-1111-1111-111111111111" } });
    expect(html).toBe(`<img src="/delivery/assets/11111111-1111-1111-1111-111111111111?w=800">`);
  });

  it("PRINA_TEMPLATE_AUTOESCAPE=off restores the old behavior", async () => {
    process.env.PRINA_TEMPLATE_AUTOESCAPE = "off";
    expect(await render(`<p>{{ values.note }}</p>`, { values: { note: "<b>bold</b>" } })).toBe("<p><b>bold</b></p>");
  });
});
