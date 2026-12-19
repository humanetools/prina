/** relation widget — linked entries as buttons that open them (+ predicate label, P4), and a list to add from */
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { IconArrowUpRight, IconX } from "@tabler/icons-react";
import { useContentTypes, useEntries } from "../../../hooks/queries";
import type { WidgetProps } from "./BasicWidgets";
import { entryLabel } from "../format";

export function RelationWidget({ field, value, onChange, self }: WidgetProps) {
  const target = field.target as string;
  const predicate = field.predicate as string | undefined;
  const toMany = field.relationKind === "oneToMany" || field.relationKind === "manyToMany";
  const { data: types } = useContentTypes();
  const { data: candidates } = useEntries(target, { page: "1", pageSize: "100" });
  const targetType = types?.find((t) => t.uid === target);

  const ids = useMemo<string[]>(
    () => (toMany ? ((value as string[]) ?? []) : value ? [value as string] : []),
    [value, toMany],
  );
  const labelOf = (id: string) => {
    const e = candidates?.items.find((c) => c.id === id);
    return e && targetType ? entryLabel(targetType.definition, e.values, id) : id.slice(0, 8);
  };

  const add = (id: string) => {
    if (!id) return;
    onChange(toMany ? [...new Set([...ids, id])] : id);
  };
  const remove = (id: string) => {
    if (toMany) {
      const next = ids.filter((x) => x !== id);
      onChange(next.length ? next : null);
    } else onChange(null);
  };

  return (
    <div className="relation-widget">
      {/* One row per linked entry: a button that opens the entry, and its remove control */}
      <div className="relation-links">
        {ids.map((id) => (
          <div key={id} className="relation-link">
            <Link to={`/content/${target}/${id}`} className="btn btn-sm relation-link-open" title="Open this entry">
              {predicate && <em className="chip-predicate">{predicate}</em>}
              <span className="relation-link-label">{labelOf(id)}</span>
              <IconArrowUpRight size="1.3rem" />
            </Link>
            <button type="button" className="btn btn-ghost btn-icon" onClick={() => remove(id)} aria-label={`Remove ${labelOf(id)}`}>
              <IconX size="1.3rem" />
            </button>
          </div>
        ))}
        {ids.length === 0 && <span className="muted">No links</span>}
      </div>
      <select value="" onChange={(e) => add(e.target.value)}>
        <option value="">
          {targetType ? `${targetType.name}…` : `${target}…`}
        </option>
        {(candidates?.items ?? [])
          .filter((c) => !ids.includes(c.id))
          // self-relation: exclude itself (including locales of the same document) from candidates
          .filter((c) => !self || (c.id !== self.id && c.documentId !== self.documentId))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {targetType ? entryLabel(targetType.definition, c.values, c.id) : c.id.slice(0, 8)}
            </option>
          ))}
      </select>
    </div>
  );
}
