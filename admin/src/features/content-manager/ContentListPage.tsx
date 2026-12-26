/** CM List view (P3, T3.3) — schema-driven columns, completeness, filters, bulk actions */
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { adminEe } from "../../ee-loader";
import { IconCopy, IconFileImport, IconPlus, IconTemplate, IconTrash, IconX } from "@tabler/icons-react";
import { api } from "../../api/client";
import { ContentTypeKind, EntryStatus, FieldType, type Entry } from "../../api/types";
import {
  useContentTypes,
  useEntries,
  useInvalidatingMutation,
  useLocales,
  useWorkflow,
} from "../../hooks/queries";
import { SectionLayout } from "../../layout/SectionLayout";
import { StatusPill } from "../../components/common/StatusPill";
import { DataTable, type SortState } from "../../components/common/DataTable";
import { ScoreCell } from "../../components/common/ScoreBadge";
import { ActorChip } from "../../components/common/ActorChip";
import { EmptyHero, EntryListArt } from "../../components/common/EmptyHero";
import { TypeNav } from "./TypeNav";
import { formatDate, displayValue, effectiveDisplayField, entryLabel } from "./format";
import { confirmDialog } from "../../components/common/ConfirmDialog";

/** Rows per page — remembered per browser */
const PAGE_SIZES = [30, 50, 100, 200] as const;
const SINGLE_TAKEN_TIP = "A single type can have only one entry. Edit the existing entry — add other languages from its locale switcher.";
const PAGE_SIZE_KEY = "prina.cm.pageSize";

/**
 * Status segment filter (design P3) — built from the workspace's workflow, not hardcoded.
 * The core workflow is draft↔published, so Review and Approved were filtering for states no
 * entry could ever hold; the 4-state chain only exists where EE seeds it. Falling back to
 * draft/published keeps the bar sensible before the workflow query resolves.
 */
const STATUS_LABELS: Record<string, string> = {
  [EntryStatus.Draft]: "Draft",
  [EntryStatus.Review]: "Review",
  [EntryStatus.Approved]: "Approved",
  [EntryStatus.Published]: "Published",
};
const FALLBACK_STATES: string[] = [EntryStatus.Draft, EntryStatus.Published];

function statusFilters(states: string[] | undefined): Array<{ value: string; label: string }> {
  const list = states?.length ? states : FALLBACK_STATES;
  return [
    { value: "", label: "All" },
    ...list.map((state) => ({ value: state, label: STATUS_LABELS[state] ?? state })),
    // published, with saved changes that are not on the site yet (78-IMPL)
    { value: "modified", label: "Modified" },
    // the default language was published with other values since a translation was last in step (87-IMPL)
    { value: "source_changed", label: "Source changed" },
  ];
}

