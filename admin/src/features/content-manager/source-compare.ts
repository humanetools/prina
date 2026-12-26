/**
 * What changed between two values of a field (87-IMPL): rich text read as its lines, and blocks paired with
 * themselves — by their stable `_id` — so a block that only moved is not shown as removed and added again.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** A rich text document as plain lines, one per paragraph, heading, list item or table cell */
export function richtextLines(doc: unknown): string {
  const lines: string[] = [];
  const inline = (n: Obj): string =>
    n.type === "text" ? String(n.text ?? "") : n.type === "hardBreak" ? "\n" : ((n.content as Obj[] | undefined) ?? []).map(inline).join("");
  const walk = (n: Obj) => {
    const kids = ((n.content as unknown[] | undefined) ?? []).filter(isObj);
    if (n.type === "image") lines.push(`[image${isObj(n.attrs) && n.attrs.alt ? `: ${String(n.attrs.alt)}` : ""}]`);
    else if (kids.some((k) => k.type === "text" || k.type === "hardBreak")) lines.push(inline(n));
    else kids.forEach(walk);
  };
  if (isObj(doc)) walk(doc);
  return lines.join("\n");
}

/** Same content: block ids, the order of keys and the way an empty value is stored do not count */
export function sameValue(a: unknown, b: unknown): boolean {
  const plain = (v: unknown): unknown => {
    if (v === undefined || v === "" || v === false || (Array.isArray(v) && v.length === 0)) return null;
    if (Array.isArray(v)) return v.map(plain);
    if (!isObj(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().filter((k) => k !== "_id").map((k) => [k, plain(v[k])]).filter(([, x]) => x !== null));
  };
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b));
}

export interface BlockChange { kind: "added" | "removed" | "changed"; was: Obj | null; now: Obj | null; /** 1-based, where it stands now (removed: stood) */ at: number }

/** Blocks added, removed and changed, and whether those that stayed stand in another order */
export function compareBlocks(was: unknown, now: unknown): { changes: BlockChange[]; same: number; reordered: boolean } {
  const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : isObj(v) ? [v] : []);
  const a = list(was), b = list(now);
  const partner = new Map<number, number>(); // index in b → index in a
  const taken = new Set<number>();
  const pair = (j: number, i: number) => { if (i >= 0) { partner.set(j, i); taken.add(i); } };
  const free = (j: number) => !partner.has(j);
  b.forEach((y, j) => { if (y._id) pair(j, a.findIndex((x, i) => !taken.has(i) && x._id === y._id)); });
  b.forEach((y, j) => { if (free(j)) pair(j, a.findIndex((x, i) => !taken.has(i) && sameValue(x, y))); });
  // without an id on both sides the place is the best guess, for a block of the same kind
  b.forEach((y, j) => { const x = a[j]; if (free(j) && x && !taken.has(j) && !(x._id && y._id) && x.__component === y.__component) pair(j, j); });

  const changes: BlockChange[] = [];
  b.forEach((y, j) => {
    const i = partner.get(j);
    if (i === undefined) changes.push({ kind: "added", was: null, now: y, at: j + 1 });
    else if (!sameValue(a[i], y)) changes.push({ kind: "changed", was: a[i]!, now: y, at: j + 1 });
  });
  a.forEach((x, i) => { if (!taken.has(i)) changes.push({ kind: "removed", was: x, now: null, at: i + 1 }); });
  const order = b.map((_, j) => partner.get(j)).filter((i): i is number => i !== undefined);
  return { changes, same: b.length - changes.filter((c) => c.kind !== "removed").length, reordered: order.some((i, k) => k > 0 && i < order[k - 1]!) };
}
