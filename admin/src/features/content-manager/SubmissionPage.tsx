/**
 * One submission (76-IMPL F3) — a page to read, not a form to fill in.
 *
 * What the visitor sent is shown as text: label and value, long text with its line breaks, an address
 * or a phone number as something to press. It becomes editable only after "Edit" — it can be corrected,
 * but reading is the default. The fields of the people handling it (status, a note) are changed right here.
 * There is nothing to publish, schedule, translate or score.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IconArrowLeft, IconPencil, IconTrash } from "@tabler/icons-react";
import { api, ApiError } from "../../api/client";
import { FieldType, type ContentType, type FieldDef } from "../../api/types";
import { useEntry, useInvalidatingMutation } from "../../hooks/queries";
import { SectionLayout } from "../../layout/SectionLayout";
import { confirmDialog } from "../../components/common/ConfirmDialog";
import { BooleanWidget, DateWidget, EnumWidget, NumberWidget, TextWidget, type WidgetProps } from "./widgets/BasicWidgets";
import { effectiveDisplayField, formatDate } from "./format";
import { TypeNav } from "./TypeNav";

type Values = Record<string, unknown>;

const WIDGETS: Record<string, (p: WidgetProps) => JSX.Element | null> = {
  [FieldType.Text]: TextWidget,
  [FieldType.Number]: NumberWidget,
  [FieldType.Boolean]: BooleanWidget,
  [FieldType.Date]: DateWidget,
  [FieldType.Enum]: EnumWidget,
};
const labelOf = (f: FieldDef): string => String(f.label ?? f.name);
const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
/** Storing a submission touches it twice within a moment — "changed" means someone changed it afterwards */
const changedLater = (createdAt: string, updatedAt: string) => Date.parse(updatedAt) - Date.parse(createdAt) > 60_000;
/** Only http(s) addresses become links — the text came from a stranger */
const isWebAddress = (s: string) => /^https?:\/\//i.test(s);

/** A value as something to read */
export function ReadValue({ field, value }: { field: FieldDef; value: unknown }): JSX.Element {
  if (isEmpty(value)) return <span className="muted">—</span>;
  if (field.type === FieldType.Boolean) return <>{value === true ? "Yes" : "No"}</>;
  if (field.type === FieldType.Enum) {
    const list = Array.isArray(value) ? value : [value];
    return <span className="chip-row">{list.map((v) => <span key={String(v)} className="chip chip-sm">{String(v)}</span>)}</span>;
  }
  if (field.type === FieldType.Date) return <>{field.withTime ? formatDate(String(value)) : String(value)}</>;
  const text = String(value);
  if (field.type === FieldType.Text) {
    if (field.format === "email") return <a href={`mailto:${text}`}>{text}</a>;
    if (field.format === "tel") return <a href={`tel:${text.replace(/[^+\d]/g, "")}`}>{text}</a>;
    if (field.format === "url" && isWebAddress(text)) return <a href={text} target="_blank" rel="noopener noreferrer nofollow">{text}</a>;
    if (field.multiline) return <span className="sub-long">{text}</span>;
  }
  return <>{text}</>;
}

function EditField({ field, value, onChange }: { field: FieldDef; value: unknown; onChange(v: unknown): void }) {
  const Widget = WIDGETS[field.type];
  if (!Widget) return null;
  return (
    <div className="field">
      <span>
        {labelOf(field)}
        {field.required && <em className="req" aria-label="required"> *</em>}
      </span>
      <Widget field={field} value={value} onChange={onChange} />
    </div>
  );
}

