/**
 * Scripts as units (84-IMPL S3) — what delivery does when the workspace's script policy is on.
 *
 * A unit is the script of a type's template (`type:<uid>`) or of a partial (`partial:<name>`). When the
 * policy is on and scripts run under the runner (`settings.scripts.run: "runner"`):
 *  - the markup a unit's template rendered is marked: its top-level elements carry `data-prina-unit`, so the
 *    runner knows which part of the page is that script's own;
 *  - the script is not handed to the page as code to run. It is handed to the runner, with what the policy
 *    opened for it.
 * Otherwise (the default, also with the policy on): nothing here is used — markup and scripts go out as
 * they always did, and the policy is kept by the check at save alone.
 */
import { createHash } from "node:crypto";
import { parseFragment, type DefaultTreeAdapterTypes as T } from "parse5";
import { grantedTo, type ScriptPolicy } from "../content/script-contract.js";
import { SCRIPT_RUNNER_HASH } from "./script-runner.bundle.js";

export const UNIT_ATTR = "data-prina-unit";

/** Where the runner is served — the hash keeps a cached copy from outliving a release */
export const scriptRunnerUrl = (): string => `/delivery/script-runner.js?v=${SCRIPT_RUNNER_HASH}`;

/**
 * Marks the top-level elements of a piece of rendered markup as belonging to a unit. The markup is not
 * re-serialized: the attribute is spliced into the start tags where the parser found them. An element that
 * already belongs to a unit (a block rendered at the top of a page template) gets the name added.
 */
export function markUnit(html: string, unit: string): string {
  if (html.trim() === "") return html;
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const edits: Array<[number, number, string]> = [];
  for (const node of fragment.childNodes) {
    if (!("tagName" in node)) continue;
    const loc = (node as T.Element).sourceCodeLocation;
    if (!loc?.startTag) continue;
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "link" || tag === "template") continue;
    const existing = loc.attrs?.[UNIT_ATTR];
    if (existing) {
      const current = node.attrs.find((a) => a.name === UNIT_ATTR)?.value ?? "";
      if (current.split(/\s+/).includes(unit)) continue;
      edits.push([existing.startOffset, existing.endOffset, `${UNIT_ATTR}="${`${current} ${unit}`.trim()}"`]);
    } else {
      // right after the tag name: `<section class="x">` → `<section data-prina-unit="…" class="x">`
      const at = loc.startTag.startOffset + 1 + node.tagName.length;
      // the parser lower-cases names; the source may not have — find the end of the name as written
      const m = /^<[^\s/>]+/.exec(html.slice(loc.startTag.startOffset, loc.startTag.endOffset));
      const pos = m ? loc.startTag.startOffset + m[0].length : at;
      edits.push([pos, pos, ` ${UNIT_ATTR}="${unit}"`]);
    }
  }
  if (edits.length === 0) return html;
  let out = html;
  for (const [from, to, text] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, from) + text + out.slice(to);
  return out;
}

/** Changes whenever the policy does — rides on script URLs so that a cached script follows its policy */
export function policyTag(policy: ScriptPolicy): string {
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 10);
}

/** A string literal that is safe inside an inline <script> too */
const literal = (text: string): string => JSON.stringify(text).replace(/<\/(script)/gi, "<\\/$1").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/**
 * A unit's script as what the page receives under the policy: not the code, but a hand-over to the runner.
 *  - enforce: queued for the runner. Without the runner on the page the script does not run.
 *  - report: given to the runner when it is there; otherwise it runs as before (a site that has not
 *    loaded the runner yet keeps working while it tries the policy out).
 */
export function wrapUnitScript(unit: string, js: string, policy: ScriptPolicy): string {
  if (js.trim() === "") return "";
  const item =
    `unit:${literal(unit)},mode:${literal(policy.mode)},scope:${literal(policy.scope)},` +
    `grants:${JSON.stringify([...grantedTo(policy, unit)])},origins:${JSON.stringify(policy.origins)},src:${literal(js)}`;
  if (policy.mode === "report") {
    return `(function(i){var P=window.PrinaScripts;if(P&&typeof P.run==="function")P.run(i);else i.fn()})({${item},fn:function(){\n${js}\n}});`;
  }
  return `(window.PrinaScripts=window.PrinaScripts||[]).push({${item}});`;
}
