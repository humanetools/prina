/**
 * The check a script gets when it comes in (84-IMPL) — the lint step of a CI, for code that lives in the CMS.
 *
 * It parses the script and sorts what it uses into the contract's terms: nothing to declare (its own block),
 * a capability the policy must open, something never allowed, or something it cannot decide.
 *
 * What it is and is not: it reads code as written. It finds the reach of honest code and its slips; it does
 * not stop code that hides what it does (`window["ev" + "al"]`). That is why "cannot decide" is counted on
 * its own, and why enforcing at run time is a separate thing (the runner).
 */
import { parse, type Node } from "acorn";
import {
  BASE_DOCUMENT_EVENTS,
  BASE_WINDOW_EVENTS,
  grantedTo,
  type ScriptCapability,
  type ScriptForbidden,
  type ScriptPolicy,
} from "./script-contract.js";

export interface ScriptFinding {
  /** what the code touches, as written: `document.getElementById`, `fetch`, `innerHTML =` */
  api: string;
  line: number;
  column: number;
}
export interface CapabilityFinding extends ScriptFinding { capability: ScriptCapability }
export interface ForbiddenFinding extends ScriptFinding { rule: ScriptForbidden }

export interface ScriptAnalysis {
  /** the script could not be parsed — nothing else is known about it */
  parseError: string | null;
  /** capabilities the script uses, in the order of the contract */
  needs: ScriptCapability[];
  capabilities: CapabilityFinding[];
  forbidden: ForbiddenFinding[];
  /** dynamic access the check cannot follow (window[name], createElement(tag)) */
  undecided: ScriptFinding[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- syntax nodes are walked generically; each kind has its own fields
type N = Node & Record<string, any>;

const WINDOW_NAMES = new Set(["window", "self", "globalThis", "frames"]);
/** Globals whose use means something to the contract — looked up as `x` and as `window.x` alike */
const WATCHED = new Set([
  "document", "location", "history", "navigator", "fetch", "XMLHttpRequest", "WebSocket", "EventSource",
  "localStorage", "sessionStorage", "indexedDB", "caches", "eval", "Function", "parent", "top", "opener",
  "setTimeout", "setInterval", "open", "scrollTo", "scrollBy", "scroll", "addEventListener", "DOMParser", "importScripts",
]);
const OUTSIDE_BLOCK = new Set(["body", "documentElement", "head", "forms", "images", "links", "scripts", "all", "scrollingElement"]);
const ATTACHES = new Set(["append", "appendChild", "prepend", "insertBefore", "insertAdjacentElement", "replaceChildren", "after", "before"]);
const DOC_LOOKUPS = new Set(["getElementById", "getElementsByClassName", "getElementsByTagName", "getElementsByName", "elementFromPoint", "elementsFromPoint"]);
const EMBED_TAGS = new Set(["script", "iframe", "frame", "object", "embed"]);
const DEVICE = new Set(["clipboard", "share", "canShare", "geolocation", "mediaDevices", "credentials", "serviceWorker", "permissions", "bluetooth", "usb"]);

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Names a pattern binds: `a`, `{ a, b: [c] }`, `...rest`, `a = 1` */
function bound(pattern: N | null | undefined, into: Set<string>): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier": into.add(pattern.name); break;
    case "ObjectPattern": for (const p of pattern.properties) bound(p.type === "RestElement" ? p.argument : p.value, into); break;
    case "ArrayPattern": for (const e of pattern.elements) bound(e, into); break;
    case "RestElement": bound(pattern.argument, into); break;
    case "AssignmentPattern": bound(pattern.left, into); break;
  }
}

const children = (node: N): N[] => {
  const out: N[] = [];
  for (const key in node) {
    if (key === "type" || key === "loc" || key === "start" || key === "end") continue;
    const v = node[key];
    if (Array.isArray(v)) { for (const x of v) if (x && typeof x.type === "string") out.push(x); }
    else if (v && typeof v.type === "string") out.push(v);
  }
  return out;
};

