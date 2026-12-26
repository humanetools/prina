/**
 * Responsive images in HTML that Prina renders (templates, list fragments, rich text).
 *
 * Every image used to be asked for at one width (RENDERED_IMAGE_WIDTH): a 400px card downloaded 1600px, and
 * a retina screen never got more than 1600. After a render, each `<img>` whose `src` is that default address
 * gets a `srcset` with the widths delivery serves (SERVED_WIDTHS) — up to the stored image's own width — so the
 * browser picks by displayed size and screen density. Markup changes nothing to benefit.
 *
 * - `sizes`: what the markup wrote is kept (a card writes e.g. `sizes="(min-width: 1024px) 33vw, 100vw"`).
 *   Without one, DEFAULT_SIZES: full width up to 1600 CSS px — so a 1x desktop gets what it got before,
 *   a phone gets less and a retina screen more.
 * - Left alone: an `<img>` that already has `srcset`, an explicit width (`asset_url: 800`), the original
 *   (`asset_url: 0`, `?original=1`), and files imgproxy does not convert (svg, gif) or that are not images.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { assets } from "../../db/schema/index.js";
import { isConvertibleImage, RENDERED_IMAGE_WIDTH, SERVED_WIDTHS } from "./served-image.js";

export const DEFAULT_SIZES = `(max-width: ${RENDERED_IMAGE_WIDTH}px) 100vw, ${RENDERED_IMAGE_WIDTH}px`;

const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTR = /\ssrc\s*=\s*(["'])\/delivery\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\?w=(\d+)\1/i;
const HAS_SRCSET = /\ssrcset\s*=/i;
const HAS_SIZES = /\ssizes\s*=/i;

/** The srcset candidates for an image `width` px wide (null = unknown: every served width) */
export function srcsetFor(id: string, width: number | null): string {
  const url = (w: number) => `/delivery/assets/${id}?w=${w}`;
  if (!width || width <= 0) return SERVED_WIDTHS.map((w) => `${url(w)} ${w}w`).join(", ");
  const parts = SERVED_WIDTHS.filter((w) => w < width).map((w) => `${url(w)} ${w}w`);
  // the image at its own size: the next served width does not enlarge it, so it is described by its real width
  const top = SERVED_WIDTHS.find((w) => w >= width) ?? SERVED_WIDTHS[SERVED_WIDTHS.length - 1]!;
  parts.push(`${url(top)} ${Math.min(width, top)}w`);
  return parts.join(", ");
}

/** Adds srcset (and a default sizes) to the rendered images of `html` */
export async function addImageSrcsets(db: Db, workspaceId: string, html: string): Promise<string> {
  if (!html.includes("/delivery/assets/")) return html;
  const ids = new Set<string>();
  for (const tag of html.match(IMG_TAG) ?? []) {
    const m = SRC_ATTR.exec(tag);
    if (m && Number(m[3]) === RENDERED_IMAGE_WIDTH && !HAS_SRCSET.test(tag)) ids.add(m[2]!.toLowerCase());
  }
  if (ids.size === 0) return html;
  const rows = await db
    .select({ id: assets.id, mime: assets.mime, width: assets.width })
    .from(assets)
    .where(and(eq(assets.workspaceId, workspaceId), inArray(assets.id, [...ids])));
  const known = new Map(rows.filter((r) => isConvertibleImage(r.mime)).map((r) => [r.id.toLowerCase(), r.width]));
  if (known.size === 0) return html;
  return html.replace(IMG_TAG, (tag) => {
    const m = SRC_ATTR.exec(tag);
    if (!m || Number(m[3]) !== RENDERED_IMAGE_WIDTH || HAS_SRCSET.test(tag)) return tag;
    const id = m[2]!.toLowerCase();
    if (!known.has(id)) return tag;
    const extra = ` srcset="${srcsetFor(m[2]!, known.get(id) ?? null)}"${HAS_SIZES.test(tag) ? "" : ` sizes="${DEFAULT_SIZES}"`}`;
    // after the src attribute, so the tag keeps its shape (self-closing or not)
    const at = m.index! + m[0].length;
    return tag.slice(0, at) + extra + tag.slice(at);
  });
}
