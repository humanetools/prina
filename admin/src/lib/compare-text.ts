/**
 * Two texts side by side: which parts of them are the same. Lines are matched first; a line that differs is
 * matched word by word with the one it stands against.
 */
export interface Part { text: string; same: boolean }
/** One row of the two columns; null = the other text has a line here that this one does not */
export interface Row { left: Part[] | null; right: Part[] | null }
export interface Comparison { identical: boolean; rows: Row[]; /** characters of the left text found in the right one */ same: number }

/** Beyond this many cells the longest common run is not worked out: matches are taken in order instead */
const MAX_CELLS = 4_000_000;

/** Pairs of indexes at which a and b hold the same item, in order */
function matches(a: string[], b: string[]): Array<[number, number]> {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const out: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) out.push([i, i]);

  const n = endA - start, m = endB - start;
  if (n * m > MAX_CELLS) {
    const at = new Map<string, number[]>();
    for (let j = start; j < endB; j++) at.set(b[j]!, [...(at.get(b[j]!) ?? []), j]);
    let from = start;
    for (let i = start; i < endA; i++) {
      const j = at.get(a[i]!)?.find((x) => x >= from);
      if (j !== undefined) { out.push([i, j]); from = j + 1; }
    }
  } else if (n > 0 && m > 0) {
    // longest common subsequence
    const w = m + 1;
    const len = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        len[i * w + j] = a[start + i] === b[start + j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
      }
    }
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[start + i] === b[start + j]) { out.push([start + i, start + j]); i++; j++; }
      else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) i++;
      else j++;
    }
  }
  for (let i = 0; i < a.length - endA; i++) out.push([endA + i, endB + i]);
  return out;
}

const join = (tokens: string[], same: Set<number>): Part[] => {
  const parts: Part[] = [];
  tokens.forEach((text, i) => {
    const last = parts.at(-1);
    if (last && last.same === same.has(i)) last.text += text;
    else parts.push({ text, same: same.has(i) });
  });
  return parts;
};
const wordsOf = (line: string): string[] => line.match(/\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [];

function against(left: string, right: string): Row {
  const a = wordsOf(left), b = wordsOf(right);
  // a space both lines happen to have is not something they share
  const pairs = matches(a, b);
  const shared = pairs.some(([i]) => /[\p{L}\p{N}]/u.test(a[i]!)) ? pairs : [];
  return { left: join(a, new Set(shared.map(([i]) => i))), right: join(b, new Set(shared.map(([, j]) => j))) };
}

export function compareTexts(left: string, right: string): Comparison {
  if (left === right) return { identical: true, rows: [{ left: [{ text: left, same: true }], right: [{ text: right, same: true }] }], same: left.length };
  const a = left.split("\n"), b = right.split("\n");
  const rows: Row[] = [];
  let i = 0, j = 0, same = 0;
  // the length given for a text counts its line ends, so a line both have counts with the end both have
  const put = (row: Row) => {
    const found = (row.left ?? []).filter((p) => p.same);
    rows.push(row);
    if (found.length) same += found.reduce((n, p) => n + p.text.length, 0) + (i < a.length && j < b.length ? 1 : 0);
  };
  for (const [x, y] of [...matches(a, b), [a.length, b.length] as [number, number]]) {
    while (i < x || j < y) {
      if (i < x && j < y) put(against(a[i++]!, b[j++]!));
      else if (i < x) rows.push({ left: [{ text: a[i++]!, same: false }], right: null });
      else rows.push({ left: null, right: [{ text: b[j++]!, same: false }] });
    }
    if (x < a.length) { i = x + 1; j = y + 1; put({ left: [{ text: a[x]!, same: true }], right: [{ text: b[y]!, same: true }] }); }
  }
  return { identical: false, rows, same };
}
