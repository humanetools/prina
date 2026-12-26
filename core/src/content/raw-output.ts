/**
 * What `| raw` output becomes when the workspace's script policy says so (84-IMPL).
 *
 * `| raw` is how a template prints a value as markup — an embed code an author pasted into a field. That
 * value is code nobody committed or reviewed. Two answers besides leaving it alone:
 *
 *  - sanitize: the markup stays, what can run is taken out (scripts, event handlers, script URLs).
 *    Hygiene, not a boundary: it removes the known ways markup runs code.
 *  - sandbox: the whole piece goes into an `<iframe sandbox>` with its own, empty origin. The browser keeps
 *    it from the page's DOM, cookies and storage. This is the boundary.
 *
 * Both are done on the server, at render — nothing here depends on a script running in the page.
 */
import { parseFragment, serialize, type DefaultTreeAdapterTypes as T } from "parse5";

/** Elements that run code, load code, or change how the rest of the page is read */
const DROPPED = new Set([
  "script", "noscript", "object", "embed", "applet", "base", "meta", "link", "template", "frame", "frameset", "portal",
  // foreign content the HTML parser and a later re-parse can disagree on
  "math", "foreignobject",
]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "poster", "data", "background", "cite", "longdesc", "manifest", "ping"]);
const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
/** SMIL elements can set an attribute after the fact — `<set attributeName="href" to="javascript:…">` */
const ANIMATES = new Set(["set", "animate", "animatetransform", "animatemotion"]);

/** Stand-ins for < and > in attribute values while serializing (the serializer does not escape them) */
const LT = "\uE000";
const GT = "\uE001";

function safeUrl(value: string, image: boolean): boolean {
  // a browser drops tabs and line breaks anywhere in a URL and control characters and spaces at its start
  const url = value.replace(/[\u0000-\u0020\u007f-\u009f]+/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === undefined) return true; // relative, #fragment, //host
  if (SAFE_SCHEMES.has(scheme)) return true;
  return image && scheme === "data" && /^data:image\/(png|jpe?g|gif|webp|avif)[;,]/i.test(url);
}

function clean(parent: T.ParentNode): void {
  parent.childNodes = parent.childNodes.filter((node) => {
    if (!("tagName" in node)) return node.nodeName !== "#comment" || !/^\s*\[if|<!\[endif/i.test((node as T.CommentNode).data);
    const tag = node.tagName.toLowerCase();
    // a name no element has (`<scr<script>`): nothing to keep, and nothing to argue about on a re-parse
    if (DROPPED.has(tag) || !/^[a-z][a-z0-9:_-]*$/.test(tag)) return false;
    const attr = (name: string) => node.attrs.find((a) => a.name.toLowerCase() === name)?.value ?? "";
    if (ANIMATES.has(tag) && /^(on|(xlink:)?href$)/i.test(attr("attributename").trim())) return false;
    node.attrs = node.attrs.filter((a) => {
      const name = (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase();
      if (name.startsWith("on")) return false;
      if (name === "srcdoc") return false;
      if ((URL_ATTRS.has(name) || URL_ATTRS.has(a.name.toLowerCase())) && !safeUrl(a.value, tag === "img" && name === "src")) return false;
      // angle brackets in an attribute value are written as entities (below): markup-looking text in an
      // attribute must stay text wherever the result is put — also inside <textarea>, <title>, <style>
      a.value = a.value.replace(/</g, LT).replace(/>/g, GT);
      return true;
    });
    clean(node);
    // <template> is dropped above; its content fragment never needs a visit
    return true;
  });
}

/** Markup with what can run taken out */
export function sanitizeMarkup(html: string): string {
  if (html === "" || !/[<&]/.test(html)) return html;
  const fragment = parseFragment(html.replace(/[\uE000\uE001]/g, ""));
  clean(fragment);
  return serialize(fragment).replace(/\uE000/g, "&lt;").replace(/\uE001/g, "&gt;");
}

/** Reports the frame's height to the page — first thing in the frame, so the content cannot swallow it */
const REPORTER =
  "(function(){var s=function(){parent.postMessage({prinaRawHeight:document.documentElement.scrollHeight},'*')};" +
  "addEventListener('load',s);try{new ResizeObserver(s).observe(document.documentElement)}catch(e){setInterval(s,500)}})()";

const attr = (text: string): string => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Marks the frames this module makes — the page-side listener finds them by it */
export const RAW_FRAME_ATTR = "data-prina-raw";

/**
 * The piece inside a frame of its own. No `allow-same-origin`: the frame's origin is empty, so it has no
 * way to the page's DOM, cookies or storage. No `allow-top-navigation`: it cannot send the page elsewhere.
 * Links open in a new tab (`<base target>`); forms and popups work, as embeds need them.
 */
export function sandboxFrame(html: string): string {
  if (html.trim() === "") return "";
  const doc =
    `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><script>${REPORTER}</script>` +
    `<style>html,body{margin:0;padding:0;background:transparent}</style></head><body>${html}</body></html>`;
  return `<iframe ${RAW_FRAME_ATTR} sandbox="allow-scripts allow-popups allow-forms" srcdoc="${attr(doc)}" title="Embedded content" scrolling="no" style="display:block;width:100%;border:0"></iframe>`;
}

/**
 * Page side: sizes each frame to what it reports. Only a number is taken from the frame, and only for the
 * frame the message came from. Without it the frames keep the browser's default height.
 */
export const RAW_FRAME_RUNTIME =
  "(function(){if(window.__prinaRawFrames)return;window.__prinaRawFrames=1;addEventListener('message',function(e){" +
  "var h=e.data&&e.data.prinaRawHeight;if(typeof h!=='number'||!(h>=0))return;" +
  `var f=document.querySelectorAll('iframe[${RAW_FRAME_ATTR}]');for(var i=0;i<f.length;i++)if(f[i].contentWindow===e.source){` +
  "f[i].style.height=Math.min(20000,Math.ceil(h))+'px';break}})})();";

export const hasRawFrames = (html: string): boolean => html.includes(`<iframe ${RAW_FRAME_ATTR} `);
