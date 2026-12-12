/**
 * A single byte range from a Range header (RFC 9110 §14.1.2) — what a video player sends to seek.
 * `bytes=a-b`, `bytes=a-`, `bytes=-n`. Several ranges or another unit read as "no range" (the whole file is
 * served, which a client must accept). A range that starts past the end is "unsatisfiable" (416).
 */
export function parseByteRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}
