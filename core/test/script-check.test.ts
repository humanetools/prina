/** 84-IMPL — the check a script gets when it comes in: what it uses, in the contract's terms */
import { describe, expect, it } from "vitest";
import { analyzeScript, judgeScript } from "../src/content/script-check.js";
import { scriptPolicyOf, scriptPolicySchema, unitKey } from "../src/content/script-contract.js";

const needs = (js: string) => analyzeScript(js).needs;
const rules = (js: string) => analyzeScript(js).forbidden.map((f) => f.rule);

describe("what needs nothing — a script working inside its own block", () => {
  it("finds its blocks, works in them, reads the page's state", () => {
    const a = analyzeScript(`(() => {
      document.querySelectorAll('[data-component="NV-01"]').forEach((root) => {
        if (root.dataset.ready) return;
        root.dataset.ready = '1';
        const nav = root.querySelector('[data-role="nav"]');
        nav.addEventListener('keydown', (e) => { if (e.key === 'Escape') nav.hidden = true; });
        root.style.setProperty('--h', nav.offsetHeight + 'px');
        const io = new IntersectionObserver(() => {}); io.observe(nav);
        window.addEventListener('scroll', () => requestAnimationFrame(() => { root.dataset.y = String(window.scrollY); }), { passive: true });
        window.addEventListener('resize', () => {});
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => {});
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        setTimeout(() => nav.focus(), 150);
        if (document.activeElement === nav) nav.scrollIntoView({ block: 'nearest' });
        root.dispatchEvent(new CustomEvent('ds-tab:change', { bubbles: true }));
        window.dataLayer = window.dataLayer || []; window.dataLayer.push({ event: 'x' });
      });
    })();`);
    expect(a).toMatchObject({ parseError: null, needs: [], forbidden: [], undecided: [] });
  });
  it("an empty script is fine; one that does not parse says so", () => {
    expect(analyzeScript("  ")).toMatchObject({ parseError: null, needs: [] });
    expect(analyzeScript("function (").parseError).toMatch(/Unexpected|expected/i);
  });
});

describe("capabilities — reaching beyond the block", () => {
  it.each([
    ["page.query", `const t = document.getElementById(id);`],
    ["page.query", `document.querySelector('.site-header').hidden = true;`],
    ["page.query", `document.body.classList.add('locked');`],
    ["page.overlay", `document.body.appendChild(el);`],
    ["page.scroll", `window.scrollTo({ top: 0 });`],
    ["page.scroll", `document.documentElement.scrollTop = 0;`],
    ["page.events", `document.addEventListener('click', close);`],
    ["page.events", `window.addEventListener('keydown', onKey);`],
    ["page.events", `window.onbeforeunload = warn;`],
    ["nav", `history.replaceState(null, '', '#' + id);`],
    ["nav", `location.href = '/next';`],
    ["nav", `window.location = '/next';`],
    ["nav", `window.open(url);`],
    ["net", `fetch('/api/x').then(r => r.json());`],
    ["net", `const x = new XMLHttpRequest();`],
    ["net", `navigator.sendBeacon('/log', data);`],
    ["storage", `localStorage.setItem('k', 'v');`],
    ["storage", `const s = window.sessionStorage;`],
    ["html", `el.innerHTML = '<b>' + name + '</b>';`],
    ["html", `el.insertAdjacentHTML('beforeend', html);`],
    ["embed", `const s = document.createElement('script'); s.src = u;`],
    ["embed", `document.createElement("iframe");`],
    ["device", `navigator.clipboard.writeText(t);`],
  ])("%s ← %s", (capability, js) => {
    expect(needs(js)).toEqual([capability]);
  });
  it("names the line, and reports one finding for one chain", () => {
    const a = analyzeScript(`const x = 1;\n  document.body.classList.add('a');`);
    expect(a.capabilities).toEqual([{ capability: "page.query", api: "document.body", line: 2, column: 3 }]);
  });
  it("follows `const d = document` one step", () => {
    expect(needs(`const d = document; d.getElementById('x');`)).toEqual(["page.query"]);
  });
  it("createElement of an ordinary tag is the block's own business", () => {
    expect(needs(`const li = document.createElement('li'); root.append(li);`)).toEqual([]);
  });
});

