/** relation widget — linked entries as buttons that open them (+ predicate label, P4), and a search to add from */
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { IconArrowUpRight, IconX } from "@tabler/icons-react";
import { FieldType, type ContentType, type Entry } from "../../../api/types";
import { useContentTypes, useEntries } from "../../../hooks/queries";
import type { WidgetProps } from "./BasicWidgets";
import { effectiveDisplayField, entryLabel } from "../format";
import { Floating } from "../../../components/common/Floating";
import { EntryLocaleContext } from "../EntryLocaleContext";

const PAGE = 50;
/** the most the list API returns at once */
const MOST = 200;

export function RelationWidget({ field, value, onChange, self }: WidgetProps) {
  const target = field.target as string;
  const predicate = field.predicate as string | undefined;
  const toMany = field.relationKind === "oneToMany" || field.relationKind === "manyToMany";
  const locale = useContext(EntryLocaleContext);
  const { data: types } = useContentTypes();
  const targetType = types?.find((t) => t.uid === target);

  const ids = useMemo<string[]>(
    () => (toMany ? ((value as string[]) ?? []) : value ? [value as string] : []),
    [value, toMany],
  );
  // what is linked is asked for by id: it has its title wherever it stands in the list, and whatever its language
  const { data: linked, isError } = useEntries(ids.length ? target : undefined, { ids: ids.slice(0, MOST).join(","), pageSize: String(MOST) });
  const linkedById = useMemo(() => new Map((linked?.items ?? []).map((e) => [e.id, e])), [linked]);
  // an entry just picked is known from the list it was picked from
  const [picked, setPicked] = useState<ReadonlyMap<string, Entry>>(new Map());
  const entryOf = (id: string) => linkedById.get(id) ?? picked.get(id);
  const labelOf = (id: string) => {
    const e = entryOf(id);
    if (e && targetType) return entryLabel(targetType.definition, e.values, id);
    return linked && targetType && !isError ? `Entry not found (${id.slice(0, 8)})` : id.slice(0, 8);
  };

  const add = (e: Entry) => {
    setPicked((m) => new Map(m).set(e.id, e));
    onChange(toMany ? [...new Set([...ids, e.id])] : e.id);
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
        {ids.map((id) => {
          const other = entryOf(id)?.locale;
          return (
            <div key={id} className="relation-link">
              <Link to={`/content/${target}/${id}`} className="btn btn-sm relation-link-open" title="Open this entry">
                {predicate && <em className="chip-predicate">{predicate}</em>}
                <span className="relation-link-label">{labelOf(id)}</span>
                {other && locale && other !== locale && <span className="chip chip-sm" title="Linked in another language">{other}</span>}
                <IconArrowUpRight size="1.3rem" />
              </Link>
              <button type="button" className="btn btn-ghost btn-icon" onClick={() => remove(id)} aria-label={`Remove ${labelOf(id)}`}>
                <IconX size="1.3rem" />
              </button>
            </div>
          );
        })}
        {ids.length === 0 && <span className="muted">No links</span>}
      </div>
      <EntrySearch
        target={target} type={targetType} locale={locale} onPick={add}
        // self-relation: exclude itself (including locales of the same document) from candidates
        hide={(e) => ids.includes(e.id) || (!!self && (e.id === self.id || e.documentId === self.documentId))}
      />
    </div>
  );
}

function EntrySearch({ target, type, locale, hide, onPick }: { target: string; type: ContentType | undefined; locale: string | null; hide(e: Entry): boolean; onPick(e: Entry): void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const [size, setSize] = useState(PAGE);
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { const t = setTimeout(() => { setTerm(text.trim()); setSize(PAGE); setAt(0); }, text ? 250 : 0); return () => clearTimeout(t); }, [text]);

  const uid = open && type ? target : undefined;
  const base = { page: "1", sort: "display:asc" };
  const mine: Record<string, string> = locale ? { locale } : { documents: "1" };
  // a type kept in one language only (nothing in this one) offers what there is, one row per document
  const { data: own } = useEntries(uid, { ...base, pageSize: String(PAGE), ...mine });
  const elsewhere = !!locale && own?.pagination.total === 0;
  const title = type && effectiveDisplayField(type.definition);
  const byTitle = type?.definition.fields.some((f) => f.name === title && (f.type === FieldType.Text || f.type === FieldType.Uid));
  const { data, isFetching, isError } = useEntries(own ? uid : undefined, {
    ...base, pageSize: String(size), ...(elsewhere ? { documents: "1" } : mine),
    ...(term ? (byTitle ? { [`filters[${title}][$contains]`]: term } : { search: term }) : {}),
  });
  const items = (data?.items ?? []).filter((e) => !hide(e));
  const total = data?.pagination.total ?? 0;
  const loaded = data?.items.length ?? 0;
  const waiting = !data || isFetching || text.trim() !== term;

  const pick = (e: Entry | undefined) => { if (!e) return; onPick(e); setText(""); setTerm(""); setAt(0); setOpen(false); };
  const move = (by: number) => {
    const next = Math.max(0, Math.min(items.length - 1, at + by));
    setAt(next);
    list.current?.querySelectorAll("[role=option]")[next]?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div className="relation-search">
      <input
        ref={input} type="text" role="combobox" aria-expanded={open} aria-label={`Search ${type?.name ?? target}`} autoComplete="off"
        placeholder={`Search ${type?.name ?? target} by title…`} value={text}
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onBlur={() => setOpen(false)}
        onChange={(e) => { setText(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); if (open) move(1); else setOpen(true); }
          else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
          // Enter before the answer to what was typed is here would pick from the answer to something else
          else if (e.key === "Enter") { e.preventDefault(); if (open && !waiting) pick(items[at]); }
          else if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); }
        }}
      />
      {open && (
        // a press in the list must not take the focus from the input — that closes the list before the click lands
        <Floating anchor={input} panel={list} maxHeight={352} className="relation-options" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {elsewhere && items.length > 0 && <p className="widget-hint">Nothing in this language yet — entries of other languages:</p>}
          {type && items.map((e, i) => (
            <button key={e.id} type="button" role="option" aria-selected={i === at} className={i === at ? "relation-option at" : "relation-option"} onClick={() => pick(e)} onMouseMove={() => setAt(i)}>
              <span className="relation-link-label">{entryLabel(type.definition, e.values, e.id)}</span>
              {elsewhere && <span className="chip chip-sm">{e.locale}</span>}
              {e.status !== "published" && <span className="muted">{e.status}</span>}
            </button>
          ))}
          {isError ? <p className="widget-hint">The list could not be loaded</p>
            : waiting && items.length === 0 ? <p className="widget-hint">Loading…</p>
            : items.length === 0 ? <p className="widget-hint">{loaded > 0 && loaded === total ? "Already linked" : term ? `Nothing titled “${term}”` : "Nothing more to link"}</p> : null}
          {loaded < total && (
            size < MOST
              ? <button type="button" className="relation-option more" onClick={() => setSize(MOST)}>Show more ({loaded} of {total})</button>
              : <p className="widget-hint">{loaded} of {total} — type part of the title to find the rest</p>
          )}
        </Floating>
      )}
    </div>
  );
}
