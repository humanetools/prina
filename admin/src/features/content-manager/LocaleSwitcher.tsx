/**
 * The entry's languages (P4, T2.4) — a column beside the CM panel: the versions the document has, then
 * the ones it does not. AI translation (IMPL-ai-locale-translation) drafts the ticked missing ones from
 * the open entry and shows its progress on those rows; a version carries a robot mark while it is an
 * unreviewed AI draft.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { IconRobot, IconSparkles, IconStarFilled, IconTrash } from "@tabler/icons-react";
import { api, ApiError } from "../../api/client";
import { FieldType, type ComponentDef, type ContentTypeDefinition, type Entry, type FieldDef } from "../../api/types";
import {
  useComponents,
  useContentTypes,
  useDocumentEntries,
  useLocales,
} from "../../hooks/queries";
import { StatusPill } from "../../components/common/StatusPill";
import { Modal } from "../../components/common/Modal";
import { confirmDialog } from "../../components/common/ConfirmDialog";

/** Per-locale progress of one translation run — anything else is the error message */
type RunState = Record<string, "waiting" | "running" | "done" | string>;
const isActive = (v: string | undefined) => v === "waiting" || v === "running";

/** One checkbox in the field list — key = index-free logical path the server understands */
interface FieldRowDef {
  key: string;
  label: string;
  indent?: boolean;
}

const fieldLabel = (f: FieldDef) => f.label || f.name;

/** Leaves inside a component: text, richtext, media alt (matches the server walker) */
function componentLeafRows(
  parentKey: string,
  parentLabel: string,
  def: ContentTypeDefinition | undefined,
): FieldRowDef[] {
  const rows: FieldRowDef[] = [];
  for (const f of def?.fields ?? []) {
    if (f.type === FieldType.Text || f.type === FieldType.Richtext) {
      rows.push({ key: `${parentKey}.${f.name}`, label: `${parentLabel} › ${fieldLabel(f)}`, indent: true });
    } else if (f.type === FieldType.Media && (f as { altText?: boolean }).altText) {
      rows.push({ key: `${parentKey}.${f.name}`, label: `${parentLabel} › ${fieldLabel(f)} (alt text)`, indent: true });
    }
  }
  return rows;
}

/**
 * Everything translation can touch, as checkboxes — top-level text/richtext/media alt plus
 * the fields inside components and each dynamic-zone component (translation reaches them).
 */
function buildFieldRows(
  definition: ContentTypeDefinition | undefined,
  components: ComponentDef[] | undefined,
): FieldRowDef[] {
  const byUid = new Map((components ?? []).map((c) => [c.uid, c.definition]));
  const rows: FieldRowDef[] = [];
  for (const f of definition?.fields ?? []) {
    if (f.type === FieldType.Text || f.type === FieldType.Richtext) {
      rows.push({ key: f.name, label: fieldLabel(f) });
    } else if (f.type === FieldType.Media && (f as { altText?: boolean }).altText) {
      rows.push({ key: f.name, label: `${fieldLabel(f)} (alt text)` });
    } else if (f.type === FieldType.Component) {
      rows.push(...componentLeafRows(f.name, fieldLabel(f), byUid.get((f as { component?: string }).component ?? "")));
    } else if (f.type === FieldType.DynamicZone) {
      for (const uid of (f as { components?: string[] }).components ?? []) {
        rows.push(...componentLeafRows(`${f.name}.${uid}`, `${fieldLabel(f)} › ${uid}`, byUid.get(uid)));
      }
    }
  }
  return rows;
}

