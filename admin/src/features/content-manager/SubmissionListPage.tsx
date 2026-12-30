/**
 * What a form type has received (76-IMPL F3) — a list to read and work through, not a list of content.
 *
 * Above the table sits a filter area built from the type's own fields: the choices (enum, yes/no) as
 * chips, dates as a range, text through one search box, and when it was received. The filters live in
 * the address, so a reload or a shared link shows the same list.
 */
import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { IconDownload, IconPlus, IconSettings, IconTrash, IconX } from "@tabler/icons-react";
import { api } from "../../api/client";
import { FieldType, type ContentType, type Entry, type FieldDef, type Paginated } from "../../api/types";
import { useEntries, useInvalidatingMutation } from "../../hooks/queries";
import { SectionLayout } from "../../layout/SectionLayout";
import { DataTable, type SortState } from "../../components/common/DataTable";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { displayValue, formatDate } from "./format";
import { TypeNav } from "./TypeNav";

const PAGE_SIZE = 50;
/** An export reads every page of the filtered list, up to this many rows */
const EXPORT_MAX = 5000;

const labelOf = (f: FieldDef): string => String(f.label ?? f.name);
const isChoice = (f: FieldDef) => f.type === FieldType.Enum || f.type === FieldType.Boolean;

/** A day picked in the browser → the instants that day starts and ends at, where the person is */
const dayStart = (d: string) => new Date(`${d}T00:00:00`).toISOString();
const dayEnd = (d: string) => new Date(`${d}T23:59:59.999`).toISOString();

