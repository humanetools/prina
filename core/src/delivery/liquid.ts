/**
 * Liquid render pipeline (T5.1) — sandboxed liquidjs execution.
 * - No filesystem access: templates come from the database. `{% render %}` resolves against the
 *   workspace's template partials (39-IMPL) through an in-memory fs adapter; include/layout stay off.
 * - Custom filters: won (KRW), date_ko, asset_url (asset id → URL), asset_alt, richtext_to_html (32-IMPL)
 * - Output size cap prevents runaway output.
 * - Every `{{ … }}` is HTML-escaped on the way out (2026-12-14). A value typed into an entry is text; before
 *   this, a template that forgot `| escape` wrote it into the page as markup (an editor could plant a script).
 *   Made so that templates as they are written need no change:
 *   · the escape leaves existing entities alone, and `| escape` is the same function — escaping twice, in any
 *     order, gives the same text;
 *   · markup the template built itself is not escaped again: what a `{% capture %}` holds was rendered with
 *     its values already escaped, so it is trusted — also after `strip` / `append` / `prepend`;
 *   · inside `<script>` and `<style>` nothing is entity-escaped (a browser does not decode entities there —
 *     escaping would corrupt JSON and code); the output only cannot close the element;
 *   · filters that produce markup (richtext_to_html, newline_to_br) and `json` are left as they are.
 *   A value that holds markup on purpose (an embed code field) ends with `| raw`.
 *   PRINA_TEMPLATE_AUTOESCAPE=off restores the old behavior for an install that needs time.
 * - `| raw` under a script policy (84-IMPL): `rawOutput` "sanitize" takes what can run out of the markup,
 *   "sandbox" puts it in a frame of its own. Decided where the output sits in the source: as markup it is
 *   sanitized / framed; inside a tag it is escaped; inside <script> it prints nothing.
 */
import { Liquid } from "liquidjs";
import type { StorageServices } from "../storage/index.js";
import { ValidationError } from "../lib/errors.js";
import { richtextToHtml } from "../content/richtext/html.js";
import { renderedAssetUrl } from "../modules/delivery/served-image.js";
import { sandboxFrame, sanitizeMarkup } from "../content/raw-output.js";
import type { RawMode } from "../content/script-contract.js";
import { markUnit } from "./script-units.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
/**
 * Partial renders per top-level render. A partial that renders itself (directly or through a
 * cycle) would otherwise recurse until the stack blows — liquidjs has no depth limit of its own.
 */
const MAX_PARTIAL_RENDERS = 500;

/** Partial sources by name — the caller picks the variant (published vs edit-marked) before rendering */
export type PartialSource = ReadonlyMap<string, string>;

export interface RenderInput {
  liquid: string;
  /** Render context: entry.values etc. */
  scope: Record<string, unknown>;
  storage: StorageServices;
  /** Template partials reachable through `{% render 'name' with value as blk %}` (39-IMPL) */
  partials?: PartialSource;
  /** Called once per partial name the render actually used — delivery attaches their script.js */
  onPartialUsed?: (name: string) => void;
  /** What `| raw` output becomes (84-IMPL, the workspace's script policy) — absent = "allow", as before */
  rawOutput?: RawMode;
  /** Partials whose output is marked as a script unit (84-IMPL S3): their top-level elements get `data-prina-unit="partial:<name>"` */
  unitPartials?: ReadonlySet<string>;
}

const NO_PARTIALS: PartialSource = new Map();
const UNIT_CAPTURE = "prina_unit_html";
const UNIT_FILTER = "prina_unit";

/**
 * liquidjs fs adapter over the partial map. Names are opaque keys (`ds.hero`), so resolve() returns
 * the name untouched and the extension is empty. Every read is counted for the recursion guard.
 */
function partialFs(partials: PartialSource, onUsed?: (name: string) => void, prepare?: (source: string) => string, units?: ReadonlySet<string>) {
  let reads = 0;
  const read = (name: string): string => {
    if (++reads > MAX_PARTIAL_RENDERS) {
      throw new Error(`Partial render limit exceeded (${MAX_PARTIAL_RENDERS}) — is a partial rendering itself?`);
    }
    const src = partials.get(name);
    if (src === undefined) throw new Error(`Unknown partial '${name}'`);
    onUsed?.(name);
    const source = prepare ? prepare(src) : src;
    // a script unit: what this partial renders is collected and its top-level elements are marked
    return units?.has(name)
      ? `{% capture ${UNIT_CAPTURE} %}${source}{% endcapture %}{{ ${UNIT_CAPTURE} | ${UNIT_FILTER}: "partial:${name}" }}`
      : source;
  };
  return {
    readFileSync: read,
    readFile: async (name: string) => read(name),
    // Always "exists": liquidjs would otherwise fail the lookup with a filesystem ENOENT before
    // reading — reporting through read() names the partial instead
    existsSync: () => true,
    exists: async () => true,
    resolve: (_root: string, name: string) => name,
    contains: async () => true,
    sep: "/",
    dirname: () => "",
    fallback: () => undefined,
  };
}

