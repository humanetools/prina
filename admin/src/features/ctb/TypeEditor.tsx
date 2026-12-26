/** Type editor (T3.2) — tabs: Fields / Predicate·schema.org / SEO / Markup (was "Templates" until 40-IMPL) */
import { putSchema } from "./schema-change";
import { useEffect, useRef, useState, useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { IconLock, IconPlus, IconTrash } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { InlineName } from "./InlineName";
import { api, ApiError } from "../../api/client";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { ContentTypeKind, FieldType, FORM_FIELD_TYPES, type ContentType, type FieldDef } from "../../api/types";
import {
  useComponents,
  useContentTypes,
  useEntries,
  useInvalidatingMutation,
} from "../../hooks/queries";
import { FieldTypeTile } from "../../components/common/FieldTypeTile";
import { GripIcon } from "../../components/common/GripIcon";
import { useRowReorder } from "../../hooks/useRowReorder";
import { adminEe } from "../../ee-loader";
import { ZonePanel } from "./ZonePanel";
import { SchemaOrgTab } from "./semantic/SchemaOrgTab";
import { SeoTab } from "./seo/SeoTab";
import { TemplateEditor } from "../templates/TemplateEditorPage";
import { AddFieldModal } from "./field-modal/AddFieldModal";
import { FormSettingsTab } from "./FormSettingsTab";
import { FieldEditModal } from "./field-modal/FieldEditModal";
import { DeleteFieldModal } from "./field-modal/DeleteFieldModal";
import { TypeFolderSelect } from "./TypeFolderSelect";

type Tab = "fields" | "semantic" | "seo" | "markup" | "form";

/** Field modal state machine: picker → configure → save, or row click → edit / delete confirm */
type FieldModal =
  | { kind: "none" }
  | { kind: "pick" }
  | { kind: "new"; type: FieldType }
  | { kind: "edit"; field: FieldDef; tab?: "basic" | "validation" | "advanced" }
  | { kind: "delete"; name: string };

const LAST_TAB_KEY = "prina.ctb.tab";
const fieldKey = (f: FieldDef) => f.name;
const isTab = (t: string | null): t is Tab => t === "fields" || t === "semantic" || t === "seo" || t === "markup" || t === "form";
/** A form type is not rendered: it has its fields and its form settings, nothing else (76-IMPL) */
const FORM_TABS: Tab[] = ["fields", "form"];
/** `?tab=templates` and the stored tab from before the rename still land on Markup */
const normalizeTab = (t: string | null): string | null => (t === "templates" ? "markup" : t);
function readLastTab(): Tab {
  try { const t = normalizeTab(sessionStorage.getItem(LAST_TAB_KEY)); return isTab(t) ? t : "fields"; } catch { return "fields"; }
}

export function TypeEditor({ contentType }: { contentType: ContentType }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // The editor remounts per type (CtbPage keys it by uid) — keep the chosen tab across that remount so
  // moving from type A's Templates to type B lands on B's Templates. ?tab= still wins when present.
  const isForm = contentType.kind === ContentTypeKind.Form;
  /** A record type nothing public can send to — the system writes it (81-IMPL: Members, Sign-ins) */
  const systemWritten = isForm && (contentType.options as { form?: { closed?: boolean } } | null)?.form?.closed === true;
  // Delivery access (79-IMPL): the type's own rule, else the workspace's
  const { data: wsSettings } = useQuery({
    queryKey: ["workspace-settings"],
    queryFn: () => api<{ settings: { delivery?: { access?: "public" | "token" } } }>("/api/workspace-settings"),
  });
  const workspaceTokenRequired = wsSettings?.settings.delivery?.access === "token";
  const ownAccess = contentType.options?.delivery?.access;
  const tokenRequired = (ownAccess ?? (workspaceTokenRequired ? "token" : "public")) === "token";
  /** A protected type whose pages are public on the site: named in sitemap.xml and llms.txt all the same */
  const listed = contentType.options?.delivery?.listed === true;
  const [chosenTab, setTab] = useState<Tab>(() => readLastTab());
  // the remembered tab may be one this kind of type does not have
  const tab: Tab = (isForm ? FORM_TABS.includes(chosenTab) : chosenTab !== "form") ? chosenTab : "fields";
  useEffect(() => {
    try { sessionStorage.setItem(LAST_TAB_KEY, tab); } catch { /* private mode */ }
  }, [tab]);
  // Land on the right tab when navigating between types via ?tab=semantic (e.g. from the graph canvas)
  useEffect(() => {
    const t = normalizeTab(searchParams.get("tab"));
    if (isTab(t)) setTab(t);
  }, [searchParams, contentType.uid]);
  const [modal, setModal] = useState<FieldModal>({ kind: "none" });
  const [openZones, setOpenZones] = useState<Set<string>>(new Set());
  const [deleteTypeOpen, setDeleteTypeOpen] = useState(false);
  const [error, setError] = useState<string[] | null>(null);
  const { data: components } = useComponents();
  const { data: types } = useContentTypes();
  const { data: entryPage } = useEntries(contentType.uid, { page: "1", pageSize: "1" });
  const entryTotal = entryPage?.pagination.total ?? 0;

  // the folder tree counts types per folder — a move or a delete changes them (38-IMPL)
  const deleteType = useInvalidatingMutation(
    () => api(`/api/content-types/${contentType.uid}`, { method: "DELETE" }),
    [["content-types"], ["content-type-folder-tree"]],
  );

  const update = useInvalidatingMutation(
    // a change existing entries no longer fit is confirmed first (56-IMPL)
    (body: Record<string, unknown>) => putSchema(`/api/content-types/${contentType.uid}`, body),
    [["content-types"], ["content-type-folder-tree"]],
  );

  /** one way: a collection type that has been receiving submissions becomes a form type (76-IMPL F5) */
  const toForm = useInvalidatingMutation(
    () => api(`/api/content-types/${contentType.uid}/convert-to-form`, { method: "POST", body: { confirm: true } }),
    [["content-types"], ["content-type-folder-tree"]],
  );

  const saveDefinition = (fields: FieldDef[], renames?: Record<string, string>) => {
    setError(null);
    update.mutate(
      { definition: { ...contentType.definition, fields }, ...(renames ? { renames } : {}) },
      {
        onError: (e) => {
          const details = e instanceof ApiError ? (e.details as { issues?: string[] }) : null;
          setError(details?.issues ?? [e instanceof Error ? e.message : "Save failed"]);
        },
      },
    );
  };

  const fields = contentType.definition.fields;

  /** View-only column sort — third click returns to the definition's manual order */
  const [fieldSort, setFieldSort] = useState<{ key: "name" | "type" | "localized"; dir: "asc" | "desc" } | null>(null);
  const cycleFieldSort = (key: "name" | "type" | "localized") =>
    setFieldSort((prev) =>
      prev?.key !== key ? { key, dir: "asc" } : prev.dir === "asc" ? { key, dir: "desc" } : null,
    );
  const viewFields = useMemo(() => {
    if (!fieldSort) return fields;
    const val = (f: FieldDef): string =>
      fieldSort.key === "name" ? (f.label ?? f.name) : fieldSort.key === "type" ? f.type : (isForm ? f.internal : f.localized) ? "1" : "0";
    const dir = fieldSort.dir === "asc" ? 1 : -1;
    return [...fields].sort((a, b) => val(a).localeCompare(val(b)) * dir);
  }, [fields, fieldSort]);
  // manual order is the definition's order — dragging is off while a column sort is only a view
  const reorder = useRowReorder({ items: viewFields, keyOf: fieldKey, onReorder: saveDefinition, disabled: fieldSort !== null });
  const sortArrow = (key: string) =>
    fieldSort?.key === key ? (fieldSort.dir === "asc" ? " ▲" : " ▼") : "";

  /** Column resize — px overrides over the default grid template, applied via a CSS var */
  const FT_DEFAULT_COLS = ["3.4rem", "minmax(24rem, 1.2fr)", "10rem", "1fr", "10rem", "4rem"];
  const [ftColPx, setFtColPx] = useState<Record<number, number>>({});
  const ftCols = FT_DEFAULT_COLS.map((d, i) => (ftColPx[i] ? `${ftColPx[i]}px` : d)).join(" ");
  const startFtResize = (e: React.PointerEvent, col: number) => {
    e.preventDefault();
    e.stopPropagation();
    const cell = (e.target as HTMLElement).parentElement;
    if (!cell) return;
    const startX = e.clientX;
    const startWidth = cell.getBoundingClientRect().width;
    const onMove = (ev: PointerEvent) => {
      const w = Math.max(70, startWidth + (ev.clientX - startX));
      setFtColPx((prev) => ({ ...prev, [col]: w }));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const saveField = (def: FieldDef, isNew: boolean, renamedFrom?: string) => {
    saveDefinition(
      isNew ? [...fields, def] : fields.map((f) => (f.name === (renamedFrom ?? def.name) ? def : f)),
      renamedFrom ? { [renamedFrom]: def.name } : undefined,
    );
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="row-gap">
            <InlineName
              label="Content type name"
              name={contentType.name}
              onSave={async (name) => {
                setError(null);
                try { await update.mutateAsync({ name }); }
                catch (e) { setError([e instanceof ApiError ? e.message : "Rename failed"]); }
              }}
            />
            <span className="chip chip-sm">
              {isForm ? "Record Type" : contentType.kind === "collection" ? "Collection Type" : "Single Type"}
            </span>
            {/* 79-IMPL — its published entries are read only with a delivery token */}
            {!isForm && tokenRequired && (
              <span className="chip chip-sm chip-locked" title="Published entries of this type are served only to requests with a delivery token">
                <IconLock size="1.2rem" /> Token required
              </span>
            )}
            {/* navigation folder (38-IMPL) — saves on change through the same PUT. Form types are not filed. */}
            {!isForm && <TypeFolderSelect
              className="type-folder-select"
              kind={contentType.kind}
              value={contentType.folder}
              disabled={update.isPending}
              onChange={(folder) => {
                setError(null);
                update.mutate({ folder }, { onError: (e) => setError([e instanceof ApiError ? e.message : "Move failed"]) });
              }}
            />}
          </div>
          <span className="type-sub">
            {contentType.uid} · {fields.length} fields · {isForm ? (systemWritten ? "Written by the system · never published" : "Records are never published") : <>Draft &amp; Publish on</>}
          </span>
        </div>
        <div className="row-gap">
          <button className="btn btn-primary" onClick={() => setModal({ kind: "pick" })}>
            <IconPlus size="1.5rem" /> Add field
          </button>
        </div>
      </div>

      <div className="tabs">
        {((isForm
          // a record type the system writes (a site's members, their sign-ins) takes no submissions: no Form tab
          ? (systemWritten ? [["fields", "Field"]] : [["fields", "Field"], ["form", "Form"]])
          : [
              ["fields", "Field"],
              ["semantic", "Predicate · schema.org"],
              ["seo", "SEO"],
              ["markup", "Markup"],
            ]) as Array<[Tab, string]>).map(([key, label]) => (
          <button key={key} className={tab === key ? "tab active" : "tab"} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="form-error"><ul>{error.map((i) => <li key={i}>{i}</li>)}</ul></div>
      )}

      {tab === "fields" && (
        <>
          <div className="field-table" style={{ "--ft-cols": ftCols } as React.CSSProperties}>
            <div className="field-table-head">
              <div />
              <div className="head-sortable ft-h" onClick={() => cycleFieldSort("name")}>
                Field{sortArrow("name")}
                <span className="dt-resizer" onPointerDown={(e) => startFtResize(e, 1)}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="head-sortable ft-h" onClick={() => cycleFieldSort("type")}>
                Type{sortArrow("type")}
                <span className="dt-resizer" onPointerDown={(e) => startFtResize(e, 2)}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="ft-h">
                Rules
                <span className="dt-resizer" onPointerDown={(e) => startFtResize(e, 3)}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div
                className="head-sortable ft-h"
                title={isForm
                  ? "Filled in by the people handling submissions — a visitor cannot set it"
                  : "Separate value per locale — also the default selection for Translate with AI"}
                onClick={() => cycleFieldSort("localized")}
              >
                {isForm ? "Internal" : "Localizable"}{sortArrow("localized")}
                <span className="dt-resizer" onPointerDown={(e) => startFtResize(e, 4)}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div />
            </div>
            {reorder.items.map((f) => (
              <div key={f.name} {...reorder.rowProps(f.name)}>
              <div className="field-table-row" onClick={() => setModal({ kind: "edit", field: f })}>
                <span className={fieldSort ? "field-drag off" : "field-drag"} {...reorder.handleProps(f.name)}
                  title={fieldSort ? "Clear the column sort to reorder" : "Drag to reorder"}><GripIcon /></span>
                <div className="field-ident">
                  {f.type === FieldType.DynamicZone && (
                    <button
                      className={openZones.has(f.name) ? "zone-caret open" : "zone-caret"}
                      title="Show allowed components"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenZones((s) => {
                          const next = new Set(s);
                          if (next.has(f.name)) next.delete(f.name);
                          else next.add(f.name);
                          return next;
                        });
                      }}
                    >
                      <svg width="1.1rem" height="1.1rem" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6">
                        <path d="M4.4 2.4 8 6l-3.6 3.6" />
                      </svg>
                    </button>
                  )}
                  <FieldTypeTile type={f.type} />
                  <span className="field-name">{f.label ?? f.name}</span>
                  <code className="field-key">{f.name}</code>
                </div>
                <div className="field-type-cell"><code>{f.type}</code></div>
                <div className="field-rule">
                  {[
                    isForm && f.internal && "internal",
                    f.required && "required",
                    f.type === FieldType.Text && typeof f.format === "string" && f.format,
                    f.type === FieldType.Enum && f.multiple && "several",
                    (f as { unique?: boolean }).unique && "unique",
                    f.type === FieldType.Text &&
                      (f as { maxLength?: number }).maxLength !== undefined &&
                      `max ${(f as { maxLength?: number }).maxLength}`,
                    f.type === FieldType.Relation && `→ ${f.target}${f.predicate ? ` · ${f.predicate}` : ""}`,
                    f.type === FieldType.Taxonomy && `⊢ ${f.taxonomy}${f.multiple ? " · multiple" : ""}${f.depth ? ` · depth ${f.depth}` : ""}`,
                    f.type === FieldType.Media && f.multiple && `multiple · min ${f.min ?? 1}`,
                    f.type === FieldType.Enum && `${((f.options as string[]) ?? []).length} options`,
                    f.type === FieldType.DynamicZone &&
                      ((f.components as string[]) ?? []).length > 0 &&
                      `${(f.components as string[]).length} components`,
                    f.type === FieldType.VariantAxis &&
                      ((f.axes as Array<{ name: string }>) ?? []).map((a) => a.name).join(" · "),
                  ].filter(Boolean).join(" · ")}
                  {f.type === FieldType.DynamicZone &&
                    ((f.components as string[]) ?? []).length === 0 && (
                      <span className="rule-warn">inactive — no allowed components</span>
                    )}
                </div>
                <div className="field-localize" onClick={(e) => e.stopPropagation()}>
                  {isForm ? (
                    <button
                      type="button"
                      className={f.internal ? "switch on" : "switch"}
                      role="switch"
                      aria-checked={f.internal === true}
                      aria-label={`Internal — ${f.label ?? f.name}`}
                      title="Filled in by the people handling submissions — a visitor cannot set it"
                      onClick={() => saveField({ ...f, internal: f.internal ? undefined : true } as FieldDef, false)}
                    >
                      <span className="switch-knob" />
                    </button>
                  ) : (
                  <button
                    type="button"
                    className={f.localized ? "switch on" : "switch"}
                    role="switch"
                    aria-checked={f.localized === true}
                    aria-label={`Localizable — ${f.label ?? f.name}`}
                    title="Separate value per locale · default selection for Translate with AI"
                    onClick={() =>
                      saveField(
                        { ...f, localized: f.localized ? undefined : true } as FieldDef,
                        false,
                      )
                    }
                  >
                    <span className="switch-knob" />
                  </button>
                  )}
                </div>
                <button
                  className="btn btn-ghost btn-icon field-del"
                  title="Delete field"
                  onClick={(e) => {
                    e.stopPropagation();
                    setModal({ kind: "delete", name: f.name });
                  }}
                >
                  <IconTrash size="1.4rem" />
                </button>
              </div>
              {f.type === FieldType.DynamicZone && openZones.has(f.name) && (
                <ZonePanel
                  zoneField={f}
                  onSaveZone={(componentUids) =>
                    saveDefinition(
                      fields.map((x) =>
                        x.name === f.name ? { ...x, components: componentUids } : x,
                      ),
                    )
                  }
                />
              )}
              </div>
            ))}
            {fields.length === 0 && (
              <div className="field-table-row"><span /><span className="muted">No fields.</span></div>
            )}
          </div>
          <div className="row-gap" style={{ marginTop: "var(--space-4)" }}>
            <label className="field-inline">
              <span>Display field</span>
              <select
                value={contentType.definition.displayField ?? ""}
                onChange={(e) =>
                  update.mutate({
                    definition: {
                      ...contentType.definition,
                      displayField: e.target.value || undefined,
                    },
                  })
                }
              >
                <option value="">(None)</option>
                {fields.map((f) => (
                  <option key={f.name} value={f.name}>{f.label ?? f.name}</option>
                ))}
              </select>
            </label>
          </div>
          {/* 79-IMPL — who may read this type's published entries on /delivery */}
          {!isForm && (
            <div className="row-gap" style={{ marginTop: "var(--space-3)" }}>
              <label className="field-inline">
                <span>Delivery access</span>
                <select
                  value={ownAccess ?? ""}
                  disabled={update.isPending}
                  onChange={async (e) => {
                    const next = e.target.value as "" | "public" | "token";
                    // opening a protected type to everyone is the direction that cannot be taken back once read
                    if (tokenRequired && (next === "public" || (next === "" && !workspaceTokenRequired))) {
                      const ok = await confirmDialog(
                        `Make '${contentType.name}' public? Anyone can then read its published entries without a token.`,
                        { confirmLabel: "Make public", danger: true },
                      );
                      if (!ok) return;
                    }
                    setError(null);
                    // options merge key by key on the server: an empty object is "follows the workspace".
                    // `listed` belongs to a protected type — it goes along while the type stays protected
                    const staysProtected = next === "token" || (next === "" && workspaceTokenRequired);
                    update.mutate(
                      { options: { delivery: { ...(next ? { access: next } : {}), ...(listed && staysProtected ? { listed: true } : {}) } } },
                      { onError: (err) => setError([err instanceof ApiError ? err.message : "Could not change the delivery access"]) },
                    );
                  }}
                >
                  <option value="">Follows the workspace ({workspaceTokenRequired ? "token required" : "public"})</option>
                  <option value="token">Token required</option>
                  <option value="public">Public</option>
                </select>
              </label>
              <span className="widget-hint">
                Token required: /delivery serves this type only to requests with a delivery token (a site&apos;s server) — for members-only or internal content.
              </span>
            </div>
          )}
          {/* a protected type whose pages are public on the site — crawlers are still told the pages exist */}
          {!isForm && tokenRequired && (
            <div className="row-gap" style={{ marginTop: "var(--space-2)" }}>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={listed}
                  disabled={update.isPending}
                  onChange={(e) => {
                    setError(null);
                    update.mutate(
                      { options: { delivery: { ...(ownAccess ? { access: ownAccess } : {}), ...(e.target.checked ? { listed: true } : {}) } } },
                      { onError: (err) => setError([err instanceof ApiError ? err.message : "Could not change the setting"]) },
                    );
                  }}
                />
                <span>List its pages in sitemap.xml and llms.txt</span>
              </label>
              <span className="widget-hint">
                For pages your site shows to everyone: search engines and AI are given each page&apos;s address, title and description. The entries still need a token.
              </span>
            </div>
          )}
          {/* Edition slot — chatbot knowledge exclusion (renders nothing in OSS) */}
          {!isForm && adminEe?.ChatbotTypeToggle && (
            <adminEe.ChatbotTypeToggle contentType={contentType} />
          )}
          <div className="row-gap" style={{ marginTop: "var(--space-5)" }}>
            {contentType.kind === ContentTypeKind.Collection && (
              <button
                className="btn" disabled={toForm.isPending}
                title="For a type that has been receiving what visitors send (a lead form)"
                onClick={async () => {
                  setError(null);
                  const ok = await confirmDialog(
                    `Turn '${contentType.name}' into a record type? Its entries can then never be published or read publicly, and access tokens need the Forms access to reach them. This cannot be undone.`,
                    { confirmLabel: "Turn into a record type", danger: true },
                  );
                  if (!ok) return;
                  toForm.mutate(undefined, {
                    onError: (e) => {
                      const issues = e instanceof ApiError ? ((e.details as { issues?: string[] } | null)?.issues ?? []) : [];
                      setError(issues.length > 0 ? [`${contentType.name} cannot become a record type as it is:`, ...issues] : [e instanceof ApiError ? e.message : "Could not convert"]);
                    },
                  });
                }}
              >
                Turn into a record type…
              </button>
            )}
            <button className="btn-danger-outline" onClick={() => setDeleteTypeOpen(true)}>
              Delete this type
            </button>
          </div>
        </>
      )}

      {tab === "form" && isForm && !systemWritten && (
        <FormSettingsTab contentType={contentType} saving={update.isPending} onSave={(form) => update.mutateAsync({ options: { form } })} />
      )}

      {tab === "semantic" && (
        <SchemaOrgTab contentType={contentType} onSave={(patch) => update.mutate(patch)} />
      )}

      {tab === "seo" && (
        <SeoTab contentType={contentType} onSave={(patch) => update.mutate(patch)} />
      )}

      {tab === "markup" && (
        <>
          {/* key: the editor holds per-type state (sources, `loaded`, preview entry) — switching types in the
              sidebar must remount it, or type A's liquid/css and entry stay on screen under type B (hand-off-01 §1) */}
          <TemplateEditor key={contentType.uid} typeUid={contentType.uid} mode="embedded" />
          <p className="widget-hint" style={{ marginTop: "var(--space-2)" }}>
            Fullscreen lifts the editor over the shell — unsaved edits are kept.{" "}
            <Link to={`/templates/${contentType.uid}`}>Open in its own page</Link> for a
            deep link.
          </p>
        </>
      )}

      {modal.kind === "pick" && (
        <AddFieldModal
          typeName={contentType.name}
          excludeTypes={isForm ? Object.values(FieldType).filter((ft) => !(FORM_FIELD_TYPES as readonly string[]).includes(ft)) : undefined}
          onClose={() => setModal({ kind: "none" })}
          onPick={(type) => setModal({ kind: "new", type })}
        />
      )}

      {(modal.kind === "new" || modal.kind === "edit") && (
        <FieldEditModal
          initial={modal.kind === "edit" ? modal.field : null}
          newType={modal.kind === "new" ? modal.type : undefined}
          initialTab={modal.kind === "edit" ? modal.tab : undefined}
          typeUid={contentType.uid}
          typeFields={fields}
          components={components ?? []}
          isForm={isForm}
          // a relation never points at a form type (76-IMPL)
          typeUids={(types ?? []).filter((t) => t.kind !== ContentTypeKind.Form).map((t) => t.uid)}
          onClose={() => setModal({ kind: "none" })}
          onDelete={
            modal.kind === "edit"
              ? (name) => setModal({ kind: "delete", name })
              : undefined
          }
          onSave={(def, renamedFrom) => {
            saveField(def, modal.kind === "new", renamedFrom);
            setModal({ kind: "none" });
          }}
          onAddAnother={(def, renamedFrom) => {
            saveField(def, modal.kind === "new", renamedFrom);
            setModal({ kind: "pick" });
          }}
        />
      )}

      {modal.kind === "delete" && (
        <DeleteFieldModal
          fieldName={modal.name}
          onCancel={() => setModal({ kind: "none" })}
          onConfirm={() => {
            saveDefinition(fields.filter((x) => x.name !== modal.name));
            setModal({ kind: "none" });
          }}
        />
      )}

      {deleteTypeOpen && (
        <div className="fm-backdrop" onClick={() => setDeleteTypeOpen(false)}>
          <div
            className="fm-confirm" onClick={(e) => e.stopPropagation()}
            role="alertdialog" aria-label={`Delete ${contentType.name}`}
          >
            <div className="fm-confirm-head">
              <span className="fm-confirm-icon"><IconTrash size="1.5rem" /></span>
              <div className="fm-confirm-title">Delete {contentType.name}?</div>
            </div>
            <div className="fm-confirm-body">
              This removes the type and everything under it —{" "}
              <strong>{entryTotal} entr{entryTotal === 1 ? "y" : "ies"}</strong> in every locale,
              their version history and templates. This cannot be undone.
            </div>
            <div className="fm-confirm-note">
              MCP tools for this type disappear on the agents' next tool refresh.
            </div>
            <div className="fm-confirm-foot">
              <button className="btn dialog-cancel" onClick={() => setDeleteTypeOpen(false)}>Cancel</button>
              <button
                className="btn-danger-solid" disabled={deleteType.isPending}
                onClick={() =>
                  deleteType.mutate(undefined, {
                    onSuccess: () => navigate("/ctb"),
                    onError: (e) => {
                      setDeleteTypeOpen(false);
                      setError([e instanceof ApiError ? e.message : "Delete failed"]);
                    },
                  })
                }
              >
                Delete type
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
