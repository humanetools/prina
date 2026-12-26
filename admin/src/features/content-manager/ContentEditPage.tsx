/** CM Edit view (P4, T3.4) — schema-driven form + right panel + variants + taxonomy + versions */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { IconChevronLeft, IconRobot } from "@tabler/icons-react";
import { api, ApiError } from "../../api/client";
import { FieldType, type EntryDetail, type FieldDef, type SourceChange } from "../../api/types";
import { useComponents, useContentTypes, useEntry, useLocales } from "../../hooks/queries";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { SectionLayout } from "../../layout/SectionLayout";
import { Spinner } from "../../components/common/Spinner";
import { TypeNav } from "./TypeNav";
import { FieldRow } from "./widgets/FieldRow";
import { NeedsFixingBox } from "./NeedsFixingBox";
import { EntrySavedAtContext, findNewFields, NewFieldsBox, RemovedFieldsBox } from "./SchemaNotices";
import { FieldProblemsContext, MissingFieldsContext, valueAt } from "./fieldPath";
import { dismissChanges, DismissedLine, isSeoChange, SEO_LABELS, SourceChangeBox, SourceChangesBar, translatablePaths, translateField } from "./SourceChanges";
import { RightPanel } from "./RightPanel";
import { VariantsMatrix } from "./VariantsMatrix";
import { adminEe } from "../../ee-loader";
import { PreviewModal } from "./PreviewModal";
import { LocaleNav } from "./LocaleSwitcher";
import { TaxonomySection } from "./TaxonomySection";
import { EntryClassificationContext } from "./EntryClassificationContext";
import { SeoSection } from "./SeoSection";
import { entryLabel } from "./format";

type Patch = Record<string, unknown>;
const NO_PATCH: Patch = {};