/** The run's settings — which fields, SEO or not. The languages were ticked in the column already. */
function TranslateModal({
  typeUid,
  entry,
  targets,
  onStart,
  onClose,
}: {
  typeUid: string;
  entry: Entry;
  targets: Array<{ code: string; name: string }>;
  onStart(fields: string[], includeSeo: boolean): void;
  onClose(): void;
}) {
  const { data: types } = useContentTypes();
  const { data: components } = useComponents();
  const contentType = types?.find((t) => t.uid === typeUid);
  const fieldRows = useMemo(
    () => buildFieldRows(contentType?.definition, components),
    [contentType, components],
  );
  /**
   * Default selection mirrors the schema's Localizable declarations: when any field is
   * marked, only marked fields start checked; a type with no marks starts all-checked.
   * The editor's per-run toggles always win over the declaration (the declaration
   * seeds the default, the later selection decides).
   */
  const defaultExcluded = useMemo(() => {
    const fields = contentType?.definition.fields ?? [];
    const anyLocalized = fields.some((f) => f.localized === true);
    if (!anyLocalized) return new Set<string>();
    const localizedRoots = new Set(fields.filter((f) => f.localized === true).map((f) => f.name));
    return new Set(fieldRows.map((r) => r.key).filter((k) => !localizedRoots.has(k.split(".")[0]!)));
  }, [contentType, fieldRows]);
  const [userExcluded, setUserExcluded] = useState<Set<string> | null>(null);
  const excluded = userExcluded ?? defaultExcluded;
  const [includeSeo, setIncludeSeo] = useState(true);
  const seoEnabled = contentType?.options?.seo?.enabled ?? false;

  const toggleField = (key: string) =>
    setUserExcluded(() => {
      const next = new Set(excluded);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <Modal title="Translate with AI" onClose={onClose}>
      <div className="form-fields">
        <div className="ai-draft-banner">
          <IconRobot size="1.6rem" />
          <span>
            AI writes <strong>drafts</strong> in {targets.map((t) => t.name).join(", ")} from this{" "}
            <code>{entry.locale}</code> entry. Review each one, then publish.
          </span>
        </div>
        <div className="field"><span>Fields to translate</span></div>
        <div className="translate-fields">
          {fieldRows.map((r) => (
            <label key={r.key} className={r.indent ? "check-row indent" : "check-row"}>
              <input type="checkbox" checked={!excluded.has(r.key)} onChange={() => toggleField(r.key)} />
              {r.label}
            </label>
          ))}
          {seoEnabled && (
            <label className="check-row">
              <input type="checkbox" checked={includeSeo} onChange={() => setIncludeSeo((v) => !v)} />
              SEO metadata (meta title · description · OG texts)
            </label>
          )}
          {fieldRows.length === 0 && !seoEnabled && (
            <span className="muted">No translatable fields — values will be copied as-is.</span>
          )}
        </div>
        <p className="widget-hint">
          Unchecked fields are copied from the source unchanged. Numbers, dates, relations
          and slugs are always copied — they are not language-bound. Defaults follow the
          fields' Localizable setting (Content-Type Builder); your choice here wins for this run.
        </p>
        <div className="row-gap">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            onClick={() => onStart(fieldRows.filter((r) => !excluded.has(r.key)).map((r) => r.key), seoEnabled ? includeSeo : false)}
          >
            <IconSparkles size="1.5rem" /> Translate {targets.length} language{targets.length === 1 ? "" : "s"}
          </button>
        </div>
        <p className="widget-hint">
          Progress shows in the Languages column. Existing versions are never overwritten; leaving
          this entry stops the run and saves nothing for the language in progress.
        </p>
      </div>
    </Modal>
  );
}

/**
 * The entry's languages as a column beside the CM panel: the versions the document has (click to
 * open), then "Not translated" — tick to translate with AI, or click a name to open an empty form
 * that is created on Save. A translation run lives here: each ticked row shows waiting · translating
 * (seconds) · failed, and a finished one moves up into the versions with a short highlight.
 */
export function LocaleNav({
  typeUid,
  documentId,
  locale,
  entry,
}: {
  typeUid: string;
  documentId: string;
  /** the language on screen — an existing version, or a new one not saved yet */
  locale: string;
  /** the open entry, when it exists — what AI translation translates from (else the default-language version) */
  entry?: Entry;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: locales } = useLocales();
  const { data: siblings } = useDocumentEntries(typeUid, documentId);
  const [setupFor, setSetupFor] = useState<{ code: string; name: string }[] | null>(null);

  const existing = new Map((siblings ?? []).map((s) => [s.locale, s]));
  const missing = (locales ?? []).filter((l) => !existing.has(l.code));
  const versions = (locales ?? []).filter((l) => existing.has(l.code));
  // Languages ticked for AI translation — only missing ones can be, so a stale pick is dropped on read
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const chosen = missing.filter((l) => picked.has(l.code));
  const allPicked = missing.length > 0 && chosen.length === missing.length;
  const toggle = (code: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(code);
      else next.delete(code);
      return next;
    });
  // What AI translation translates from: the open entry, or — on an unsaved language's empty form — the
  // document's default-language version, so the column looks and works the same on every screen
  const defaultCode = (locales ?? []).find((l) => l.isDefault)?.code;
  const source = entry ?? (siblings ?? []).find((s) => s.locale === defaultCode) ?? (siblings ?? [])[0];
  const canTranslate = !!source;

  // ── the run ──
  const [run, setRun] = useState<RunState | null>(null);
  const busy = !!run && Object.values(run).some(isActive);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [busy]);
  // Leaving the entry stops the run: the request is aborted, the server stops the model call and saves nothing
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  // Versions that just arrived from the run — highlighted for a moment in the list above
  const [fresh, setFresh] = useState<Set<string>>(new Set());

  const start = async (targets: string[], fields: string[], includeSeo: boolean) => {
    if (!source) return;
    setPicked(new Set());
    setRun(Object.fromEntries(targets.map((c) => [c, "waiting"])));
    const ac = new AbortController();
    abortRef.current = ac;
    // Sequential on purpose: one LLM roundtrip per locale server-side; failures stay per-locale
    for (const code of targets) {
      if (ac.signal.aborted) break;
      setRun((r) => ({ ...r!, [code]: "running" }));
      setStartedAt(Date.now());
      try {
        const made = await api<{ entry: Entry }>("/api/ai/translate", {
          method: "POST",
          signal: ac.signal,
          body: { typeUid, sourceEntryId: source.id, targetLocale: code, fields, includeSeo },
        });
        // The language on screen was an unsaved empty form — open the draft that now exists instead
        if (code === localeRef.current && !entry) navigate(`/content/${typeUid}/${made.entry.id}`, { replace: true });
        setRun((r) => ({ ...r!, [code]: "done" }));
        setFresh((f) => new Set(f).add(code));
        window.setTimeout(() => setFresh((f) => { const n = new Set(f); n.delete(code); return n; }), 2400);
      } catch (e) {
        if (ac.signal.aborted) break;
        const message =
          e instanceof ApiError && e.code === "AI_NOT_CONFIGURED"
            ? "AI is not configured — add a key in Settings › AI"
            : e instanceof ApiError
              ? e.message
              : "Translation failed";
        setRun((r) => ({ ...r!, [code]: message }));
      }
      await qc.invalidateQueries({ queryKey: ["document", typeUid, documentId] });
      await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
    }
  };
  const stop = () => {
    abortRef.current?.abort();
    setRun((r) => r && Object.fromEntries(Object.entries(r).filter(([, v]) => !isActive(v))));
  };
  const localeRef = useRef(locale);
  localeRef.current = locale;

  // Delete one language version (never the default one) — the others stay
  const removeVersion = async (code: string, name: string, id: string) => {
    if (!(await confirmDialog(`Delete the ${name} version of this entry? The other languages stay.`, { confirmLabel: "Delete", danger: true }))) return;
    await api(`/api/content/${typeUid}/${id}`, { method: "DELETE" });
    await qc.invalidateQueries({ queryKey: ["document", typeUid, documentId] });
    await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
    if (code === locale) {
      const back = (siblings ?? []).find((s) => s.locale === defaultCode && s.id !== id) ?? (siblings ?? []).find((s) => s.id !== id);
      navigate(back ? `/content/${typeUid}/${back.id}` : `/content/${typeUid}`, { replace: true });
    }
  };

  const runTotal = run ? Object.keys(run).length : 0;
  const runDone = run ? Object.values(run).filter((v) => !isActive(v)).length : 0;
  const elapsed = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;

  // Until the document's versions arrive every language would read as missing — show nothing instead
  if (!siblings || !locales) return <div className="locale-nav" aria-busy />;

  return (
    <div className="locale-nav">
      {/* The versions this document has — click to open */}
      <div className="nav-group">
        <div className="nav-group-title">Languages</div>
        {versions.map((l) => {
          const sibling = existing.get(l.code)!;
          const current = locale === l.code;
          return (
            <div
              key={l.code}
              className={["nav-item locale-nav-version", current && "active", fresh.has(l.code) && "locale-nav-fresh"].filter(Boolean).join(" ")}
            >
              <button
                className="locale-nav-name"
                title={sibling.aiDraft ? `${l.code} — AI-translated draft, awaiting review` : l.code}
                onClick={() => !current && navigate(`/content/${typeUid}/${sibling.id}`)}
              >
                {l.name}
                {l.isDefault && (
                  <span className="locale-nav-default" title="Default language" aria-label="Default language">
                    <IconStarFilled size="1.1rem" />
                  </span>
                )}
              </button>
              {sibling.aiDraft && <span className="locale-ai-chip">AI</span>}
              <StatusPill status={sibling.status} />
              {sibling.status === "published" && sibling.draftStatus && (
                <span className="locale-nav-modified" title="Saved changes are not on the site yet" />
              )}
              {!l.isDefault && (
                <button
                  className="locale-nav-trash"
                  title={`Delete the ${l.name} version`}
                  aria-label={`Delete the ${l.name} version`}
                  onClick={() => void removeVersion(l.code, l.name, sibling.id)}
                >
                  <IconTrash size="1.4rem" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* The languages it does not have yet — tick to translate, or click a name to write one by hand */}
      {missing.length > 0 && (
        <div className="nav-group">
          <div className="nav-group-title locale-nav-head">
            <span>Not translated</span>
            {canTranslate && !busy && (
              <button
                className="locale-nav-all"
                onClick={() => setPicked(allPicked ? new Set() : new Set(missing.map((l) => l.code)))}
              >
                {allPicked ? "Clear" : "Select all"}
              </button>
            )}
          </div>
          {missing.map((l) => {
            const current = locale === l.code;
            const state = run?.[l.code];
            const failed = state !== undefined && !isActive(state) && state !== "done";
            return (
              <div
                key={l.code}
                className={[
                  "nav-item locale-nav-missing",
                  current && "active",
                  state === "running" && "is-running",
                  state === "waiting" && "is-waiting",
                  failed && "is-failed",
                ].filter(Boolean).join(" ")}
                title={failed ? state : undefined}
              >
                {state === "running" ? (
                  <span className="locale-nav-spinner" aria-label="Translating" />
                ) : state === "waiting" ? (
                  <span className="locale-nav-queued" aria-label="Waiting" />
                ) : canTranslate ? (
                  <input
                    type="checkbox"
                    className="locale-nav-check"
                    aria-label={`Translate into ${l.name}`}
                    disabled={busy}
                    checked={picked.has(l.code)}
                    onChange={(e) => toggle(l.code, e.target.checked)}
                  />
                ) : null}
                {/* Opens an empty form in that language — nothing exists until Save */}
                <button
                  className="locale-nav-name"
                  title={`No ${l.name} (${l.code}) version yet — open an empty one`}
                  onClick={() =>
                    !current && navigate(`/content/${typeUid}/new?locale=${encodeURIComponent(l.code)}&document=${documentId}`)
                  }
                >
                  {l.name}
                  {failed && <span className="locale-nav-error">{state}</span>}
                </button>
                {state === "running" && <span className="locale-nav-secs">{elapsed}s</span>}
              </div>
            );
          })}
          {canTranslate && (busy ? (
            <div className="locale-nav-progress">
              <div className="locale-nav-progress-bar">
                <span style={{ width: `${runTotal ? (runDone / runTotal) * 100 : 0}%` }} />
              </div>
              <div className="locale-nav-progress-row">
                <span>Translating {Math.min(runDone + 1, runTotal)} of {runTotal}</span>
                <button className="btn btn-sm" onClick={stop}>Stop</button>
              </div>
            </div>
          ) : (
            <button
              className="btn btn-tonal locale-nav-translate"
              disabled={chosen.length === 0}
              title={chosen.length === 0 ? "Tick the languages to translate into" : "Draft the ticked languages with AI, then review each one"}
              onClick={() => setSetupFor(chosen.map((l) => ({ code: l.code, name: l.name })))}
            >
              <IconSparkles size="1.5rem" /> {chosen.length > 0 ? `Translate ${chosen.length} with AI` : "Translate with AI"}
            </button>
          ))}
        </div>
      )}
      {setupFor && source && (
        <TranslateModal
          typeUid={typeUid}
          entry={source}
          targets={setupFor}
          onClose={() => setSetupFor(null)}
          onStart={(fields, includeSeo) => {
            const targets = setupFor.map((t) => t.code);
            setSetupFor(null);
            void start(targets, fields, includeSeo);
          }}
        />
      )}
    </div>
  );
}
