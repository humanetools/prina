/**
 * The script contract (84-IMPL) — what a script Prina delivers may do.
 *
 * A script belongs to one block. Without asking it works inside that block (its DOM, its events, timers,
 * observers, focus) and reads the page's state (scroll, size, media queries). Everything that reaches
 * beyond the block is a named capability that the workspace's policy must open; a few things are never
 * open. The contract is checked where a script comes in (save) and enforced where it runs (the runner).
 *
 * One place for the names: the checker, the policy validation, the runner and the docs all read this file.
 */
import { z } from "zod";

/** What the policy can open for a script — reaching beyond its own block */
export const SCRIPT_CAPABILITIES = {
  "page.query": "Reach elements outside its block (getElementById, document-wide selectors, document.body)",
  "page.scroll": "Scroll the page (window.scrollTo / scrollBy)",
  "page.events": "Listen on the document or the window (beyond scroll and resize)",
  "page.overlay": "Put elements outside its block (appended to the body)",
  nav: "Change the address (location, history.pushState / replaceState, window.open)",
  net: "Use the network (fetch, XMLHttpRequest, sendBeacon, WebSocket) — to the origins the policy lists",
  storage: "Use localStorage / sessionStorage / IndexedDB",
  html: "Turn strings into HTML (innerHTML, insertAdjacentHTML)",
  embed: "Create <script> / <iframe> elements — from the origins the policy lists",
  device: "Use the clipboard, share sheet, location, camera or microphone",
} as const;
export type ScriptCapability = keyof typeof SCRIPT_CAPABILITIES;
export const CAPABILITY_NAMES = Object.keys(SCRIPT_CAPABILITIES) as [ScriptCapability, ...ScriptCapability[]];

/** Never open, whatever the policy says */
export const SCRIPT_FORBIDDEN = {
  "dynamic-code": "Code from strings: eval, new Function, a string given to setTimeout / setInterval, import()",
  "document-write": "document.write",
  cookies: "document.cookie",
  globals: "Creating global variables (window.x = …)",
  "prototype-patching": "Changing built-in objects (X.prototype.y = …)",
  "outer-windows": "The parent, top or opener window, and the window of a frame",
  "page-functions": "Calling functions the page defined (its globals, what a framework left on an element) — seen when the script runs, not by the check",
  with: "The with statement",
} as const;
export type ScriptForbidden = keyof typeof SCRIPT_FORBIDDEN;

/** Page events a script may listen to without a capability — it reads the page's state through them */
export const BASE_WINDOW_EVENTS = new Set(["scroll", "resize", "orientationchange", "load", "pageshow", "pagehide"]);
export const BASE_DOCUMENT_EVENTS = new Set(["DOMContentLoaded", "readystatechange", "visibilitychange"]);
export const SCRIPT_SCOPES = ["block", "content"] as const;
export const SCRIPT_RUNS = ["page", "runner"] as const;

export const SCRIPT_MODES = ["off", "report", "enforce"] as const;
export type ScriptMode = (typeof SCRIPT_MODES)[number];
export const RAW_MODES = ["allow", "sanitize", "sandbox"] as const;
export type RawMode = (typeof RAW_MODES)[number];

/** A script the policy speaks of: a type's template script, or a partial's (a component's markup is a partial) */
export const unitKey = (kind: "type" | "partial", name: string): string => `${kind}:${name}`;
const UNIT_KEY = /^(type|partial):[a-z0-9][a-z0-9_.-]{0,99}$/i;

const origin = z.string().regex(/^https?:\/\/[^/\s]+$/i, "an origin: scheme and host, no path (https://api.example.com)");

/**
 * `workspaces.settings.scripts`. Off unless someone turns it on. The policy is the ceiling: what every
 * script may use (`allow`) and what single scripts are granted on top (`grants`). The people who set it
 * (workspace settings) are not the people who write scripts (template-script) — that split is the point.
 */
export const scriptPolicySchema = z
  .object({
    mode: z.enum(SCRIPT_MODES).default("off"),
    /** capabilities every script has */
    allow: z.array(z.enum(CAPABILITY_NAMES)).default([]),
    /** capabilities one script has on top: { "type:page_l4": ["nav"], "partial:ds.nv_21": ["page.query"] } */
    grants: z.record(z.string().regex(UNIT_KEY, "a script: type:<uid> or partial:<name>"), z.array(z.enum(CAPABILITY_NAMES))).default({}),
    /** where `net` and `embed` may go */
    origins: z.object({ net: z.array(origin).default([]), embed: z.array(origin).default([]) }).strict().default({ net: [], embed: [] }),
    /**
     * How a script runs on the site while the policy is on. "page": as it always did — the policy is kept
     * where scripts come in (the check at save). "runner": handed to the script runner, which keeps the
     * policy while the script runs. A separate step on purpose: the runner needs the site to load it and a
     * Content-Security-Policy that allows 'unsafe-eval'.
     */
    run: z.enum(SCRIPT_RUNS).default("page"),
    /**
     * Where a running script's line is drawn. "block": its own blocks — one realm per script (each costs
     * about 15–20 ms to make). "content": everything Prina rendered — scripts that hold the same grants
     * share a realm.
     */
    scope: z.enum(SCRIPT_SCOPES).default("block"),
    /** enforce: also refuse what the check could not decide (dynamic access like window[name]) */
    strict: z.boolean().default(false),
    /** what `| raw` output becomes when rendered */
    raw: z.enum(RAW_MODES).default("allow"),
  })
  .strict();
export type ScriptPolicy = z.infer<typeof scriptPolicySchema>;

export const SCRIPT_POLICY_OFF: ScriptPolicy = scriptPolicySchema.parse({});

/** The policy of a workspace — a malformed one is treated as off (it was validated when it was saved) */
export function scriptPolicyOf(settings: unknown): ScriptPolicy {
  const raw = (settings as { scripts?: unknown } | null)?.scripts;
  if (raw === undefined || raw === null) return SCRIPT_POLICY_OFF;
  const parsed = scriptPolicySchema.safeParse(raw);
  return parsed.success ? parsed.data : SCRIPT_POLICY_OFF;
}

/** Scripts are handed to the runner: the policy is on, and running under it was chosen */
export const runsUnderRunner = (policy: ScriptPolicy): boolean => policy.mode !== "off" && policy.run === "runner";

/** What a script may use under a policy */
export function grantedTo(policy: ScriptPolicy, unit: string | null): Set<ScriptCapability> {
  return new Set<ScriptCapability>([...policy.allow, ...(unit ? (policy.grants[unit] ?? []) : [])]);
}