export function SubmissionPage({ contentType, id }: { contentType: ContentType; id?: string }) {
  const navigate = useNavigate();
  const typeUid = contentType.uid;
  const creating = !id;
  const fields = contentType.definition.fields;
  const visitor = fields.filter((f) => f.internal !== true);
  const internal = fields.filter((f) => f.internal === true);
  /** A record type the system writes (81-IMPL: a site's members, their sign-ins) — its entries are records, not submissions */
  const systemWritten = (contentType.options as { form?: { closed?: boolean } } | undefined)?.form?.closed === true;
  const noun = systemWritten ? "record" : "submission";

  const { data, isLoading, error: loadError } = useEntry(typeUid, id);
  const entry = data?.entry;
  const stored: Values = entry?.values ?? {};

  /** `editing` = the visitor's values are open for correction (always, when adding one by hand) */
  const [editing, setEditing] = useState(creating);
  const [draft, setDraft] = useState<Values>({});
  const [handling, setHandling] = useState<Values>({});
  const [error, setError] = useState<string[] | null>(null);
  // a different submission, or the same one reloaded after a save: start from what is stored
  useEffect(() => {
    setDraft({});
    setHandling({});
    setError(null);
    setEditing(creating);
  }, [id, entry?.updatedAt, creating]);

  const save = useInvalidatingMutation(
    (values: Values) =>
      creating
        ? api<{ entry: { id: string } }>(`/api/content/${typeUid}`, { method: "POST", body: { values } })
        : api<{ entry: { id: string } }>(`/api/content/${typeUid}/${id}`, { method: "PUT", body: { values } }),
    [["entries", typeUid], ["entry", typeUid, id ?? ""], ["content-types"]],
  );
  const remove = useInvalidatingMutation(
    () => api(`/api/content/${typeUid}/${id}`, { method: "DELETE" }),
    [["entries", typeUid], ["content-types"]],
  );
  const fail = (e: unknown) => {
    const issues = e instanceof ApiError ? ((e.details as { issues?: string[] } | null)?.issues ?? []) : [];
    setError(issues.length > 0 ? issues : [e instanceof ApiError ? e.message : "Could not save"]);
  };
  const run = (values: Values, then?: (r: { entry: { id: string } }) => void) => {
    setError(null);
    save.mutate(values, { onSuccess: then, onError: fail });
  };

  /** A choice among the handling fields (a status) is saved the moment it is made; text waits for Save */
  const setHandlingValue = (f: FieldDef, v: unknown) => {
    if (!creating && (f.type === FieldType.Enum || f.type === FieldType.Boolean)) run({ [f.name]: v });
    else setHandling((h) => ({ ...h, [f.name]: v }));
  };
  const handlingDirty = Object.keys(handling).length > 0;
  const draftDirty = Object.keys(draft).length > 0;

  const displayField = effectiveDisplayField(contentType.definition);
  const title = creating
    ? `New ${contentType.name} ${noun}`
    : (displayField && !isEmpty(stored[displayField]) ? String(stored[displayField]) : (systemWritten ? "Record" : "Submission"));

  const shell = (body: ReactNode) => (
    <SectionLayout resizeKey="cm" panelTitle="Content Manager" panel={<TypeNav />}>
      <div className="breadcrumb">
        <Link to={`/content/${typeUid}`} className="sub-back"><IconArrowLeft size="1.4rem" /> {contentType.name}</Link>
      </div>
      {body}
    </SectionLayout>
  );

  if (!creating && isLoading) return shell(<p className="muted">Loading…</p>);
  if (!creating && (loadError || !entry)) {
    return shell(<div className="empty-state"><p>This {noun} was not found — it may have been deleted.</p></div>);
  }

  return shell(
    <>
      <div className="page-head">
        <div>
          <h1 className="sub-title">{title}</h1>
          {!creating && entry && (
            <span className="muted">
              {systemWritten ? "Added" : "Received"} {formatDate(entry.createdAt)}
              {changedLater(entry.createdAt, entry.updatedAt) && <> · changed {formatDate(entry.updatedAt)}</>}
            </span>
          )}
        </div>
        {!creating && (
          <div className="row-gap">
            {!editing && (
              <button className="btn" onClick={() => setEditing(true)} title="Correct what was sent">
                <IconPencil size="1.5rem" /> Edit
              </button>
            )}
            <button
              className="btn btn-danger" disabled={remove.isPending}
              onClick={async () => {
                if (await confirmDialog(`Delete this ${noun}? This cannot be undone.`, { confirmLabel: "Delete", danger: true })) {
                  remove.mutate(undefined, { onSuccess: () => navigate(`/content/${typeUid}`), onError: fail });
                }
              }}
            >
              <IconTrash size="1.5rem" /> Delete
            </button>
          </div>
        )}
      </div>

      {error && <div className="form-error" role="alert"><ul>{error.map((i) => <li key={i}>{i}</li>)}</ul></div>}

      <div className="sub-layout">
        <section className="settings-card sub-sent" aria-label="What was sent">
          <div className="panel-comp-head">
            <span className="panel-title">{creating || systemWritten ? "Details" : "What was sent"}</span>
          </div>
          {editing ? (
            <>
              <div className="form-fields">
                {visitor.map((f) => (
                  <EditField key={f.name} field={f} value={f.name in draft ? draft[f.name] : stored[f.name] ?? null}
                    onChange={(v) => setDraft((d) => ({ ...d, [f.name]: v }))} />
                ))}
                {creating && internal.map((f) => (
                  <EditField key={f.name} field={f} value={f.name in handling ? handling[f.name] : null}
                    onChange={(v) => setHandling((h) => ({ ...h, [f.name]: v }))} />
                ))}
              </div>
              <div className="row-gap" style={{ marginTop: "var(--space-5)" }}>
                <button
                  className="btn btn-primary" disabled={save.isPending || (!creating && !draftDirty)}
                  onClick={() => run(creating ? { ...draft, ...handling } : draft, (r) => {
                    if (creating) navigate(`/content/${typeUid}/${r.entry.id}`, { replace: true });
                    else setEditing(false);
                  })}
                >
                  {creating ? "Add" : "Save changes"}
                </button>
                <button
                  className="btn"
                  onClick={() => { if (creating) navigate(`/content/${typeUid}`); else { setDraft({}); setEditing(false); setError(null); } }}
                >
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <dl className="sub-read">
              {visitor.map((f) => (
                <div className="sub-read-row" key={f.name}>
                  <dt>{labelOf(f)}</dt>
                  <dd><ReadValue field={f} value={stored[f.name]} /></dd>
                </div>
              ))}
              {visitor.length === 0 && <p className="muted">This form has no fields for visitors yet.</p>}
            </dl>
          )}
        </section>

        {!creating && internal.length > 0 && (
          <section className="settings-card sub-handling" aria-label="Handling">
            <div className="panel-comp-head">
              <span className="panel-title">{systemWritten ? "Set by you" : "Handling"}</span>
            </div>
            <div className="form-fields">
              {internal.map((f) => (
                <EditField key={f.name} field={f} value={f.name in handling ? handling[f.name] : stored[f.name] ?? null}
                  onChange={(v) => setHandlingValue(f, v)} />
              ))}
            </div>
            {handlingDirty && (
              <div className="row-gap" style={{ marginTop: "var(--space-4)" }}>
                <button className="btn btn-primary" disabled={save.isPending} onClick={() => run(handling)}>Save</button>
                <button className="btn" onClick={() => setHandling({})}>Cancel</button>
              </div>
            )}
            <p className="widget-hint" style={{ marginTop: "var(--space-4)" }}>
              Only people working here see and change these — the visitor never does.
            </p>
          </section>
        )}
      </div>
    </>,
  );
}