const ENTITY = /^&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/i;

/** What liquidjs itself would print for a value */
function printed(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(printed).join("");
  return String(v);
}

/**
 * HTML-escape for output. `&` that already starts an entity is left as it is, so text that went through
 * `| escape` (or was stored escaped) is not escaped twice — the result is the same text either way.
 */
export function escapeOutput(v: unknown): string {
  const text = printed(v);
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "<") out += "&lt;";
    else if (c === ">") out += "&gt;";
    else if (c === '"') out += "&#34;";
    else if (c === "'") out += "&#39;";
    else if (c === "&") out += ENTITY.test(text.slice(i, i + 40)) ? "&" : "&amp;";
    else out += c;
  }
  return out;
}

/** Inside <script> / <style> the only thing an output must not do is close the element */
const inRawText = (v: unknown): string => printed(v).replace(/<\/(script|style)/gi, "<\\/$1");

const RAW_TEXT_FILTER = "prina_raw_text";

/**
 * Outputs that sit inside a <script> or <style> element of this source get the raw-text treatment instead of
 * HTML escaping. Decided on the source text: the element and the output are in the same template or partial.
 */
export function markRawTextOutputs(source: string): string {
  if (!/<(script|style)\b/i.test(source)) return source;
  const ranges: Array<[number, number]> = [];
  for (const m of source.matchAll(/<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const start = m.index + m[0].indexOf(">") + 1;
    ranges.push([start, m.index + m[0].length]);
  }
  if (ranges.length === 0) return source;
  return source.replace(/\{\{(-?)([\s\S]*?)(-?)\}\}/g, (whole, open: string, body: string, close: string, at: number) => {
    if (!ranges.some(([a, b]) => at >= a && at < b)) return whole;
    if (/\|\s*raw\s*$/.test(body)) return whole;
    return `{{${open}${body.replace(/\s+$/, "")} | ${RAW_TEXT_FILTER} ${close}}}`;
  });
}

const RAW_DROPPED_FILTER = "prina_raw_dropped";

/**
 * Under a script policy that restricts `| raw` (84-IMPL), an output is treated by where it sits in the
 * source — sanitizing or framing only makes sense for markup between elements:
 *  - inside a <script> element the value would run as code as it is → it prints nothing;
 *  - inside a <style> element → raw text that cannot close the element;
 *  - inside a tag (an attribute value, or the tag itself) → escaped like any other output, so it cannot
 *    step out of its attribute;
 *  - anywhere else it stays `| raw`, and the filter sanitizes or frames it.
 * Read off the source text, like markRawTextOutputs. An odd `<` in text errs to escaping.
 */
export function restrictRawOutputs(source: string): string {
  if (!/\|\s*raw\s*-?\}\}/.test(source)) return source;
  const ranges: Array<[number, number, string]> = [];
  for (const m of source.matchAll(/<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    ranges.push([m.index + m[0].indexOf(">") + 1, m.index + m[0].length, m[1]!.toLowerCase()]);
  }
  // the same text with every Liquid construct blanked — to see only the HTML around an output
  const htmlOnly = source.replace(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g, (m) => " ".repeat(m.length));
  return source.replace(/\{\{(-?)([\s\S]*?)(-?)\}\}/g, (whole, open: string, body: string, close: string, at: number) => {
    const value = body.replace(/\|\s*raw\s*$/, "");
    if (value === body) return whole;
    const inside = ranges.find(([a, b]) => at >= a && at < b)?.[2];
    const out = (filter: string) => `{{${open}${value.replace(/\s+$/, "")}${filter} ${close}}}`;
    if (inside === "script") return out(` | ${RAW_DROPPED_FILTER}`);
    if (inside === "style") return out(` | ${RAW_TEXT_FILTER}`);
    const before = htmlOnly.slice(0, at);
    if (before.lastIndexOf("<") > before.lastIndexOf(">")) return out(" | escape");
    return whole;
  });
}

export const templateAutoEscape = (): boolean => process.env.PRINA_TEMPLATE_AUTOESCAPE !== "off";