/** `var` names of a function body (not of the functions inside it) */
function hoisted(node: N, into: Set<string>): void {
  for (const c of children(node)) {
    if (c.type === "VariableDeclaration" && c.kind === "var") for (const d of c.declarations) bound(d.id, into);
    if (FUNCTIONS.has(c.type)) continue;
    hoisted(c, into);
  }
}
/** let / const / class / function declared directly in a block */
function lexical(statements: N[], into: Set<string>): void {
  for (const s of statements) {
    if (s.type === "VariableDeclaration" && s.kind !== "var") for (const d of s.declarations) bound(d.id, into);
    if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id) into.add(s.id.name);
  }
}

const declared = new WeakMap<object, Set<string>>();
/** The names a scope-making node declares */
function namesOf(node: N): Set<string> | null {
  const known = declared.get(node);
  if (known) return known;
  const names = new Set<string>();
  if (FUNCTIONS.has(node.type)) {
    for (const p of node.params) bound(p, names);
    if (node.type === "FunctionExpression" && node.id) names.add(node.id.name);
    hoisted(node.body, names);
    if (node.body.type === "BlockStatement") lexical(node.body.body, names);
  } else if (node.type === "Program") {
    hoisted(node, names);
    lexical(node.body, names);
  } else if (node.type === "BlockStatement" || node.type === "StaticBlock") {
    lexical(node.body, names);
  } else if (node.type === "SwitchStatement") {
    for (const c of node.cases) lexical(c.consequent, names);
  } else if (node.type === "CatchClause") {
    bound(node.param, names);
  } else if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
    const init = node.init ?? node.left;
    if (init && init.type === "VariableDeclaration") for (const d of init.declarations) bound(d.id, names);
  } else if (node.type === "ClassExpression" && node.id) {
    names.add(node.id.name);
  } else {
    return null;
  }
  declared.set(node, names);
  return names;
}

const literal = (n: N | undefined): string | null =>
  !n ? null : n.type === "Literal" && typeof n.value === "string" ? n.value : n.type === "TemplateLiteral" && n.expressions.length === 0 ? n.quasis[0].value.cooked : null;
const isString = (n: N | undefined): boolean => !!n && ((n.type === "Literal" && typeof n.value === "string") || n.type === "TemplateLiteral");

