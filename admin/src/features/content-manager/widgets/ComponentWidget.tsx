/** component / dynamic_zone widgets — blocks stack as collapsible cards, new blocks come from a tile picker */
import { useContext, useState } from "react";
import { IconCirclePlus } from "@tabler/icons-react";
import { useComponents } from "../../../hooks/queries";
import { Spinner } from "../../../components/common/Spinner";
import { confirmDialog } from "../../../components/common/ConfirmDialog";
import type { WidgetProps } from "./BasicWidgets";
import { FieldRow } from "./FieldRow";
import { BlockCard, blockSummary } from "./BlockCard";
import { ComponentPicker } from "./ComponentPicker";
import { BlockPreview } from "./BlockPreview";
import { FieldType, type FieldDef } from "../../../api/types";
import { FieldPathContext, FieldProblemsContext, itemPath, missingInside, MissingFieldsContext, problemsInside } from "../fieldPath";

/** A copy of a block without its `_id`s (its own and those of the blocks inside) — the copy gets new ones on save */
function withoutIds<T>(v: T): T {
  if (Array.isArray(v)) return v.map(withoutIds) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (k !== "_id") out[k] = withoutIds(x);
    return out as T;
  }
  return v;
}

/** What a new block or item starts with: the defaults of its component's fields (an enumeration's default) */
function initialOf(fields: FieldDef[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields ?? []) if (f.type === FieldType.Enum && typeof f.default === "string") out[f.name] = f.default;
  return out;
}

type Obj = Record<string, unknown>;

/** Did someone put anything into this block? What it starts with (an option's default, a switch left off) is nothing */
export function hasContent(item: Obj, fields: FieldDef[] | undefined): boolean {
  const own = ([k]: [string, unknown]) => k !== "_id" && k !== "__component";
  const filled = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(filled);
    if (v && typeof v === "object") return Object.entries(v).filter(own).some(([, x]) => filled(x));
    return v !== null && v !== undefined && v !== "" && v !== false;
  };
  const start = initialOf(fields);
  return Object.entries(item).filter(own).some(([k, v]) => v !== start[k] && filled(v));
}

/** Removing a block with content in it is asked first — one press used to throw a whole section away */
const mayRemove = async (item: Obj, fields: FieldDef[] | undefined, title: string): Promise<boolean> =>
  !hasContent(item, fields) ||
  confirmDialog(`Remove '${title}' and everything in it?`, { confirmLabel: "Remove", danger: true });

function ComponentFields({
  componentUid,
  value,
  onChange,
}: {
  componentUid: string;
  value: Obj;
  onChange(v: Obj): void;
}) {
  const { data: components, isError, isFetching, refetch } = useComponents();
  const comp = components?.find((c) => c.uid === componentUid);
  // the list on its way, a list that did not come, and a component that is not in it are three things
  if (!components) {
    if (!isError || isFetching) return <div className="component-wait"><Spinner small /> Loading fields…</div>;
    return (
      <div className="form-error component-wait">
        The fields of this section could not be loaded. Its content is safe.
        <button type="button" className="btn btn-sm" onClick={() => void refetch()}>Try again</button>
      </div>
    );
  }
  if (!comp) return <div className="form-error">The component '{componentUid}' no longer exists</div>;
  if (comp.definition.fields.length === 0) {
    return <p className="widget-hint">This component has no fields yet — add them in the Builder.</p>;
  }
  return (
    <div className="component-fields">
      {comp.definition.fields.map((f) => (
        <FieldRow
          key={f.name}
          field={f}
          value={value[f.name]}
          onChange={(v) => onChange({ ...value, [f.name]: v })}
        />
      ))}
    </div>
  );
}