/** What a source (the template, each partial) goes through before the engine parses it */
function prepareSource(input: RenderInput): ((source: string) => string) | undefined {
  const autoEscape = templateAutoEscape();
  const restrict = input.rawOutput !== undefined && input.rawOutput !== "allow";
  if (!autoEscape && !restrict) return undefined;
  return (source) => {
    const s = restrict ? restrictRawOutputs(source) : source;
    return autoEscape ? markRawTextOutputs(s) : s;
  };
}

function createEngine(input: RenderInput): Liquid {
  const autoEscape = templateAutoEscape();
  /**
   * Markup this render produced itself (the result of a capture): its values were escaped when it was
   * rendered, so it is written out as it is. Kept by content — a string cannot carry a mark, and a value
   * that happens to equal one of these is, by that equality, the same harmless text.
   */
  const trusted = new Set<string>();
  /** trusted, or nothing in it to escape */
  const fine = (text: string): boolean => trusted.has(text) || escapeOutput(text) === text;
  const engine = new Liquid({
    ...(autoEscape ? { outputEscape: (v: unknown) => { const text = printed(v); return trusted.has(text) ? text : escapeOutput(text); } } : {}),
    // Undefined variables render empty (allows rendering incomplete draft entries — same completeness philosophy)
    strictVariables: false,
    strictFilters: true,
    relativeReference: false,
    // Partials (39-IMPL): names are database keys, resolved as-is; dynamic names let a page template
    // dispatch on the block's `__component` (`{% render blk.__component with blk as blk %}`)
    fs: partialFs(input.partials ?? NO_PARTIALS, input.onPartialUsed, prepareSource(input), input.unitPartials),
    extname: "",
    dynamicPartials: true,
    cache: false,
  });

  engine.registerFilter("won", (v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return "";
    return `₩${n.toLocaleString("ko-KR")}`;
  });

  engine.registerFilter("date_ko", (v: unknown) => {
    const d = v instanceof Date ? v : new Date(String(v));
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일`;
  });

  // Asset value → access URL (S3=presigned, local=serving path). Accepts both media value
  // shapes: "uuid" and {id, alt} (§0.12). Async filter
  engine.registerFilter("asset_url", async (v: unknown, width?: unknown) => {
    const id =
      typeof v === "string" ? v : ((v as { id?: string } | null)?.id ?? "");
    if (!id) return "";
    // Only the id is known (no storageKey), so use the delivery route's redirect path. An image is asked for at
    // the rendered width (68-IMPL) — `{{ x | asset_url: 800 }}` picks another, `asset_url: 0` keeps the size;
    // a file that is not an image ignores it
    if (width === undefined) return renderedAssetUrl(id);
    const w = Number(width);
    return Number.isFinite(w) && w > 0 ? `/delivery/assets/${id}?w=${Math.round(w)}` : `/delivery/assets/${id}`;
  });

  // Usage-level alt of a media value ({id, alt} shape); "" for bare uuids/absent overrides.
  // (Asset-level alt needs populate, which the html render path skips — todo 0.12 note.)
  engine.registerFilter("asset_alt", (v: unknown) => {
    if (v && typeof v === "object") {
      const alt = (v as { alt?: string | null }).alt;
      return typeof alt === "string" ? alt : "";
    }
    return "";
  });

  // Richtext (ProseMirror JSON) → HTML. `{{ values.body }}` alone prints [object Object] — the value is a
  // tree, not a string. Tags come from the schema; text is escaped; images resolve by asset id (32-IMPL).
  // `raw`: this filter's result is markup — it is not escaped on the way out
  // (and trusted when a template keeps it in a variable first: `assign body = x | richtext_to_html | strip`)
  engine.registerFilter("richtext_to_html", {
    handler: (v: unknown) => {
      const html = richtextToHtml(v);
      if (html !== "") trusted.add(html);
      return html;
    },
    raw: true,
  });

  if (autoEscape) {
    // One escape everywhere: `| escape` and the output escape are the same function, so their order and
    // number do not matter (the engine's own `escape` would turn an already escaped & into &amp;amp;)
    engine.registerFilter("escape", escapeOutput);
    // The line breaks are markup, the text between them is not
    engine.registerFilter("newline_to_br", {
      handler: (v: unknown) => {
        const html = escapeOutput(v).replace(/\r?\n/g, "<br />\n");
        if (html !== "") trusted.add(html);
        return html;
      },
      raw: true,
    });
    // JSON is data for a script or an attribute the author quoted — entities would corrupt it
    engine.registerFilter("json", { handler: engine.filters["json"] as (...a: unknown[]) => unknown, raw: true });
    engine.registerFilter(RAW_TEXT_FILTER, { handler: inRawText, raw: true });

    // What a capture holds is markup this template rendered — remember it
    const Capture = engine.tags["capture"] as unknown as new (...a: never[]) => { variable: string; render(ctx: { bottom(): Record<string, unknown> }): Generator<unknown, unknown, unknown> };
    engine.registerTag("capture", class extends Capture {
      override *render(ctx: { bottom(): Record<string, unknown> }): Generator<unknown, unknown, unknown> {
        const result = yield* super.render(ctx);
        const held = ctx.bottom()[this.variable];
        if (typeof held === "string" && held !== "") trusted.add(held);
        return result;
      }
    } as never);
    // …and it stays trusted through the filters templates use to tidy or join markup
    const builtin = (name: string) => engine.filters[name] as (this: unknown, ...a: unknown[]) => unknown;
    for (const name of ["strip", "lstrip", "rstrip", "strip_newlines"]) {
      const base = builtin(name);
      engine.registerFilter(name, function (this: unknown, v: unknown, ...rest: unknown[]) {
        const out = base.call(this, v, ...rest);
        if (typeof v === "string" && typeof out === "string" && trusted.has(v) && out !== "") trusted.add(out);
        return out;
      });
    }
    // Putting trusted markup into text that has nothing to escape (a link into an escaped sentence), or
    // swapping harmless text inside trusted markup. Inside trusted markup the pattern must itself be harmless
    // text — taking a quote or an angle bracket out of markup could let a value step out of its attribute.
    for (const name of ["replace", "replace_first", "replace_last", "remove", "remove_first", "remove_last"]) {
      const base = builtin(name);
      if (!base) continue;
      const removes = name.startsWith("remove");
      engine.registerFilter(name, function (this: unknown, v: unknown, pattern: unknown, replacement: unknown, ...rest: unknown[]) {
        const out = removes ? base.call(this, v, pattern, ...rest) : base.call(this, v, pattern, replacement, ...rest);
        const [text, pat, repl] = [printed(v), printed(pattern), removes ? "" : printed(replacement)];
        const patternOk = trusted.has(text) ? escapeOutput(pat) === pat : true;
        if (typeof out === "string" && out !== "" && fine(text) && fine(repl) && patternOk && (trusted.has(text) || trusted.has(repl))) trusted.add(out);
        return out;
      });
    }
    for (const name of ["append", "prepend"]) {
      const base = builtin(name);
      engine.registerFilter(name, function (this: unknown, v: unknown, arg: unknown, ...rest: unknown[]) {
        const out = base.call(this, v, arg, ...rest);
        const [a, b] = [printed(v), printed(arg)];
        // joined from parts that are each trusted or have nothing to escape — and at least one is markup
        if (typeof out === "string" && fine(a) && fine(b) && (trusted.has(a) || trusted.has(b))) trusted.add(out);
        return out;
      });
    }
  }

  // `| raw` under a script policy (84-IMPL): the value is an author's code — see restrictRawOutputs for
  // where it sits; here, as markup between elements
  if (input.rawOutput === "sanitize" || input.rawOutput === "sandbox") {
    const treat = input.rawOutput === "sanitize" ? sanitizeMarkup : sandboxFrame;
    engine.registerFilter("raw", {
      handler: (v: unknown) => {
        const html = treat(printed(v));
        if (html !== "") trusted.add(html);
        return html;
      },
      raw: true,
    });
    engine.registerFilter(RAW_DROPPED_FILTER, { handler: () => "", raw: true });
    if (!autoEscape) engine.registerFilter(RAW_TEXT_FILTER, { handler: inRawText, raw: true });
  }

  if (input.unitPartials && input.unitPartials.size > 0) {
    engine.registerFilter(UNIT_FILTER, {
      handler: (v: unknown, unit: unknown) => {
        const html = markUnit(printed(v), String(unit));
        if (html !== "") trusted.add(html);
        return html;
      },
      raw: true,
    });
  }

  void input.storage; // unused for now since asset_url redirects — keep the signature
  return engine;
}

export async function renderLiquid(input: RenderInput): Promise<string> {
  const engine = createEngine(input);
  let html: string;
  try {
    const prepare = prepareSource(input);
    html = (await engine.parseAndRender(prepare ? prepare(input.liquid) : input.liquid, input.scope)) as string;
  } catch (e) {
    throw new ValidationError(
      `Template render error: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (Buffer.byteLength(html) > MAX_OUTPUT_BYTES) {
    throw new ValidationError("Render output is too large (1MB limit)");
  }
  return html;
}