export function ContentEditPage({ mode }: { mode: "create" | "edit" }) {
  const { typeUid, id } = useParams<{ typeUid: string; id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: types } = useContentTypes();
  const contentType = types?.find((t) => t.uid === typeUid);
  // new-field notice: fields added inside the components this type uses count too (56-IMPL)
  const { data: components } = useComponents();
  const { data: detail, isLoading } = useEntry(
    mode === "edit" ? typeUid : undefined,
    mode === "edit" ? id : undefined,
  );

  const [error, setError] = useState<{ message: string; issues?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * Save checks required fields: after a save (or a refused publish) the empty ones are marked on the form.
   * Nothing is marked before the first save — a new entry is not covered in red. Saving is never refused:
   * a draft may be incomplete; publishing waits until it is not.
   */
  const location = useLocation();
  const [checked, setChecked] = useState(false);
  const scrollPending = useRef(false);
  // 87-IMPL — source change notices dismissed on this visit: each can be brought back until the page is left
  const { data: locales } = useLocales();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  useEffect(() => setDismissed(new Set()), [id]);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  // Content · Taxonomy · SEO — the tab lives in the URL so a refresh or a shared link lands on it
  const [searchParams, setSearchParams] = useSearchParams();
  // New version of an existing document in another language (Languages list → empty form, saved on Save)
  const newLocale = mode === "create" ? searchParams.get("locale") : null;
  const newDocument = mode === "create" ? searchParams.get("document") : null;
  /**
   * Patch being edited — only these fields are PUT on save (partial merge, same as the server contract).
   * It belongs to the entry it was made on: another entry (another language) starts from its own values from
   * the very first render, and an answer that arrives late for the entry just left changes nothing here.
   */
  const pageKey = `${typeUid}|${mode}|${id ?? ""}|${newDocument ?? ""}|${newLocale ?? ""}`;
  const pageRef = useRef(pageKey);
  pageRef.current = pageKey;
  const [held, setHeld] = useState<{ key: string; patch: Patch }>({ key: pageKey, patch: NO_PATCH });
  const patch = held.key === pageKey ? held.patch : NO_PATCH;
  const setPatch = useCallback(
    (next: Patch | ((cur: Patch) => Patch)) => {
      if (pageRef.current !== pageKey) return;
      setHeld((h) => {
        const cur = h.key === pageKey ? h.patch : NO_PATCH;
        return { key: pageKey, patch: typeof next === "function" ? next(cur) : next };
      });
    },
    [pageKey],
  );
  /** What the last save was refused for, with the values it was refused with — a mark goes when its field changes */
  const [refused, setRefused] = useState<{ fields: Array<{ path: string; message: string }>; patch: Patch } | null>(null);
  useEffect(() => {
    // Create mode may start from EE-provided initial values (e.g. the chatbot gap report's
    // "create an entry for this") — optional slot, one-shot, empty form when absent
    const prefill =
      mode === "create" && typeUid ? adminEe?.consumeCreatePrefill?.(typeUid) : null;
    setPatch(prefill ?? {});
    setError(null);
    setRefused(null);
    // a just-created entry arrives here from create mode's save — keep showing what that save found
    const fromSave = (location.state as { checked?: boolean } | null)?.checked === true;
    setChecked(fromSave);
    scrollPending.current = fromSave;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeUid, id, mode, newLocale]);

  const isChild = mode === "edit" && !!detail?.entry.parentEntryId;
  const fields = useMemo(
    () =>
      (contentType?.definition.fields ?? []).filter(
        (f) => !(isChild && f.type === FieldType.VariantAxis),
      ),
    [contentType, isChild],
  );
  // required fields found empty at the last save — a field being edited again loses its mark until the next save
  const missingFields = useMemo(() => {
    if (!checked || mode !== "edit" || !detail) return null;
    const top = (path: string) => path.split(/[.[]/)[0]!;
    return new Map(
      (detail.completeness?.missing ?? []).filter((m) => !(top(m.field) in patch)).map((m) => [m.field, m.reason] as const),
    );
  }, [checked, mode, detail, patch]);
  const problems = useMemo(
    () => refused && new Map(refused.fields.filter((f) => valueAt(patch, f.path) === valueAt(refused.patch, f.path)).map((f) => [f.path, f.message] as const)),
    [refused, patch],
  );
  // bring the first refused field into view
  useEffect(() => {
    if (refused) requestAnimationFrame(() => document.querySelector(".field-row.invalid, .dz-block.invalid")?.scrollIntoView({ block: "center", behavior: "smooth" }));
  }, [refused]);
  // after a save that left fields empty, bring the first one into view
  useEffect(() => {
    if (!scrollPending.current || !missingFields || missingFields.size === 0) return;
    scrollPending.current = false;
    requestAnimationFrame(() => document.querySelector(".field-row.invalid, .dz-block.invalid")?.scrollIntoView({ block: "center", behavior: "smooth" }));
  }, [missingFields]);
  // the asset picker reads the entry's classification from context (25-IMPL)
  const classification = useMemo(
    () => (detail?.taxonomies ?? []).map((t) => ({ nodeId: t.nodeId, name: t.name, spec: `${t.taxonomy}:${t.path}` })),
    [detail?.taxonomies],
  );

  if (!contentType || (mode === "edit" && isLoading)) {
    return (
      <SectionLayout resizeKey="cm" panelTitle="Content Manager" panel={<TypeNav />}>
        <div className="center-block"><Spinner /></div>
      </SectionLayout>
    );
  }

  const valueOf = (name: string): unknown => {
    if (name in patch) return patch[name];
    if (mode === "create") return null;
    return isChild ? detail!.effectiveValues[name] : detail!.entry.values[name];
  };
  const isInherited = (name: string): boolean =>
    isChild && !(name in patch) && !(name in (detail?.entry.values ?? {}));

  const handleError = (e: unknown) => {
    if (e instanceof ApiError) {
      const details = e.details as {
        issues?: string[];
        missing?: Array<{ field: string; label?: string; reason: string }>;
        fields?: Array<{ path: string; label: string; message: string }>;
      } | null;
      if (details?.fields?.length) {
        setRefused({ fields: details.fields, patch });
        scrollPending.current = false;
      }
      // a publish refused for empty required fields marks them on the form too
      if (details?.missing?.length) {
        setChecked(true);
        scrollPending.current = true;
      }
      setError({
        message: e.message,
        issues:
          details?.fields?.map((f) => `${f.label}: ${f.message}`) ??
          details?.issues ??
          details?.missing?.map((m) => `${m.label ?? m.field}: ${m.reason}`),
      });
    } else setError({ message: "Request failed" });
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    setRefused(null);
    setChecked(true);
    scrollPending.current = true;
    try {
      if (mode === "create") {
        const created = await api<{ entry: { id: string } }>(`/api/content/${typeUid}`, {
          method: "POST",
          // another language of an existing document (from the Languages list) — created only now, on Save
          body: { values: patch, ...(newLocale && newDocument ? { locale: newLocale, documentId: newDocument } : {}) },
        });
        await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
        if (newDocument) await qc.invalidateQueries({ queryKey: ["document", typeUid, newDocument] });
        navigate(`/content/${typeUid}/${created.entry.id}`, { state: { checked: true } });
      } else {
        await api(`/api/content/${typeUid}/${id}`, { method: "PUT", body: { values: patch } });
        setPatch({});
        await qc.invalidateQueries({ queryKey: ["entry", typeUid, id] });
        await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
        // Locale chips read sibling status + AI-draft marks (IMPL-ai-locale-translation)
        await qc.invalidateQueries({ queryKey: ["document", typeUid] });
        await qc.invalidateQueries({ queryKey: ["versions", typeUid, id] });
        // When media references change, refresh asset usage counts/details too (T4.3)
        await qc.invalidateQueries({ queryKey: ["asset"] });
        await qc.invalidateQueries({ queryKey: ["assets"] });
      }
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  const transition = async (to: string) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/content/${typeUid}/${id}/transition`, { method: "POST", body: { to } });
      await qc.invalidateQueries({ queryKey: ["entry", typeUid, id] });
      await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
      await qc.invalidateQueries({ queryKey: ["document", typeUid] });
      await qc.invalidateQueries({ queryKey: ["activity", id] });
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  /** Throws away the saved changes of a published entry — back to what is on the site (78-IMPL) */
  const discardDraft = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/content/${typeUid}/${id}/discard-draft`, { method: "POST" });
      setPatch({});
      await qc.invalidateQueries({ queryKey: ["entry", typeUid, id] });
      await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
      await qc.invalidateQueries({ queryKey: ["document", typeUid] });
      await qc.invalidateQueries({ queryKey: ["versions", typeUid, id] });
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  /** Confirms the removal of values left behind by fields that are gone from the schema (56-IMPL) */
  const dropRemoved = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/content/${typeUid}/${id}`, { method: "PUT", body: { values: {}, dropRemovedFields: true } });
      await qc.invalidateQueries({ queryKey: ["entry", typeUid, id] });
      await qc.invalidateQueries({ queryKey: ["versions", typeUid, id] });
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };
  const sourceChanges = mode === "edit" ? (detail?.sourceChanges?.changes ?? []) : [];
  const sourceLanguage = (locales ?? []).find((l) => l.code === detail?.sourceChanges?.locale)?.name ?? detail?.sourceChanges?.locale ?? "The default language";
  /** Dismisses notices (all open ones without `names`), or brings them back */
  const dismissNotices = async (names?: string[], undo = false) => {
    await dismissChanges(typeUid!, id!, names, undo);
    const touched = names ?? sourceChanges.filter((c) => c.state === "open").map((c) => c.field);
    setDismissed((d) => { const n = new Set(d); for (const t of touched) { if (undo) n.delete(t); else n.add(t); } return n; });
    await qc.invalidateQueries({ queryKey: ["entry", typeUid, id] });
    await qc.invalidateQueries({ queryKey: ["entries", typeUid] });
    await qc.invalidateQueries({ queryKey: ["document", typeUid] });
  };
  const noticeOf = (f: FieldDef) => {
    const change = sourceChanges.find((c) => c.field === f.name);
    if (!change) return dismissed.has(f.name) ? <DismissedLine onUndo={() => dismissNotices([f.name], true).catch(handleError)} /> : undefined;
    const paths = translatablePaths(f, components);
    const put = (v: unknown) => setPatch((p) => ({ ...p, [f.name]: v }));
    return (
      <SourceChangeBox
        change={change} field={f} language={sourceLanguage} pending={f.name in patch} live={detail!.entry.status === "published"}
        onUse={put}
        onTranslate={paths.length === 0 ? undefined : async () => {
          const { value, remark } = await translateField(typeUid!, detail!, f.name, paths);
          if (value !== undefined) put(value);
          return remark;
        }}
        onDismiss={() => dismissNotices([f.name])}
      />
    );
  };
  const jumpTo = (c: SourceChange) => {
    setSearchParams(isSeoChange(c) ? { tab: "seo" } : {}, { replace: true });
    window.setTimeout(() => document.querySelector(`[data-field="${CSS.escape(c.field)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
  };

  /** When the entry was last saved — fields added to the schema after that are pointed out */
  const savedAt = mode === "edit" && detail ? detail.entry.updatedAt : null;

  const dirty = Object.keys(patch).length > 0;
  /** What the whole-entry preview renders: the stored values with the unsaved edits on top (create = edits only) */
  const previewValues: Record<string, unknown> =
    mode === "create" ? patch : { ...((detail?.effectiveValues as Record<string, unknown> | undefined) ?? {}), ...patch };
  const title =
    mode === "create"
      ? `New ${contentType.name}`
      : entryLabel(
          contentType.definition,
          detail!.effectiveValues as Record<string, unknown>,
          detail!.entry.id,
        );

  const seoTab = mode === "edit" && !!detail && !!contentType.options?.seo?.enabled && !isChild;
  const tabs = mode === "edit" && detail
    ? [
        { key: "content", label: "Content" },
        { key: "taxonomy", label: "Taxonomy", count: detail.taxonomies.length },
        ...(seoTab ? [{ key: "seo", label: "SEO", count: sourceChanges.filter((c) => isSeoChange(c) && c.state === "open").length }] : []),
      ]
    : [];
  const asked = searchParams.get("tab");
  const tab = tabs.some((t) => t.key === asked) ? asked! : "content";

  return (
    <EntryClassificationContext.Provider value={classification}>
    <SectionLayout resizeKey="cm"
      panelTitle="Content Manager"
      panel={<TypeNav />}
      subPanelTitle="Languages"
      subPanel={
        mode === "edit" && detail && !isChild ? (
          <LocaleNav typeUid={typeUid!} documentId={detail.entry.documentId} locale={detail.entry.locale} entry={detail.entry} />
        ) : mode === "create" && newLocale && newDocument ? (
          <LocaleNav typeUid={typeUid!} documentId={newDocument} locale={newLocale} />
        ) : undefined
      }
      rightPanel={
        mode === "edit" && detail ? (
          <RightPanel
            entry={detail.entry}
            typeUid={contentType.uid}
            completeness={detail.completeness}
            advisories={detail.advisories ?? []}
            blockPublish={
              (contentType.options?.seo?.strictPublish ?? false) &&
              (detail.advisories ?? []).some((a) => a.severity === "error")
            }
            dirty={dirty}
            onSave={() => void save()}
            onTransition={(to) => void transition(to)}
            onDiscard={async () => {
              const ok = await confirmDialog(
                "Discard the saved changes? The entry goes back to what is on the site. This cannot be undone.",
                { confirmLabel: "Discard changes", danger: true },
              );
              if (ok) void discardDraft();
            }}
            onShowVersions={() => setVersionsOpen(true)}
            onShowPreview={() => setPreviewOpen(true)}
            busy={busy}
          />
        ) : undefined
      }
    >
      <div className="edit-layout">
        <div className="edit-main">
          <div className="breadcrumb">
            <Link to={`/content/${typeUid}`}><IconChevronLeft size="1.5rem" /> {contentType.name}</Link>
            {isChild && detail?.entry.parentEntryId && (
              <>
                <span>/</span>
                <Link to={`/content/${typeUid}/${detail.entry.parentEntryId}`}>Parent</Link>
              </>
            )}
            <span>/</span>
            <strong>{title}</strong>
            {isChild && detail?.entry.variantValues && (
              <code className="variant-combo">
                {Object.entries(detail.entry.variantValues)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(" · ")}
              </code>
            )}
          </div>

          {mode === "edit" && detail?.entry.aiDraft && (
            <div className="ai-draft-banner">
              <IconRobot size="1.6rem" />
              {detail.entry.aiDraft.kind === "translation" && detail.entry.aiDraft.sourceEntryId ? (
                <span>
                  AI-translated <strong>draft</strong> from the{" "}
                  <Link to={`/content/${typeUid}/${detail.entry.aiDraft.sourceEntryId}`}>
                    <code>{detail.entry.aiDraft.sourceLocale}</code> entry
                  </Link>
                  {" "}— review and edit; saving or publishing marks it reviewed.
                </span>
              ) : (
                <span>
                  <strong>Draft</strong> written by the AI assistant — review and edit;
                  saving or publishing marks it reviewed.
                </span>
              )}
            </div>
          )}

          <div className="page-head">
            <h1>{title}</h1>
            {mode === "create" && (
              <div style={{ display: "flex", gap: "0.8rem" }}>
                <button className="btn" disabled={!dirty} onClick={() => setPreviewOpen(true)} title="Render the published template with the values entered so far">
                  Preview
                </button>
                <button className="btn btn-primary" disabled={!dirty || busy} onClick={() => void save()}>
                  {busy ? "Saving…" : "Save"}
                </button>
              </div>
            )}
          </div>

          {error && (
            <div className="form-error">
              {error.message}
              {error.issues && (
                <ul>{error.issues.map((i) => <li key={i}>{i}</li>)}</ul>
              )}
            </div>
          )}

          {tabs.length > 0 && (
            <div className="tabs entry-tabs">
              {tabs.map((t) => (
                <button
                  key={t.key} className={tab === t.key ? "tab active" : "tab"}
                  onClick={() => setSearchParams(t.key === "content" ? {} : { tab: t.key }, { replace: true })}
                >
                  {t.label}
                  {"count" in t && t.count ? <span className="tab-count">{t.count}</span> : null}
                </button>
              ))}
            </div>
          )}
          {mode === "edit" && detail && (
            <SourceChangesBar
              changes={sourceChanges} language={sourceLanguage}
              labelOf={(c) => (isSeoChange(c) ? `SEO › ${SEO_LABELS[c.field.slice(5)] ?? c.field}` : (fields.find((f) => f.name === c.field)?.label ?? c.field))}
              onJump={jumpTo}
              onDismissAll={() => void dismissNotices().catch(handleError)}
            />
          )}
          {tab === "content" && (
            <>
              {/* 56-IMPL — values the schema no longer accepts: named here, fixed by hand */}
              {mode === "edit" && detail && (
                <NeedsFixingBox
                  issues={detail.schemaIssues ?? []}
                  fields={fields}
                  storedValues={detail.entry.values}
                  patch={patch}
                  onFix={(name, v) => setPatch((p) => ({ ...p, [name]: v }))}
                />
              )}
              {mode === "edit" && detail && (
                <>
                  <RemovedFieldsBox removed={detail.removedFields ?? []} busy={busy} onConfirm={() => void dropRemoved()} />
                  <NewFieldsBox added={findNewFields(fields, components ?? [], savedAt)} />
                </>
              )}
              {missingFields && missingFields.size > 0 && (
                <div className="required-notice" role="status">
                  <strong>Saved — {missingFields.size} required {missingFields.size === 1 ? "field is" : "fields are"} still empty.</strong>
                  <span>They are marked below. The draft is kept; publishing waits until they are filled.</span>
                </div>
              )}
              <EntrySavedAtContext.Provider value={savedAt}>
              <MissingFieldsContext.Provider value={missingFields}>
              <FieldProblemsContext.Provider value={problems}>
              <div className="form-fields" key={pageKey}>
                {fields.map((f) => (
                  <FieldRow
                    key={f.name}
                    field={f}
                    value={valueOf(f.name)}
                    inherited={isInherited(f.name)}
                    self={
                      detail
                        ? { id: detail.entry.id, documentId: detail.entry.documentId }
                        : undefined
                    }
                    notice={noticeOf(f)}
                    onChange={(v) => setPatch((p) => ({ ...p, [f.name]: v }))}
                    onClearOverride={
                      isChild && f.name in (detail?.entry.values ?? {})
                        ? () => setPatch((p) => ({ ...p, [f.name]: null }))
                        : undefined
                    }
                  />
                ))}
              </div>
              </FieldProblemsContext.Provider>
              </MissingFieldsContext.Provider>
              </EntrySavedAtContext.Provider>
              {mode === "edit" && detail && <VariantsMatrix contentType={contentType} detail={detail as EntryDetail} />}
            </>
          )}
          {tab === "taxonomy" && detail && <TaxonomySection typeUid={typeUid!} detail={detail} />}
          {tab === "seo" && detail && <SeoSection key={detail.entry.id} typeUid={typeUid!} detail={detail} contentType={contentType} language={sourceLanguage} dismissed={dismissed} onDismiss={dismissNotices} />}
        </div>

      </div>

      {versionsOpen && mode === "edit" && adminEe && (
        <adminEe.VersionHistoryModal
          typeUid={typeUid!}
          entryId={id!}
          onClose={() => setVersionsOpen(false)}
        />
      )}
      {previewOpen && (
        <PreviewModal
          typeUid={typeUid!}
          entryId={mode === "edit" ? id! : undefined}
          values={previewValues}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </SectionLayout>
    </EntryClassificationContext.Provider>
  );
}
