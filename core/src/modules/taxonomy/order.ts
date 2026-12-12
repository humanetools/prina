/**
 * Order of taxonomy nodes — siblings by `position`, then as before (by path).
 *
 * Nodes come out of the database ordered by path (parents before children, depth-first). This keeps that
 * shape and only changes the order *among siblings*: by position first, path second. With every position
 * equal (all nodes made before positions were set) the result is exactly the old path order.
 */
export function orderNodes<T extends { id: string; parentId: string | null; position: number }>(byPath: T[]): T[] {
  const rank = new Map(byPath.map((n, i) => [n.id, i]));
  const children = new Map<string | null, T[]>();
  for (const n of byPath) {
    // a node whose parent is not in the list is treated as a root, so nothing is ever dropped
    const parent = n.parentId !== null && rank.has(n.parentId) ? n.parentId : null;
    const list = children.get(parent);
    if (list) list.push(n);
    else children.set(parent, [n]);
  }
  for (const list of children.values()) list.sort((a, b) => a.position - b.position || rank.get(a.id)! - rank.get(b.id)!);
  const out: T[] = [];
  const visit = (parent: string | null) => {
    for (const n of children.get(parent) ?? []) {
      out.push(n);
      visit(n.id);
    }
  };
  visit(null);
  return out;
}