/** Per-index open state; a newly added block opens, the rest keep their state */
function useOpenBlocks() {
  const [closed, setClosed] = useState<Set<number>>(new Set());
  const isOpen = (i: number) => !closed.has(i);
  const toggle = (i: number) =>
    setClosed((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  /** Keep closed flags attached to the right block when the list is reordered / shrunk */
  const remap = (map: (i: number) => number | null) =>
    setClosed((s) => { const n = new Set<number>(); for (const i of s) { const j = map(i); if (j !== null) n.add(j); } return n; });
  return { isOpen, toggle, remap };
}

const swap = <T,>(arr: T[], i: number, j: number) => { const n = [...arr]; [n[i], n[j]] = [n[j]!, n[i]!]; return n; };

/** Per-index "markup preview open" flags — same bookkeeping as the open/closed set */
function usePreviewBlocks() {
  const [on, setOn] = useState<Set<number>>(new Set());
  const isOn = (i: number) => on.has(i);
  const toggle = (i: number) =>
    setOn((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  const remap = (map: (i: number) => number | null) =>
    setOn((s) => { const n = new Set<number>(); for (const i of s) { const j = map(i); if (j !== null) n.add(j); } return n; });
  return { isOn, toggle, remap };
}

export function ComponentWidget({ field, value, onChange }: WidgetProps) {
  const uid = field.component as string;
  const repeatable = field.repeatable === true;
  const { data: components } = useComponents();
  const { isOpen, toggle, remap } = useOpenBlocks();
  const pv = usePreviewBlocks();
  const hasMarkup = components?.find((c) => c.uid === uid)?.markupEnabled === true;
  // the field's own path (set by its row); each item is `<path>[i]`
  const base = useContext(FieldPathContext);
  const missing = useContext(MissingFieldsContext);
  const problems = useContext(FieldProblemsContext);

  if (!repeatable) {
    return <ComponentFields componentUid={uid} value={(value as Obj) ?? {}} onChange={onChange} />;
  }
  const items = (value as Obj[]) ?? [];
  const name = components?.find((c) => c.uid === uid)?.name ?? uid;
  const max = typeof field.max === "number" ? field.max : undefined;
  const set = (next: Obj[]) => onChange(next.length ? next : null);
  return (
    <div className="dz-list">
      {items.map((item, i) => (
        <BlockCard
          key={i}
          title={`${name} #${i + 1}`}
          problemCount={problemsInside(problems, itemPath(base, i))}
          summary={blockSummary(item)}
          open={isOpen(i)}
          onToggle={() => toggle(i)}
          canMoveUp={i > 0}
          canMoveDown={i < items.length - 1}
          onMoveUp={() => { set(swap(items, i, i - 1)); const m = (k: number) => (k === i ? i - 1 : k === i - 1 ? i : k); remap(m); pv.remap(m); }}
          onMoveDown={() => { set(swap(items, i, i + 1)); const m = (k: number) => (k === i ? i + 1 : k === i + 1 ? i : k); remap(m); pv.remap(m); }}
          onDuplicate={max !== undefined && items.length >= max ? undefined : () => set([...items.slice(0, i + 1), withoutIds(item), ...items.slice(i + 1)])}
          onRemove={async () => { if (!(await mayRemove(item, components?.find((c) => c.uid === uid)?.definition.fields, `${name} #${i + 1}`))) return; set(items.filter((_, j) => j !== i)); const m = (k: number) => (k === i ? null : k > i ? k - 1 : k); remap(m); pv.remap(m); }}
          previewOn={hasMarkup ? pv.isOn(i) : undefined}
          onTogglePreview={hasMarkup ? () => pv.toggle(i) : undefined}
          missingCount={missingInside(missing, itemPath(base, i))}
        >
          <FieldPathContext.Provider value={itemPath(base, i)}>
            <ComponentFields componentUid={uid} value={item} onChange={(v) => set(items.map((x, j) => (j === i ? v : x)))} />
          </FieldPathContext.Provider>
          {hasMarkup && pv.isOn(i) && <BlockPreview componentUid={uid} title={name} values={item} onClose={() => pv.toggle(i)} />}
        </BlockCard>
      ))}
      <button
        type="button"
        className="dz-add"
        disabled={max !== undefined && items.length >= max}
        onClick={() => set([...items, initialOf(components?.find((c) => c.uid === uid)?.definition?.fields)])}
      >
        <IconCirclePlus size="1.6rem" /> Add {name}
      </button>
    </div>
  );
}

export function DynamicZoneWidget({ field, value, onChange }: WidgetProps) {
  const allowed = (field.components as string[]) ?? [];
  const { data: components } = useComponents();
  const items = (value as Obj[]) ?? [];
  const [picking, setPicking] = useState(false);
  const { isOpen, toggle, remap } = useOpenBlocks();
  const pv = usePreviewBlocks();
  const hasMarkup = (uid: string) => components?.find((c) => c.uid === uid)?.markupEnabled === true;
  const label = (field.label as string | undefined) ?? field.name;
  const max = typeof field.max === "number" ? field.max : undefined;
  const full = max !== undefined && items.length >= max;
  const nameOf = (uid: string) => components?.find((c) => c.uid === uid)?.name ?? uid;
  const set = (next: Obj[]) => onChange(next.length ? next : null);
  const base = useContext(FieldPathContext);
  const missing = useContext(MissingFieldsContext);
  const problems = useContext(FieldProblemsContext);

  return (
    <div className="dz-list">
      {items.map((item, i) => {
        const uid = String(item.__component);
        return (
          <BlockCard
            key={i}
            title={nameOf(uid)}
            problemCount={problemsInside(problems, itemPath(base, i))}
            summary={blockSummary(item)}
            open={isOpen(i)}
            onToggle={() => toggle(i)}
            canMoveUp={i > 0}
            canMoveDown={i < items.length - 1}
            onMoveUp={() => { set(swap(items, i, i - 1)); const m = (k: number) => (k === i ? i - 1 : k === i - 1 ? i : k); remap(m); pv.remap(m); }}
            onMoveDown={() => { set(swap(items, i, i + 1)); const m = (k: number) => (k === i ? i + 1 : k === i + 1 ? i : k); remap(m); pv.remap(m); }}
            onDuplicate={full ? undefined : () => set([...items.slice(0, i + 1), withoutIds(item), ...items.slice(i + 1)])}
            onRemove={async () => { if (!(await mayRemove(item, components?.find((c) => c.uid === uid)?.definition.fields, nameOf(uid)))) return; set(items.filter((_, j) => j !== i)); const m = (k: number) => (k === i ? null : k > i ? k - 1 : k); remap(m); pv.remap(m); }}
            previewOn={hasMarkup(uid) ? pv.isOn(i) : undefined}
            onTogglePreview={hasMarkup(uid) ? () => pv.toggle(i) : undefined}
            missingCount={missingInside(missing, itemPath(base, i))}
          >
            <FieldPathContext.Provider value={itemPath(base, i)}>
              <ComponentFields
                componentUid={uid}
                value={item}
                onChange={(v) => set(items.map((x, j) => (j === i ? { ...v, __component: uid } : x)))}
              />
            </FieldPathContext.Provider>
            {hasMarkup(uid) && pv.isOn(i) && <BlockPreview componentUid={uid} title={nameOf(uid)} values={item} onClose={() => pv.toggle(i)} />}
          </BlockCard>
        );
      })}

      {allowed.length === 0 ? (
        <p className="widget-hint">
          Inactive zone — no components allowed yet. Add them in the Builder (Validation tab).
        </p>
      ) : picking ? (
        <div className="dz-picker-wrap">
          <ComponentPicker
            allowed={allowed}
            components={components}
            onPick={(uid) => { set([...items, { ...initialOf(components?.find((c) => c.uid === uid)?.definition?.fields), __component: uid }]); setPicking(false); }}
          />
          <button type="button" className="link-btn dz-picker-cancel" onClick={() => setPicking(false)}>Cancel</button>
        </div>
      ) : (
        <button type="button" className="dz-add" disabled={full} onClick={() => setPicking(true)} title={full ? `Maximum ${max} blocks` : undefined}>
          <IconCirclePlus size="1.6rem" /> Add a component to {label}
          {items.length > 0 && <span className="dz-add-count">{items.length}{max !== undefined ? ` / ${max}` : ""}</span>}
        </button>
      )}
    </div>
  );
}