export function analyzeScript(source: string): ScriptAnalysis {
  const out: ScriptAnalysis = { parseError: null, needs: [], capabilities: [], forbidden: [], undecided: [] };
  if (!source.trim()) return out;
  let ast: N;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "script", locations: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as N;
  } catch (e) {
    out.parseError = e instanceof Error ? e.message : String(e);
    return out;
  }

  const seen = new Set<string>();
  const at = (node: N) => ({ line: (node.loc?.start.line ?? 0) as number, column: ((node.loc?.start.column ?? 0) as number) + 1 });
  const once = (kind: string, node: N) => {
    const key = `${kind}@${node.start}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const cap = (capability: ScriptCapability, api: string, node: N) => { if (once(capability, node)) out.capabilities.push({ capability, api, ...at(node) }); };
  const never = (rule: ScriptForbidden, api: string, node: N) => { if (once(rule, node)) out.forbidden.push({ rule, api, ...at(node) }); };
  const unsure = (api: string, node: N) => { if (once("?", node)) out.undecided.push({ api, ...at(node) }); };

  // `const d = document` / `const w = window` — followed by name (one step, not by scope: a heuristic)
  const alias = new Map<string, string[]>();

  /**
   * What an expression reaches from the page's globals, as a path: `window.document.body` → [document, body],
   * `fetch` → [fetch]. null: not rooted in a watched global (a local, an element the script holds).
   * `dynamic`: a computed key on the window or the document that is not a literal.
   */
  const pathOf = (node: N, scopes: N[]): { path: string[]; dynamic: boolean } | null => {
    if (node.type === "Identifier") {
      const shadowed = scopes.some((s) => namesOf(s)?.has(node.name));
      if (shadowed) {
        const a = alias.get(node.name);
        return a ? { path: [...a], dynamic: false } : null;
      }
      if (WINDOW_NAMES.has(node.name)) return { path: [], dynamic: false };
      if (WATCHED.has(node.name)) return { path: [node.name], dynamic: false };
      return null;
    }
    if (node.type === "ThisExpression" && !scopes.some((s) => FUNCTIONS.has(s.type) && s.type !== "ArrowFunctionExpression")) return { path: [], dynamic: false };
    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      const base = pathOf(node.object, scopes);
      if (!base) return null;
      const key = node.computed ? literal(node.property) : node.property.name;
      if (key === null || key === undefined) {
        // only the window and the document are worth an "undecided": elsewhere a computed key is ordinary code
        return base.path.length <= 1 && (base.path.length === 0 || base.path[0] === "document") ? { path: base.path, dynamic: true } : null;
      }
      // window.window.x, window.self.x …
      if (base.path.length === 0 && WINDOW_NAMES.has(key)) return base;
      return { path: [...base.path, key], dynamic: base.dynamic };
    }
    if (node.type === "ChainExpression" || node.type === "ParenthesizedExpression") return pathOf(node.expression, scopes);
    return null;
  };
  const text = (p: string[]) => (p.length ? p.join(".") : "window");

  /** A path that is read (or called) — everything except assignment targets */
  const reads = (p: string[], node: N, call: N | null): void => {
    const [a, b, c] = p;
    const args: N[] = call?.arguments ?? [];
    if (a === "eval" && call) return never("dynamic-code", "eval", node);
    if (a === "Function" && p.length === 1 && call) return never("dynamic-code", "new Function", node);
    if (a === "importScripts") return never("dynamic-code", "importScripts", node);
    if ((a === "setTimeout" || a === "setInterval") && call && isString(args[0])) return never("dynamic-code", `${a}("…")`, node);
    if (a === "parent" || a === "top" || a === "opener") return never("outer-windows", a, node);
    if (a === "document") {
      if (b === "write" || b === "writeln") return never("document-write", `document.${b}`, node);
      if (b === "cookie") return never("cookies", "document.cookie", node);
      if (b === "domain") return never("outer-windows", "document.domain", node);
      if (b && OUTSIDE_BLOCK.has(b)) return c && ATTACHES.has(c) && call ? cap("page.overlay", `document.${b}.${c}`, node) : cap("page.query", `document.${b}`, node);
      if (b && DOC_LOOKUPS.has(b)) return cap("page.query", `document.${b}`, node);
      if ((b === "querySelector" || b === "querySelectorAll") && call) {
        // finding its own blocks is how a script starts; any other document-wide selector reaches outside
        const sel = literal(args[0]);
        return sel !== null && /^\s*\[data-component[=\]~|^$*]/.test(sel) ? undefined : cap("page.query", `document.${b}(${sel === null ? "…" : JSON.stringify(sel)})`, node);
      }
      if (b === "addEventListener" && call) {
        const type = literal(args[0]);
        return type !== null && BASE_DOCUMENT_EVENTS.has(type) ? undefined : cap("page.events", `document.addEventListener(${JSON.stringify(type ?? "…")})`, node);
      }
      if (b === "createElement" && call) {
        const tag = literal(args[0]);
        if (tag === null) return unsure("document.createElement(…)", node);
        return EMBED_TAGS.has(tag.toLowerCase()) ? cap("embed", `document.createElement("${tag}")`, node) : undefined;
      }
      if (b === "defaultView") return unsure("document.defaultView", node);
      return;
    }
    if (a === "fetch" || a === "XMLHttpRequest" || a === "WebSocket" || a === "EventSource") return cap("net", a, node);
    if (a === "navigator") {
      if (b === "sendBeacon") return cap("net", "navigator.sendBeacon", node);
      if (b && DEVICE.has(b)) return cap("device", `navigator.${b}`, node);
      return;
    }
    if (a === "localStorage" || a === "sessionStorage" || a === "indexedDB" || a === "caches") return cap("storage", a, node);
    if (a === "location" && (b === "assign" || b === "replace" || b === "reload") && call) return cap("nav", `location.${b}`, node);
    if (a === "history" && b && ["pushState", "replaceState", "back", "forward", "go"].includes(b) && call) return cap("nav", `history.${b}`, node);
    if (a === "open" && p.length === 1 && call) return cap("nav", "window.open", node);
    if ((a === "scrollTo" || a === "scrollBy" || a === "scroll") && p.length === 1 && call) return cap("page.scroll", `window.${a}`, node);
    if (a === "addEventListener" && p.length === 1 && call) {
      const type = literal(args[0]);
      if (type === null) return unsure("window.addEventListener(…)", node);
      return BASE_WINDOW_EVENTS.has(type) ? undefined : cap("page.events", `window.addEventListener("${type}")`, node);
    }
    if (a === "DOMParser") return cap("html", "DOMParser", node);
  };

  /** A path that is written to */
  const writes = (p: string[], node: N, explicitWindow: boolean): void => {
    const [a, b, c] = p;
    if (a === "location") return cap("nav", `${text(p)} =`, node);
    if (a === "document") {
      if (b === "cookie") return never("cookies", "document.cookie =", node);
      if (b === "domain") return never("outer-windows", "document.domain =", node);
      if (b && /^on[a-z]+$/.test(b) && p.length === 2) return cap("page.events", `document.${b} =`, node);
      if (b && OUTSIDE_BLOCK.has(b)) return c === "scrollTop" || c === "scrollLeft" ? cap("page.scroll", `document.${b}.${c} =`, node) : cap("page.query", `document.${b}`, node);
      return;
    }
    if (p.length === 1 && explicitWindow) {
      if (/^on[a-z]+$/.test(a!)) return cap("page.events", `window.${a} =`, node);
      // the analytics queue is the one global a script may create
      if (a === "dataLayer") return;
      return never("globals", `window.${a} =`, node);
    }
  };

  const visit = (node: N, scopes: N[], parent: N | null): void => {
    const inner = namesOf(node) ? [...scopes, node] : scopes;
    switch (node.type) {
      case "VariableDeclarator": {
        if (node.id.type === "Identifier" && node.init) {
          const p = pathOf(node.init, inner);
          if (p && !p.dynamic && (p.path.length === 0 || (p.path.length === 1 && p.path[0] === "document"))) alias.set(node.id.name, p.path);
        }
        break;
      }
      case "WithStatement": never("with", "with", node); break;
      case "ImportExpression": never("dynamic-code", "import()", node); break;
      case "CallExpression":
      case "NewExpression": {
        const callee: N = node.callee.type === "ChainExpression" ? node.callee.expression : node.callee;
        const p = pathOf(callee, inner);
        if (p) {
          if (p.dynamic) unsure(`${text(p.path)}[…](…)`, callee);
          else reads(p.path, callee, node);
          seen.add(`read@${callee.start}`);
        } else if (callee.type === "MemberExpression" && !callee.computed) {
          const m = callee.property.name;
          if (m === "insertAdjacentHTML") cap("html", "insertAdjacentHTML", callee);
          if (m === "createContextualFragment") cap("html", "createContextualFragment", callee);
        }
        break;
      }
      case "AssignmentExpression":
      case "UpdateExpression": {
        const target: N = node.type === "AssignmentExpression" ? node.left : node.argument;
        if (target.type === "MemberExpression") {
          const p = pathOf(target, inner);
          const explicit = target.object.type === "Identifier" && WINDOW_NAMES.has(target.object.name) && !inner.some((s) => namesOf(s)?.has(target.object.name));
          if (p) {
            if (p.dynamic) unsure(`${text(p.path)}[…] =`, target);
            else writes(p.path, target, explicit);
            seen.add(`read@${target.start}`);
          }
          const key = target.computed ? literal(target.property) : target.property.name;
          if (key === "innerHTML" || key === "outerHTML") cap("html", `${key} =`, target);
          if (target.object.type === "MemberExpression" && !target.object.computed && target.object.property.name === "prototype") never("prototype-patching", "….prototype.… =", target);
        } else if (target.type === "Identifier" && target.name === "location" && !inner.some((s) => namesOf(s)?.has("location"))) {
          cap("nav", "location =", target);
        }
        break;
      }
      case "MemberExpression": {
        // the longest chain speaks for its parts: document.body.classList is one finding, at document.body
        const isPart = parent && (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && parent.object === node;
        if (!isPart && !seen.has(`read@${node.start}`)) {
          const p = pathOf(node, inner);
          if (p) { if (p.dynamic) unsure(`${text(p.path)}[…]`, node); else reads(p.path, node, null); }
        }
        break;
      }
      case "Identifier": {
        // a watched global used on its own: passed along, compared, stored
        const isRef =
          parent &&
          !((parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && (parent.object === node || (parent.property === node && !parent.computed))) &&
          !(parent.type === "Property" && parent.key === node && !parent.computed) &&
          !(parent.type === "VariableDeclarator" && parent.id === node) &&
          !(FUNCTIONS.has(parent.type) && (parent.id === node || parent.params?.includes(node))) &&
          !(parent.type === "MethodDefinition" || parent.type === "PropertyDefinition" || parent.type === "LabeledStatement" || parent.type === "BreakStatement" || parent.type === "ContinueStatement") &&
          !((parent.type === "CallExpression" || parent.type === "NewExpression") && parent.callee === node) &&
          !(parent.type === "AssignmentExpression" && parent.left === node) &&
          !(parent.type === "UnaryExpression" && parent.operator === "typeof");
        if (isRef && WATCHED.has(node.name) && !["document", "navigator", "history", "location", "setTimeout", "setInterval", "addEventListener", "scroll", "open", "Function"].includes(node.name)) {
          const p = pathOf(node, inner);
          if (p && p.path.length === 1) reads(p.path, node, null);
        }
        break;
      }
    }
    for (const c of children(node)) visit(c, inner, node);
  };
  visit(ast, [], null);

  const order = (a: ScriptFinding, b: ScriptFinding) => a.line - b.line || a.column - b.column;
  out.capabilities.sort(order);
  out.forbidden.sort(order);
  out.undecided.sort(order);
  out.needs = [...new Set(out.capabilities.map((c) => c.capability))];
  return out;
}

export interface ScriptVerdict extends ScriptAnalysis {
  mode: ScriptPolicy["mode"];
  /** the script this was judged as (`type:<uid>` / `partial:<name>`), null for loose code */
  unit: string | null;
  granted: ScriptCapability[];
  /** capabilities it uses that the policy has not opened for it */
  missing: ScriptCapability[];
  /** would be saved under `enforce` */
  ok: boolean;
  /** why not — one line each, for people */
  issues: string[];
}

/** An analysis held against a policy */
export function judgeScript(analysis: ScriptAnalysis, policy: ScriptPolicy, unit: string | null): ScriptVerdict {
  const granted = grantedTo(policy, unit);
  const missing = analysis.needs.filter((c) => !granted.has(c));
  const where = (f: ScriptFinding) => `line ${f.line}`;
  const issues: string[] = [];
  if (analysis.parseError) issues.push(`The script does not parse: ${analysis.parseError}`);
  for (const f of analysis.forbidden) issues.push(`${f.api} (${where(f)}) is never allowed in a script`);
  for (const c of missing) {
    const uses = analysis.capabilities.filter((f) => f.capability === c);
    issues.push(`${uses[0]!.api} (${uses.map(where).join(", ")}) needs the capability "${c}" — the workspace's script policy has not opened it${unit ? ` for ${unit}` : ""}`);
  }
  if (policy.strict) for (const f of analysis.undecided) issues.push(`${f.api} (${where(f)}) cannot be checked — the policy is strict, write it so that it can`);
  return { ...analysis, mode: policy.mode, unit, granted: [...granted], missing, ok: issues.length === 0, issues };
}
