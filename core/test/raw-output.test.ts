/** 84-IMPL — what `| raw` output becomes under the workspace's script policy */
import { describe, expect, it } from "vitest";
import { hasRawFrames, sandboxFrame, sanitizeMarkup } from "../src/content/raw-output.js";
import { renderLiquid, restrictRawOutputs } from "../src/delivery/liquid.js";
import type { RawMode } from "../src/content/script-contract.js";

const storage = {} as never;
const render = (liquid: string, code: string, rawOutput?: RawMode, partials?: Map<string, string>) =>
  renderLiquid({ liquid, scope: { values: { code } }, storage, ...(rawOutput ? { rawOutput } : {}), ...(partials ? { partials } : {}) });

describe("sanitize — the markup stays, what can run goes", () => {
  it.each([
    [`<p>hi</p><script>alert(1)</script>`, `<p>hi</p>`],
    [`<img src="/a.png" onerror="alert(1)">`, `<img src="/a.png">`],
    [`<a href="javascript:alert(1)">x</a>`, `<a>x</a>`],
    [`<a href=" jav\tascript:alert(1)">x</a>`, `<a>x</a>`],
    [`<a href="JaVaScRiPt:alert(1)">x</a>`, `<a>x</a>`],
    [`<a href="https://example.com/?a=1&amp;b=2" target="_blank">x</a>`, `<a href="https://example.com/?a=1&amp;b=2" target="_blank">x</a>`],
    [`<iframe src="https://www.youtube.com/embed/abc" allowfullscreen></iframe>`, `<iframe src="https://www.youtube.com/embed/abc" allowfullscreen=""></iframe>`],
    [`<iframe srcdoc="<script>alert(1)</script>"></iframe>`, `<iframe></iframe>`],
    [`<iframe src="data:text/html,<script>alert(1)</script>"></iframe>`, `<iframe></iframe>`],
    [`<svg><script>alert(1)</script><circle r="4"></circle></svg>`, `<svg><circle r="4"></circle></svg>`],
    [`<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>`, `<svg><a><text>x</text></a></svg>`],
    [`<svg><a href="#"><set attributeName="href" to="javascript:alert(1)"></set></a></svg>`, `<svg><a href="#"></a></svg>`],
    [`<form action="javascript:alert(1)"><button formaction="javascript:alert(2)">go</button></form>`, `<form><button>go</button></form>`],
    [`<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/"><p>x</p>`, `<p>x</p>`],
    [`<object data="x.swf"></object><embed src="x.swf"><p>x</p>`, `<p>x</p>`],
    [`<img src="data:image/png;base64,AAAA"><img src="data:image/svg+xml,<svg onload=alert(1)>">`, `<img src="data:image/png;base64,AAAA"><img>`],
    [`<math><mtext><script>alert(1)</script></mtext></math><p>x</p>`, `<p>x</p>`],
    [`<div style="color:red" class="a" data-x="1">text &amp; more</div>`, `<div style="color:red" class="a" data-x="1">text &amp; more</div>`],
  ])("%s", (dirty, cleaned) => {
    expect(sanitizeMarkup(dirty)).toBe(cleaned);
  });
  it("a script hidden by broken markup is still an element to the parser", () => {
    // markup-looking text in an attribute stays text, and is written so that it stays text anywhere
    expect(sanitizeMarkup(`<p title="</p><script>alert(1)</script>">x</p>`)).toBe(`<p title="&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;">x</p>`);
    expect(sanitizeMarkup(`<p title="</textarea><img src onerror=alert(1)>">x</p>`)).not.toMatch(/<\/textarea|<img/i);
    expect(sanitizeMarkup(`<scr<script>ipt>alert(1)</scr</script>ipt>`)).not.toMatch(/<script/i);
    expect(sanitizeMarkup(`<img src=x oNeRrOr=alert(1)//>`)).not.toMatch(/onerror/i);
  });
  it("cleaning what was cleaned changes nothing", () => {
    const once = sanitizeMarkup(`<div><img src=x onerror=1><svg><foreignObject><p>x</p></foreignObject></svg><noscript><p title="</noscript><img src onerror=alert(1)>"></noscript></div>`);
    expect(sanitizeMarkup(once)).toBe(once);
    expect(once).not.toMatch(/onerror|noscript|foreignobject/i);
  });
});

