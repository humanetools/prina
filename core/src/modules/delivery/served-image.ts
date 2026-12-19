/**
 * Which form of an asset `/delivery/assets/:id` serves (68-IMPL-delivery-images-via-imgproxy).
 *
 * A raster image goes through imgproxy, so the format follows imgproxy's settings (WebP to a browser that takes
 * it, with IMGPROXY_AUTO_WEBP) and `?w=` scales it down. Everything else — and `?original=1` — is the stored
 * file as before. Widths snap to a short list, so a page cannot make imgproxy produce a new variant per pixel.
 */

/** Widths an image is scaled to — a requested width rounds up to the next one */
export const SERVED_WIDTHS = [320, 480, 640, 800, 1024, 1280, 1600, 2048, 2560] as const;

/** The width HTML that Prina renders asks for (templates, rich text) */
export const RENDERED_IMAGE_WIDTH = 1600;

/** Formats imgproxy turns into a smaller one without loss of meaning; svg (vector) and gif (animation) stay as stored */
const CONVERTIBLE = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/tiff", "image/bmp", "image/heic", "image/heif"]);

export function isConvertibleImage(mime: string): boolean {
  return CONVERTIBLE.has(mime.toLowerCase());
}

/** `?w=` → a snapped width; 0 = keep the size. Garbage reads as 0 */
export function servedWidth(raw: unknown): number {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return SERVED_WIDTHS.find((w) => w >= n) ?? SERVED_WIDTHS[SERVED_WIDTHS.length - 1]!;
}

/** The address HTML uses for an asset — images are asked for at the rendered width */
export function renderedAssetUrl(id: string): string {
  return `/delivery/assets/${id}?w=${RENDERED_IMAGE_WIDTH}`;
}