export function ContentListPage() {
  const { typeUid } = useParams<{ typeUid: string }>();
  const navigate = useNavigate();
  const { data: types } = useContentTypes();
  const { data: workflow } = useWorkflow();
  const { data: locales } = useLocales();
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [locale, setLocale] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(() => {
    try { const v = Number(localStorage.getItem(PAGE_SIZE_KEY)); return (PAGE_SIZES as readonly number[]).includes(v) ? v : PAGE_SIZES[0]; } catch { return PAGE_SIZES[0]; }
  });
  const [sort, setSort] = useState<SortState>({ key: "updatedAt", dir: "desc" });
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // A second view of the same entries — as a graph (EE, knowledge workspaces). The view lives in the address
  // (`?view=graph`, `&focus=<entry>`) so an entry can link straight into it.
  const [searchParams, setSearchParams] = useSearchParams();
  const graphAvailable = adminEe?.EntryListGraph?.useAvailable() ?? false;
  const GraphView = adminEe?.EntryListGraph?.View;
  const graphOn = graphAvailable && !!GraphView && searchParams.get("view") === "graph";
  const setView = (view: "list" | "graph") => setSearchParams(view === "graph" ? { view: "graph" } : {}, { replace: true });

  const contentType = types?.find((t) => t.uid === typeUid);
  const contentTypeDisplayField = contentType
    ? effectiveDisplayField(contentType.definition) ?? undefined
    : undefined;
  // A type with a uid field gets it as the first column — the stable key editors and integrations quote
  const uidField = contentType?.definition.fields.find((f) => f.type === FieldType.Uid);
  const showUid = !!uidField && uidField.name !== contentTypeDisplayField;
  // Explicit search (Enter) — server-side over search_text, all pages. No live debounce:
  // simpler, and immune to IME-composition re-render issues by construction.
  const params = useMemo(() => {
    const p: Record<string, string> = { page: String(page), pageSize: String(pageSize) };
    if (status) p.status = status;
    // One row per document — translations are reached from the entry's locale switcher, not listed apart
    if (locale) p.locale = locale;
    else p.documents = "1";
    if (search.trim()) p.search = search.trim();
    p.sort = `${sort.key}:${sort.dir}`;
    return p;
  }, [page, pageSize, status, locale, search, sort]);
  const { data, isLoading } = useEntries(typeUid, params);
  // A single type holds one entry (other languages come from that entry's locale switcher) — once it exists,
  // New entry / Duplicate are dimmed instead of failing on save (2026-11-10). Counted without the list filters.
  const isSingle = contentType?.kind === ContentTypeKind.Single;
  const { data: anyEntry } = useEntries(isSingle ? typeUid : undefined, { page: "1", pageSize: "1" });
  const singleTaken = isSingle && (anyEntry?.pagination.total ?? 0) > 0;
  const rows = data?.items ?? [];

  /** Hero only when truly empty without filters (keep the table when filters yield 0 rows) */
  const pristineEmpty =
    !!data && data.pagination.total === 0 && !status && !locale && !search.trim();

  const duplicate = useInvalidatingMutation(
    (id: string) =>
      api<{ entry: Entry }>(`/api/content/${typeUid}/${id}/duplicate`, { method: "POST", body: {} }),
    [["entries", typeUid!]],
  );

  // A row stands for its whole document (every language) unless a Locale filter narrows the list to one
  // language — then only that version goes
  const bulkDelete = useInvalidatingMutation(
    async (ids: string[]) => {
      for (const id of ids) {
        const row = rows.find((r) => r.id === id);
        const versions = !locale && row && (row.locales?.length ?? 1) > 1
          ? await api<Entry[]>(`/api/content/${typeUid}/document/${row.documentId}`)
          : [{ id }];
        // the row's own version last — the others first, so a failure never leaves a document without its main row
        for (const v of [...versions.filter((v) => v.id !== id), { id }]) {
          await api(`/api/content/${typeUid}/${v.id}`, { method: "DELETE" });
        }
      }
    },
    [["entries", typeUid!], ["document", typeUid!]],
  );

  if (!contentType) {
    return (
      <SectionLayout resizeKey="cm" panelTitle="Content Manager" panel={<TypeNav />}>
        <div className="empty-state"><p>Select a type.</p></div>
      </SectionLayout>
    );
  }

  const displayField = contentTypeDisplayField;
  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <SectionLayout resizeKey="cm" panelTitle="Content Manager" panel={<TypeNav />}>
      <div className="page-head">
        <div>
          <h1>{contentType.name}</h1>
          <span className="muted">
            {data ? `${rows.length} of ${data.pagination.total} entries` : "…"}
          </span>
        </div>
        <div className="row-gap">
          {graphAvailable && (
            <div className="seg" role="tablist" aria-label="View">
              <button className={graphOn ? "" : "active"} onClick={() => setView("list")}>List</button>
              <button className={graphOn ? "active" : ""} onClick={() => setView("graph")}>Graph</button>
            </div>
          )}
          <Link to={`/content/${typeUid}/import`} className="btn">
            <IconFileImport size="1.5rem" /> Import
          </Link>
          <Link to={`/templates/${typeUid}`} className="btn" title="Presentation authoring — template editor">
            <IconTemplate size="1.5rem" /> Edit template
          </Link>
          {singleTaken ? (
            <span className="btn-tip" title={SINGLE_TAKEN_TIP}>
              <button className="btn btn-primary" disabled aria-disabled="true">
                <IconPlus size="1.5rem" /> New entry
              </button>
            </span>
          ) : (
            <Link to={`/content/${typeUid}/new`} className="btn btn-primary">
              <IconPlus size="1.5rem" /> New entry
            </Link>
          )}
        </div>
      </div>

      {graphOn && GraphView ? (
        <GraphView typeUid={typeUid!} focus={searchParams.get("focus")} />
      ) : pristineEmpty ? (
        <EmptyHero
          art={<EntryListArt />}
          title={`No ${contentType.name} entries yet`}
          copy="Create the first entry by hand, or bring existing data in from a CSV or Excel file — validation and versioning apply either way."
          actions={
            <>
              <Link to={`/content/${typeUid}/new`} className="btn btn-primary">
                <IconPlus size="1.5rem" /> New entry
              </Link>
              <Link to={`/content/${typeUid}/import`} className="btn">
                <IconFileImport size="1.5rem" /> Import
              </Link>
            </>
          }
        />
      ) : (
      <>
      <div className="filter-bar">
        <div className="search-box">
          <svg width="1.4rem" height="1.4rem" viewBox="0 0 14 14" fill="none" stroke="var(--text-3)" strokeWidth="1.6">
            <circle cx="6.2" cy="6.2" r="4" />
            <path d="M9.2 9.2 12 12" />
          </svg>
          <input
            placeholder="Search entries — press Enter"
            // Uncontrolled: the DOM owns the text until the user submits with Enter
            defaultValue={search}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setSearch(e.currentTarget.value);
                setPage(1);
              }
            }}
          />
        </div>
        <div className="seg-filter">
          {statusFilters(workflow?.states).map((f) => (
            <button
              key={f.value}
              className={status === f.value ? "active" : ""}
              onClick={() => { setStatus(f.value); setPage(1); }}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="select-box">
          Rows:
          <select
            value={pageSize}
            onChange={(e) => {
              const n = Number(e.target.value);
              setPageSize(n); setPage(1);
              try { localStorage.setItem(PAGE_SIZE_KEY, String(n)); } catch { /* per-viewer convenience only */ }
            }}
          >
            {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        <div className="select-box">
          Locale:
          <select value={locale} onChange={(e) => { setLocale(e.target.value); setPage(1); }}>
            <option value="">All documents</option>
            {(locales ?? []).map((l) => (
              <option key={l.code} value={l.code}>{l.code}</option>
            ))}
          </select>
        </div>
        {selected.size > 0 && (
          <div className="bulk-bar">
            <span className="bulk-count">{selected.size}</span>
            <span className="bulk-label">selected</span>
            <span className="bulk-sep" />
            <button
              className="btn btn-danger"
              onClick={async () => {
                const extra = locale ? 0 : rows.filter((r) => selected.has(r.id)).reduce((n, r) => n + Math.max(0, (r.locales?.length ?? 1) - 1), 0);
                const message = extra > 0
                  ? `Delete ${selected.size} ${selected.size === 1 ? "entry" : "entries"}? Their ${extra} other language version${extra === 1 ? "" : "s"} will be deleted too.`
                  : `Delete ${selected.size} ${selected.size === 1 ? "entry" : "entries"}?`;
                if (await confirmDialog(message, { confirmLabel: "Delete", danger: true })) {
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
        )}
      </div>

      <DataTable
        columns={[
          {
            key: "check",
            title: "",
            width: "3.6rem",
            tdClass: "col-check",
            stopRowClick: true,
            render: (entry: Entry) => (
              <input
                type="checkbox"
                checked={selected.has(entry.id)}
                onChange={() => toggle(entry.id)}
              />
            ),
          },
          ...(showUid
            ? [{
                key: "uid",
                title: "UID",
                width: "18rem",
                tdClass: "col-meta",
                render: (entry: Entry) => {
                  const v = entry.values[uidField!.name];
                  return v ? <code>{String(v)}</code> : "—";
                },
              }]
            : []),
          {
            key: "display",
            title: displayField ? "Name" : "ID",
            sortable: true,
            tdClass: "col-title",
            render: (entry: Entry) => entryLabel(contentType.definition, entry.values, entry.id),
          },
          {
            key: "status",
            title: "Status",
            width: "13rem",
            sortable: true,
            render: (entry: Entry) => (
              <>
                <StatusPill status={entry.status} />
                {entry.status === "published" && entry.draftStatus && (
                  <span className="modified-tag" title="Saved changes are not on the site yet — open the entry to re-publish">
                    Modified{entry.draftStatus !== "draft" ? ` · ${entry.draftStatus}` : ""}
                  </span>
                )}
                {/* 56-IMPL — stored values no longer fit the schema */}
                {entry.needsFix && <span className="needs-fix-tag" title="A schema change left values to fix — open the entry">Needs fixing</span>}
                {entry.sourceChanged && (
                  <span className="modified-tag source-tag" title={`Fields changed in the default language — ${entry.sourceChanged.map((v) => `${v.locale}: ${v.fields}`).join(", ")}`}>
                    Source changed · {entry.sourceChanged.map((v) => v.locale).join(", ")}
                  </span>
                )}
              </>
            ),
          },
          {
            key: "completeness",
            title: "Completeness",
            width: "19rem",
            sortable: true,
            render: (entry: Entry) =>
              entry.completeness ? <ScoreCell score={entry.completeness.score} /> : "—",
          },
          {
            key: "locale",
            title: "Locale",
            width: "11rem",
            sortable: true,
            render: (entry: Entry) => {
              const others = (entry.locales ?? []).filter((l) => l !== entry.locale);
              return (
                <span title={others.length ? `Also in ${others.join(", ")}` : undefined}>
                  <code>{entry.locale}</code>
                  {others.length > 0 && <span style={{ color: "var(--color-text-muted)" }}> +{others.length}</span>}
                </span>
              );
            },
          },
          {
            key: "updatedAt",
            title: "Last update",
            width: "22rem",
            sortable: true,
            tdClass: "col-meta",
            render: (entry: Entry) => (
              <>
                {formatDate(entry.updatedAt)}{" "}
                <ActorChip actorType={entry.updatedBy ? "human" : "system"} />
              </>
            ),
          },
          {
            key: "actions",
            title: "",
            width: "4.4rem",
            stopRowClick: true,
            render: (entry: Entry) => (
              <button
                className="btn btn-ghost btn-icon" title={singleTaken ? SINGLE_TAKEN_TIP : "Duplicate entry"}
                disabled={duplicate.isPending || singleTaken}
                onClick={() =>
                  duplicate.mutate(entry.id, {
                    onSuccess: (r) => navigate(`/content/${typeUid}/${r.entry.id}`),
                  })
                }
              >
                <IconCopy size="1.4rem" />
              </button>
            ),
          },
        ]}
        rows={rows}
        rowKey={(entry: Entry) => entry.id}
        // looking for source changes: open the version that has them, not the default language that made them
        onRowClick={(entry: Entry) => navigate(`/content/${typeUid}/${(status === "source_changed" && entry.sourceChanged?.[0]?.id) || entry.id}`)}
        sort={sort}
        onSortChange={(next) => { setSort(next); setPage(1); }}
        loading={isLoading}
        emptyText="No entries match"
      />

      {data && (data.pagination.pageCount ?? 1) > 1 && (
        <div className="pagination">
          <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Prev</button>
          <span>{page} / {data.pagination.pageCount}</span>
          <button
            className="btn btn-sm"
            disabled={page >= (data.pagination.pageCount ?? 1)}
            onClick={() => setPage(page + 1)}
          >Next</button>
        </div>
      )}
      </>
      )}

    </SectionLayout>
  );
}