/** A spreadsheet runs a cell that starts with = + - @ as a formula — a visitor chose this text, so it is kept text */
export function csvCell(v: unknown): string {
  // a number the form took as a number is not text a visitor shaped
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  let s = v === null || v === undefined ? "" : Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function SubmissionListPage({ contentType }: { contentType: ContentType }) {
  const navigate = useNavigate();
  const typeUid = contentType.uid;
  const fields = contentType.definition.fields;
  const visitor = fields.filter((f) => f.internal !== true);
  const internal = fields.filter((f) => f.internal === true);
  // what people handling submissions filter by first: their own fields, then the visitor's
  const choiceFields = [...internal, ...visitor].filter(isChoice);
  const dateFields = [...internal, ...visitor].filter((f) => f.type === FieldType.Date);

  const [sp, setSp] = useSearchParams();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);

  /** One filter in the address: `f.<field>` = chosen values, comma-separated; `from.<field>` / `to.<field>` = a date range */
  const chosen = (name: string): string[] => (sp.get(`f.${name}`) ?? "").split(",").filter(Boolean);
  const patch = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === "") next.delete(k);
      else next.set(k, v);
    }
    if (!("page" in changes)) next.delete("page");
    setSp(next, { replace: true });
    setSelected(new Set());
  };
  const toggleChoice = (name: string, value: string) => {
    const now = chosen(name);
    patch({ [`f.${name}`]: (now.includes(value) ? now.filter((v) => v !== value) : [...now, value]).join(",") });
  };

  const page = Math.max(1, Number(sp.get("page") ?? 1) || 1);
  const sortParam = sp.get("sort") ?? "createdAt:desc";
  const [sortKey, sortDir] = sortParam.split(":") as [string, "asc" | "desc"];
  const sort: SortState = { key: sortKey, dir: sortDir === "asc" ? "asc" : "desc" };
  const search = sp.get("q") ?? "";
  const receivedFrom = sp.get("from") ?? "";
  const receivedTo = sp.get("to") ?? "";

  /** The filters as the list API reads them (the public list's `filters[field][$op]` grammar, plus the received range) */
  const filterParams = useMemo(() => {
    const p: Record<string, string> = {};
    if (search.trim()) p.search = search.trim();
    if (receivedFrom) p.createdFrom = dayStart(receivedFrom);
    if (receivedTo) p.createdTo = dayEnd(receivedTo);
    for (const f of choiceFields) {
      const values = chosen(f.name);
      if (values.length === 0) continue;
      if (f.type === FieldType.Boolean) {
        if (values.length === 1) p[`filters[${f.name}]`] = values[0]!;
      } else p[`filters[${f.name}][$in]`] = values.join(",");
    }
    for (const f of dateFields) {
      const from = sp.get(`from.${f.name}`);
      const to = sp.get(`to.${f.name}`);
      if (from) p[`filters[${f.name}][$gte]`] = f.withTime ? dayStart(from) : from;
      if (to) p[`filters[${f.name}][$lte]`] = f.withTime ? dayEnd(to) : to;
    }
    return p;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sp, contentType]);
  const filtered = Object.keys(filterParams).length > 0;

  const params = useMemo(
    () => ({ ...filterParams, page: String(page), pageSize: String(PAGE_SIZE), sort: `${sort.key}:${sort.dir}` }),
    [filterParams, page, sort.key, sort.dir],
  );
  const { data, isLoading } = useEntries(typeUid, params);
  const rows = data?.items ?? [];
  const total = data?.pagination.total ?? 0;

  const bulkDelete = useInvalidatingMutation(
    async (ids: string[]) => {
      for (const id of ids) await api(`/api/content/${typeUid}/${id}`, { method: "DELETE" });
    },
    [["entries", typeUid], ["content-types"]],
  );

  const exportCsv = async () => {
    setExporting(true);
    try {
      const all: Entry[] = [];
      for (let p = 1; all.length < EXPORT_MAX; p++) {
        const qs = new URLSearchParams({ ...filterParams, page: String(p), pageSize: "200", sort: `${sort.key}:${sort.dir}` }).toString();
        const res = await api<Paginated<Entry>>(`/api/content/${typeUid}?${qs}`);
        all.push(...res.items);
        if (res.items.length === 0 || p >= (res.pagination.pageCount ?? 1)) break;
      }
      const cols = [...visitor, ...internal];
      const lines = [
        ["received", ...cols.map((f) => f.name)].map(csvCell).join(","),
        ...all.slice(0, EXPORT_MAX).map((e) => [e.createdAt, ...cols.map((f) => e.values[f.name])].map(csvCell).join(",")),
      ];
      // BOM: Excel reads the file as UTF-8 only when it starts with one
      const url = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${typeUid}-submissions.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const enabled = (contentType.options as { form?: { enabled?: boolean } } | undefined)?.form?.enabled === true;
  /** A record type the system writes (81-IMPL: a site's members, their sign-ins) — nothing is "sent" to it and it is never open */
  const systemWritten = (contentType.options as { form?: { closed?: boolean } } | undefined)?.form?.closed === true;
  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // the first visitor fields carry what a row is about; internal choices show how far it has been handled
  const leadFields = visitor.slice(0, 3);
  const statusFields = internal.filter(isChoice).slice(0, 2);

  return (
    <SectionLayout resizeKey="cm" panelTitle="Content Manager" panel={<TypeNav />}>
      <div className="page-head">
        <div>
          <div className="row-gap">
            <h1>{contentType.name}</h1>
            <span className="chip chip-sm">Record</span>
            {systemWritten ? null : enabled ? <span className="pill pill-published">Open</span> : <span className="pill pill-draft">Closed</span>}
          </div>
          <span className="muted">
            {data ? `${total.toLocaleString()} ${filtered ? "matching " : ""}${systemWritten ? "record" : "submission"}${total === 1 ? "" : "s"}` : " "}
          </span>
        </div>
        <div className="row-gap">
          {/* a type the system writes takes no submissions: nothing to open or close, nothing to add by hand */}
          {!systemWritten && <Link to={`/ctb/${typeUid}?tab=form`} className="btn"><IconSettings size="1.5rem" /> Form settings</Link>}
          <button className="btn" disabled={exporting || total === 0} onClick={() => void exportCsv()}>
            <IconDownload size="1.5rem" /> {exporting ? "Exporting…" : "Export CSV"}
          </button>
          {!systemWritten && (
            <Link to={`/content/${typeUid}/new`} className="btn" title="Record something that did not come through the form (a phone call, an email)">
              <IconPlus size="1.5rem" /> Add by hand
            </Link>
          )}
        </div>
      </div>

      <section className="subf" aria-label="Filters">
        <div className="subf-row">
          <div className="search-box">
            <svg width="1.4rem" height="1.4rem" viewBox="0 0 14 14" fill="none" stroke="var(--text-3)" strokeWidth="1.6">
              <circle cx="6.2" cy="6.2" r="4" />
              <path d="M9.2 9.2 12 12" />
            </svg>
            <input
              key={search}
              placeholder={systemWritten ? "Search — press Enter" : "Search what was sent — press Enter"}
              defaultValue={search}
              onKeyDown={(e) => { if (e.key === "Enter") patch({ q: e.currentTarget.value.trim() }); }}
            />
          </div>
          <label className="subf-range">
            <span>{systemWritten ? "Added" : "Received"}</span>
            <input type="date" value={receivedFrom} max={receivedTo || undefined} aria-label="Received from" onChange={(e) => patch({ from: e.target.value })} />
            <i>–</i>
            <input type="date" value={receivedTo} min={receivedFrom || undefined} aria-label="Received to" onChange={(e) => patch({ to: e.target.value })} />
          </label>
          {filtered && (
            <button className="btn btn-ghost subf-clear" onClick={() => { setSp({}, { replace: true }); setSelected(new Set()); }}>
              <IconX size="1.4rem" /> Clear filters
            </button>
          )}
        </div>
        {dateFields.map((f) => (
          <div className="subf-row" key={f.name} role="group" aria-label={labelOf(f)}>
            <span className="subf-label">{labelOf(f)}</span>
            <span className="subf-range">
              <input type="date" value={sp.get(`from.${f.name}`) ?? ""} aria-label={`${labelOf(f)} from`} onChange={(e) => patch({ [`from.${f.name}`]: e.target.value })} />
              <i>–</i>
              <input type="date" value={sp.get(`to.${f.name}`) ?? ""} aria-label={`${labelOf(f)} to`} onChange={(e) => patch({ [`to.${f.name}`]: e.target.value })} />
            </span>
          </div>
        ))}
        {choiceFields.map((f) => {
          const options = f.type === FieldType.Boolean ? ["true", "false"] : ((f.options as string[]) ?? []);
          const on = chosen(f.name);
          return (
            <div className="subf-row" key={f.name} role="group" aria-label={labelOf(f)}>
              <span className="subf-label">{labelOf(f)}</span>
              <div className="chip-row">
                {options.map((o) => (
                  <button
                    key={o} type="button" aria-pressed={on.includes(o)}
                    className={on.includes(o) ? "chip chip-toggle on" : "chip chip-toggle"}
                    onClick={() => f.type === FieldType.Boolean
                      ? patch({ [`f.${f.name}`]: on.includes(o) ? null : o })
                      : toggleChoice(f.name, o)}
                  >
                    {f.type === FieldType.Boolean ? (o === "true" ? "Yes" : "No") : o}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </section>

      {selected.size > 0 && (
        <div className="filter-bar">
          <div className="bulk-bar">
            <span className="bulk-count">{selected.size}</span>
            <span className="bulk-label">selected</span>
            <span className="bulk-sep" />
            <button
              className="btn btn-danger"
              onClick={async () => {
                if (await confirmDialog(`Delete ${selected.size} ${systemWritten ? "record" : "submission"}${selected.size === 1 ? "" : "s"}? This cannot be undone.`, { confirmLabel: "Delete", danger: true })) {
                  bulkDelete.mutate([...selected], { onSuccess: () => setSelected(new Set()) });
                }
              }}
            >
              <IconTrash size="1.3rem" /> Delete
            </button>
            <button className="btn btn-icon" onClick={() => setSelected(new Set())} aria-label="Clear selection" title="Clear selection">
              <IconX size="1.5rem" />
            </button>
          </div>
        </div>
      )}

      <DataTable
        columns={[
          {
            key: "check", title: "", width: "3.6rem", tdClass: "col-check", stopRowClick: true,
            render: (e: Entry) => <input type="checkbox" aria-label="Select" checked={selected.has(e.id)} onChange={() => toggle(e.id)} />,
          },
          {
            key: "createdAt", title: systemWritten ? "Added" : "Received", width: "17rem", sortable: true, tdClass: "col-meta",
            render: (e: Entry) => formatDate(e.createdAt),
          },
          ...leadFields.map((f, i) => ({
            key: `v.${f.name}`, title: labelOf(f), tdClass: i === 0 ? "col-title" : undefined,
            render: (e: Entry) => {
              const v = e.values[f.name];
              if (v === null || v === undefined || v === "") return <span className="muted">—</span>;
              // a date with a time is stored as an ISO instant — shown the way the Added column shows one
              const shown = f.type === FieldType.Date && (f as { withTime?: boolean }).withTime && typeof v === "string" ? formatDate(v) : displayValue(v);
              return <span className="sub-cell">{shown}</span>;
            },
          })),
          ...statusFields.map((f) => ({
            key: `i.${f.name}`, title: labelOf(f), width: "14rem",
            render: (e: Entry) => {
              const v = e.values[f.name];
              return v === null || v === undefined ? <span className="muted">—</span> : <span className="chip chip-sm">{displayValue(v)}</span>;
            },
          })),
        ]}
        rows={rows}
        rowKey={(e: Entry) => e.id}
        onRowClick={(e: Entry) => navigate(`/content/${typeUid}/${e.id}`)}
        rowClass={(e: Entry) => (selected.has(e.id) ? "selected" : undefined)}
        sort={sort}
        onSortChange={(next) => patch({ sort: `${next.key}:${next.dir}` })}
        loading={isLoading}
        emptyText={
          filtered
            ? (systemWritten ? "No records match these filters" : "No submissions match these filters")
            : systemWritten
              ? "Nothing here yet"
            : enabled
              ? "Nothing has been sent yet"
              : "Nothing has been sent — the form is closed. Open it under Form settings."
        }
      />

      {data && (data.pagination.pageCount ?? 1) > 1 && (
        <div className="pagination">
          <button className="btn btn-sm" disabled={page <= 1} onClick={() => patch({ page: String(page - 1) })}>Prev</button>
          <span>{page} / {data.pagination.pageCount}</span>
          <button className="btn btn-sm" disabled={page >= (data.pagination.pageCount ?? 1)} onClick={() => patch({ page: String(page + 1) })}>Next</button>
        </div>
      )}
    </SectionLayout>
  );
}
