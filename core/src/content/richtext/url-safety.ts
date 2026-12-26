/**
 * Which addresses a rich text link or image may carry.
 *
 * A link is followed by a visitor's browser on the site, so its address is not just text: "javascript:…" runs
 * as script on that site when clicked. The kinds allowed are the same for every site, so they are fixed here —
 * web addresses, mail, phone, and addresses inside the site (relative). Checked when a value is saved and
 * again when it is written out as HTML (values saved before the check existed, or written past it).
 */

/** What a browser does to an address before reading its scheme: tabs and line breaks vanish, the ends are trimmed */
const asBrowserReads = (raw: string): string =>
  // eslint-disable-next-line no-control-regex
  raw.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+|[\u0000- ]+$/g, "");

const schemeOf = (address: string): string | null => /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(address)?.[1]?.toLowerCase() ?? null;

const LINK_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const IMAGE_SCHEMES = new Set(["http", "https"]);

/** A link address: http(s), mailto, tel, or one without a scheme (a path, a query, an anchor, //host) */
export function isSafeLinkHref(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const scheme = schemeOf(asBrowserReads(raw));
  return scheme === null || LINK_SCHEMES.has(scheme);
}

/** An image address: http(s), one without a scheme, or an inline raster image (data:image/…, not SVG) */
export function isSafeImageSrc(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const address = asBrowserReads(raw);
  const scheme = schemeOf(address);
  if (scheme === null || IMAGE_SCHEMES.has(scheme)) return true;
  return /^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(address);
}

export const LINK_RULE = "http(s), mailto, tel, or an address inside the site";
export const IMAGE_RULE = "http(s), an address inside the site, or an inline image";