describe("sandbox — the piece in a frame of its own", () => {
  it("no same-origin, no top navigation; the content is carried in srcdoc, escaped", () => {
    const frame = sandboxFrame(`<div id="w"></div><script>document.cookie="a=1"</script>`);
    expect(frame).toMatch(/^<iframe data-prina-raw sandbox="allow-scripts allow-popups allow-forms" srcdoc="/);
    expect(frame).not.toMatch(/allow-same-origin|allow-top-navigation/);
    // nothing of the content is markup of the page: every quote of it is escaped inside the attribute
    expect(frame.match(/"/g)!.length).toBe(frame.replace(/srcdoc="[^"]*"/, "").match(/"/g)!.length + 2);
    expect(frame).toContain("&lt;script>document.cookie=&quot;a=1&quot;&lt;/script>".replace(/&lt;/g, "<"));
    expect(hasRawFrames(frame)).toBe(true);
  });
  it("content cannot close the attribute", () => {
    const frame = sandboxFrame(`"><script>alert(1)</script><x y="`);
    expect(frame.replace(/srcdoc="[^"]*"/, "")).not.toContain("alert");
  });
  it("nothing in, nothing out", () => {
    expect(sandboxFrame("  ")).toBe("");
  });
});

describe("in a template", () => {
  const CODE = `<b>hi</b><script>alert(1)</script>`;
  it("allow (no policy): as before", async () => {
    expect(await render(`<div>{{ values.code | raw }}</div>`, CODE)).toBe(`<div>${CODE}</div>`);
    expect(await render(`<div>{{ values.code | raw }}</div>`, CODE, "allow")).toBe(`<div>${CODE}</div>`);
  });
  it("sanitize", async () => {
    expect(await render(`<div>{{ values.code | raw }}</div>`, CODE, "sanitize")).toBe(`<div><b>hi</b></div>`);
  });
  it("sandbox", async () => {
    const html = await render(`<div>{{ values.code | raw }}</div>`, CODE, "sandbox");
    expect(html).toMatch(/^<div><iframe data-prina-raw sandbox="allow-scripts[^"]*" srcdoc="[^"]*alert\(1\)[^"]*"[^>]*><\/iframe><\/div>$/);
  });
  it("inside a tag the value is escaped — it cannot step out of its attribute", async () => {
    for (const mode of ["sanitize", "sandbox"] as const) {
      const html = await render(`<a class="x" title="{{ values.code | raw }}">t</a><i {{ values.code | raw }}>u</i>`, `" onmouseover="alert(1)`, mode);
      expect(html).toBe(`<a class="x" title="&#34; onmouseover=&#34;alert(1)">t</a><i &#34; onmouseover=&#34;alert(1)>u</i>`);
    }
  });
  it("inside <script> it prints nothing; inside <style> it cannot close the element", async () => {
    for (const mode of ["sanitize", "sandbox"] as const) {
      expect(await render(`<script>var a = 1; {{ values.code | raw }}</script>`, `alert(1)`, mode)).toBe(`<script>var a = 1; </script>`);
      expect(await render(`<style>{{ values.code | raw }}</style>`, `a{color:red}</style><script>alert(1)</script>`, mode)).toBe(`<style>a{color:red}<\\/style><script>alert(1)<\\/script></style>`);
    }
  });
  it("in a partial too", async () => {
    const partials = new Map([["card", `<section>{{ blk.code | raw }}</section>`]]);
    const html = await renderLiquid({ liquid: `{% render 'card' with values as blk %}`, scope: { values: { code: CODE } }, storage, partials, rawOutput: "sanitize" });
    expect(html).toBe(`<section><b>hi</b></section>`);
  });
  it("other outputs are untouched", async () => {
    expect(restrictRawOutputs(`<p>{{ values.title }}</p>{{ values.body | richtext_to_html }}`)).toBe(`<p>{{ values.title }}</p>{{ values.body | richtext_to_html }}`);
    expect(await render(`<p>{{ values.code }}</p>`, `<b>`, "sandbox")).toBe(`<p>&lt;b&gt;</p>`);
  });
});