describe("never allowed", () => {
  it.each([
    ["dynamic-code", `eval(code);`],
    ["dynamic-code", `new Function('return 1')();`],
    ["dynamic-code", `setTimeout("go()", 10);`],
    ["dynamic-code", `import('/x.js');`],
    ["document-write", `document.write('<p>x</p>');`],
    ["cookies", `const c = document.cookie;`],
    ["cookies", `document.cookie = 'a=1';`],
    ["globals", `window.myApp = {};`],
    ["globals", `globalThis.helper = fn;`],
    ["prototype-patching", `Array.prototype.last = function () {};`],
    ["outer-windows", `parent.postMessage('x', '*');`],
    ["outer-windows", `if (window.top !== window) run();`],
    ["with", `with (obj) { a = 1; }`],
  ])("%s ← %s", (rule, js) => {
    expect(rules(js)).toContain(rule);
  });
});

describe("names the script declares itself are not the page's", () => {
  it("a local `top`, `parent`, `fetch`, `location` is just a variable", () => {
    const a = analyzeScript(`
      function place(item) { const top = item.offsetTop; const parent = item.parentElement; return top + parent.clientHeight; }
      const run = (fetch, location) => fetch(location);
      for (const open of items) open.hidden = false;`);
    expect(a).toMatchObject({ needs: [], forbidden: [], undecided: [] });
  });
  it("an argument named document shadows the page's", () => {
    expect(needs(`function f(document) { return document.getElementById('x'); }`)).toEqual([]);
  });
});

describe("what it cannot decide", () => {
  it("a computed key on the window or the document, a tag that is not a literal", () => {
    const a = analyzeScript(`window[name](); const v = document[key]; document.createElement(tag); window.addEventListener(type, fn);`);
    expect(a.undecided.map((u) => u.api)).toEqual(["window[…](…)", "document[…]", "document.createElement(…)", "window.addEventListener(…)"]);
    // a computed key on anything else is ordinary code
    expect(analyzeScript(`slides[index].hidden = true; root.dataset[key] = '1';`).undecided).toEqual([]);
  });
});

describe("held against a policy", () => {
  const policy = scriptPolicySchema.parse({ mode: "enforce", allow: ["page.scroll"], grants: { "type:page_l4": ["nav"] } });
  it("uses ⊆ allow ∪ grants of that script", () => {
    const js = `history.replaceState(null, '', '#a'); window.scrollTo(0, 0);`;
    expect(judgeScript(analyzeScript(js), policy, unitKey("type", "page_l4"))).toMatchObject({ ok: true, missing: [], granted: ["page.scroll", "nav"] });
    const other = judgeScript(analyzeScript(js), policy, unitKey("partial", "ds.nv_21"));
    expect(other).toMatchObject({ ok: false, missing: ["nav"] });
    expect(other.issues[0]).toBe('history.replaceState (line 1) needs the capability "nav" — the workspace\'s script policy has not opened it for partial:ds.nv_21');
  });
  it("a forbidden thing fails whatever is granted; undecided fails only when strict", () => {
    expect(judgeScript(analyzeScript(`eval(x)`), scriptPolicySchema.parse({ mode: "enforce", allow: ["net", "html", "nav"] }), null)).toMatchObject({ ok: false });
    const dyn = analyzeScript(`window[name]()`);
    expect(judgeScript(dyn, scriptPolicySchema.parse({ mode: "enforce" }), null).ok).toBe(true);
    expect(judgeScript(dyn, scriptPolicySchema.parse({ mode: "enforce", strict: true }), null).ok).toBe(false);
  });
  it("the policy is off until someone sets it; a malformed one counts as off", () => {
    expect(scriptPolicyOf({})).toMatchObject({ mode: "off", allow: [], raw: "allow" });
    expect(scriptPolicyOf({ scripts: { mode: "enforce", allow: ["nope"] } }).mode).toBe("off");
    expect(scriptPolicySchema.safeParse({ mode: "report", grants: { "page_l4": ["nav"] } }).success).toBe(false);
    expect(scriptPolicySchema.safeParse({ origins: { net: ["https://api.example.com/path"] } }).success).toBe(false);
  });
});
