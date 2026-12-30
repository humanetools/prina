/**
 * Taxonomy nodes as a folder tree (file-explorer grammar): a chevron tile per branch, no rules between
 * rows, select on click, rename in place (double-click / F2 / pencil), "new folder" rows that only ask
 * for a name — the slug is derived. The server returns parents before children, siblings in their order;
 * a node is dragged among its siblings (or moved with Alt+↑ / Alt+↓) to change that order.
 */
import { useState, type ReactNode } from "react";
import { IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import type { TaxonomyNode } from "../../api/types";
import { slugForNode } from "./slug";

/** Where a new node is being typed: a parent id, or "root" */
export type Draft = { parentId: string | null } | null;

/** In-place name editor — Enter / blur commits a changed, non-empty name; Escape cancels. Shared with the DAM folder tree. */
export function NameInput({ initial, onCommit, onCancel }: { initial: string; onCommit(name: string): void; onCancel(): void }) {
  const [value, setValue] = useState(initial);
  const commit = () => (value.trim() && value.trim() !== initial ? onCommit(value.trim()) : onCancel());
  return (
    <input
      className="tax-name-input" autoFocus value={value}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") onCancel();
      }}
    />
  );
}

export function TaxonomyTree({
  nodes, selectedId, onSelect, draft, setDraft, onCreate, onRename, onDelete, onReorder,
}: {
  nodes: TaxonomyNode[];
  selectedId: string | null;
  onSelect(id: string | null): void;
  draft: Draft;
  setDraft(d: Draft): void;
  onCreate(parentId: string | null, name: string, slug: string): void;
  onRename(id: string, name: string): void;
  onDelete(node: TaxonomyNode): void;
  /** the children of one parent, in a new order */
  onReorder(parentId: string | null, ids: string[]): void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const toggle = (id: string, open?: boolean) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (open ?? next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const childrenOf = (parentId: string | null) => nodes.filter((n) => n.parentId === parentId);
  // dragging: which node, and where it would land (before or after a sibling)
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  const dragged = dragId ? nodes.find((n) => n.id === dragId) : undefined;
  const moveTo = (node: TaxonomyNode, targetId: string, after: boolean) => {
    const ids = childrenOf(node.parentId).map((n) => n.id).filter((id) => id !== node.id);
    const at = ids.indexOf(targetId);
    if (at < 0) return;
    ids.splice(after ? at + 1 : at, 0, node.id);
    const before = childrenOf(node.parentId).map((n) => n.id);
    if (ids.join() !== before.join()) onReorder(node.parentId, ids);
  };
  const step = (node: TaxonomyNode, by: -1 | 1) => {
    const sibs = childrenOf(node.parentId);
    const i = sibs.findIndex((n) => n.id === node.id);
    const j = i + by;
    if (j < 0 || j >= sibs.length) return;
    moveTo(node, sibs[j]!.id, by === 1);
  };
  const draftRow = (parentId: string | null, depth: number) =>
    draft && draft.parentId === parentId ? (
      <div className="tax-row" style={{ paddingLeft: `${0.6 + depth * 2}rem` }}>
        <span className="tax-caret-slot" />
        <NameInput
          initial=""
          onCancel={() => setDraft(null)}
          onCommit={(name) => {
            onCreate(parentId, name, slugForNode(name, childrenOf(parentId).map((n) => n.slug)));
            setDraft(null);
          }}
        />
      </div>
    ) : null;

  const renderLevel = (parentId: string | null, depth: number): ReactNode =>
    childrenOf(parentId).map((n) => {
      const hasKids = nodes.some((c) => c.parentId === n.id);
      const open = !collapsed.has(n.id);
      return (
        <div key={n.id} role="treeitem" aria-expanded={hasKids ? open : undefined} aria-selected={n.id === selectedId}>
          <div
            className={[
              "tax-row",
              n.id === selectedId ? "selected" : "",
              n.id === dragId ? "dragging" : "",
              dropAt?.id === n.id ? (dropAt.after ? "drop-after" : "drop-before") : "",
            ].filter(Boolean).join(" ")}
            style={{ paddingLeft: `${0.6 + depth * 2}rem` }}
            tabIndex={0}
            draggable={renamingId !== n.id}
            onDragStart={(e) => { setDragId(n.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", n.id); }}
            onDragEnd={() => { setDragId(null); setDropAt(null); }}
            onDragOver={(e) => {
              // only among siblings: the order is within one parent
              if (!dragged || dragged.id === n.id || dragged.parentId !== n.parentId) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              const after = e.clientY > r.top + r.height / 2;
              if (dropAt?.id !== n.id || dropAt.after !== after) setDropAt({ id: n.id, after });
            }}
            onDragLeave={() => { if (dropAt?.id === n.id) setDropAt(null); }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragged && dropAt?.id === n.id) moveTo(dragged, n.id, dropAt.after);
              setDragId(null);
              setDropAt(null);
            }}
            onClick={() => onSelect(n.id)}
            onDoubleClick={() => setRenamingId(n.id)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "F2") setRenamingId(n.id);
              if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); step(n, -1); }
              if (e.altKey && e.key === "ArrowDown") { e.preventDefault(); step(n, 1); }
              if (e.key === "ArrowRight" && hasKids) toggle(n.id, true);
              if (e.key === "ArrowLeft" && hasKids) toggle(n.id, false);
            }}
          >
            {hasKids ? (
              <button
                className={open ? "tax-caret open" : "tax-caret"} aria-label={open ? "Collapse" : "Expand"}
                onClick={(e) => { e.stopPropagation(); toggle(n.id); }}
              >
                <svg width="1rem" height="1rem" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <path d="M4.4 2.4 8 6l-3.6 3.6" />
                </svg>
              </button>
            ) : (
              <span className="tax-caret-slot" />
            )}
            {renamingId === n.id ? (
              <NameInput
                initial={n.name}
                onCancel={() => setRenamingId(null)}
                onCommit={(name) => { onRename(n.id, name); setRenamingId(null); }}
              />
            ) : (
              <span className="tax-name">{n.name}</span>
            )}
            {n.entryComponentUid && renamingId !== n.id && (
              <span className="tax-attr-dot" title={`Entry component: ${n.entryComponentUid}`} />
            )}
            <span className="tax-row-actions" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
              <button className="btn btn-ghost btn-icon" title="New node inside"
                onClick={() => { toggle(n.id, true); setDraft({ parentId: n.id }); }}>
                <IconPlus size="1.3rem" />
              </button>
              <button className="btn btn-ghost btn-icon" title="Rename (F2)" onClick={() => setRenamingId(n.id)}>
                <IconPencil size="1.3rem" />
              </button>
              <button className="btn btn-ghost btn-icon tax-del" title="Delete with everything inside" onClick={() => onDelete(n)}>
                <IconTrash size="1.3rem" />
              </button>
            </span>
          </div>
          {open && renderLevel(n.id, depth + 1)}
          {draftRow(n.id, depth + 1)}
        </div>
      );
    });

  return (
    <div className="tax-tree" role="tree" onClick={() => onSelect(null)}>
      <div onClick={(e) => e.stopPropagation()}>
        {renderLevel(null, 0)}
        {draftRow(null, 0)}
      </div>
      {nodes.length === 0 && !draft && <p className="tax-empty">No nodes yet — add the first one.</p>}
    </div>
  );
}
