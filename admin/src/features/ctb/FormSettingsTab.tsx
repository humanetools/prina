/**
 * A form type's Form tab (76-IMPL) — whether it takes submissions, from where, and what to paste into a site.
 * A new form type is closed: creating the type does not open an address anyone can post to.
 */
import { useState } from "react";
import { ApiError, getWorkspaceSlug } from "../../api/client";
import type { ContentType, FieldDef } from "../../api/types";

interface FormSettings {
  enabled?: boolean;
  allowedOrigins?: string[];
  redirectUrl?: string | null;
  dailyLimit?: number;
  /** a demo site's form: answers but keeps nothing (template gallery) */
  demo?: boolean;
}

const DEFAULT_DAILY_LIMIT = 500;
const codeBox: React.CSSProperties = {
  display: "block", whiteSpace: "pre", overflowX: "auto", padding: "1.2rem 1.4rem", fontSize: "1.2rem", lineHeight: 1.6,
  background: "var(--surface-2)", border: "0.1rem solid var(--border)", borderRadius: "var(--radius-sm)",
};

/** Text placed into the snippet's markup — a label or an option may hold a character HTML reads as its own */
const h = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The input an HTML form would use for a field — the snippet is a starting point, the site styles it */
function inputFor(f: FieldDef): string {
  const req = f.required ? " required" : "";
  const label = h(String(f.label ?? f.name));
  if (f.type === "enum") {
    const options = ((f.options as string[]) ?? []).map(h);
    if (f.multiple) {
      return `  <fieldset>\n    <legend>${label}</legend>\n${options.map((o) => `    <label><input type="checkbox" name="${f.name}" value="${o}"> ${o}</label>`).join("\n")}\n  </fieldset>`;
    }
    return `  <label>${label}\n    <select name="${f.name}"${req}>\n      <option value=""></option>\n${options.map((o) => `      <option>${o}</option>`).join("\n")}\n    </select>\n  </label>`;
  }
  if (f.type === "boolean") return `  <label><input type="checkbox" name="${f.name}"${req}> ${label}</label>`;
  if (f.type === "text" && f.multiline) return `  <label>${label}\n    <textarea name="${f.name}"${req}></textarea>\n  </label>`;
  const type =
    f.type === "number" ? "number" : f.type === "date" ? (f.withTime ? "datetime-local" : "date") : typeof f.format === "string" ? f.format : "text";
  return `  <label>${label}\n    <input type="${type}" name="${f.name}"${req}>\n  </label>`;
}

export function FormSettingsTab({ contentType, saving, onSave }: {
  contentType: ContentType;
  saving: boolean;
  onSave(form: FormSettings): Promise<unknown>;
}) {
  const stored = ((contentType.options as { form?: FormSettings } | undefined)?.form ?? {}) as FormSettings;
  const [origins, setOrigins] = useState((stored.allowedOrigins ?? []).join("\n"));
  const [redirectUrl, setRedirectUrl] = useState(stored.redirectUrl ?? "");
  const [dailyLimit, setDailyLimit] = useState(String(stored.dailyLimit ?? DEFAULT_DAILY_LIMIT));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const enabled = stored.enabled === true;
  const demo = stored.demo === true;

  /** Everything is saved together — the form's settings are one object on the type */
  const save = async (patch: Partial<FormSettings>, done: string) => {
    setMsg(null);
    const limit = Number(dailyLimit);
    try {
      await onSave({
        enabled,
        ...(demo ? { demo } : {}),
        allowedOrigins: origins.split(/\s+/).map((s) => s.trim()).filter(Boolean),
        redirectUrl: redirectUrl.trim() || null,
        ...(Number.isInteger(limit) && limit > 0 ? { dailyLimit: limit } : {}),
        ...patch,
      });
      setMsg({ ok: true, text: done });
    } catch (e) {
      const issues = e instanceof ApiError ? ((e.details as { issues?: string[] } | null)?.issues ?? []) : [];
      setMsg({ ok: false, text: issues[0] ?? (e instanceof ApiError ? e.message : "Could not save") });
    }
  };

  const ws = getWorkspaceSlug();
  const address = `${window.location.origin}/delivery/forms/${contentType.uid}${ws && ws !== "default" ? `?ws=${ws}` : ""}`;
  const visitorFields = contentType.definition.fields.filter((f) => f.internal !== true);
  const html =
    `<form action="${address}" method="post">\n${visitorFields.map(inputFor).join("\n")}\n` +
    `  <!-- people leave this empty; a submission that fills it in is dropped -->\n` +
    `  <input type="text" name="_gotcha" tabindex="-1" autocomplete="off" hidden>\n  <button>Send</button>\n</form>`;
  const sample = Object.fromEntries(visitorFields.map((f) => [f.name, f.type === "number" ? 1 : f.type === "boolean" ? true : f.type === "enum" && f.multiple ? [] : ""]));
  const js =
    `const res = await fetch("${address}", {\n  method: "POST",\n  headers: { "content-type": "application/json" },\n` +
    `  body: JSON.stringify(${JSON.stringify(sample, null, 2).replace(/\n/g, "\n  ")}),\n});\n` +
    `if (res.status === 201) { /* sent */ }\n` +
    `else if (res.status === 422) { const { error } = await res.json(); /* error.details.fields: { name: "what is wrong" } */ }`;
  const copy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(key);
    window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600);
  };

  return (
    <div className="form-tab">
      {msg && (msg.ok
        ? <p className="muted" role="status" style={{ margin: "0 0 var(--space-3)" }}>{msg.text}</p>
        : <div className="form-error" role="alert">{msg.text}</div>)}

      <section className="settings-card">
        <div className="panel-comp-head">
          <span className="panel-title">
            Accept submissions{" "}
            {enabled ? <span className="pill pill-published">On</span> : <span className="pill pill-draft">Off</span>}
          </span>
          <button
            type="button" role="switch" aria-checked={enabled} aria-label="Accept submissions"
            className={enabled ? "switch on" : "switch"} disabled={saving}
            onClick={() => void save({ enabled: !enabled }, enabled ? "The form is closed" : "The form is open")}
          >
            <span className="switch-knob" />
          </button>
        </div>
        <p className="widget-hint">
          {enabled
            ? "Anyone can send this form at the address below. What they send is stored here and nowhere public."
            : "Closed: the address answers as if the form did not exist."}
        </p>
        <label className="row-gap" style={{ alignItems: "center", margin: "0 0 var(--space-3)", cursor: "pointer" }}>
          <input
            type="checkbox" checked={demo} disabled={saving}
            onChange={() => void save({ demo: !demo }, demo ? "Submissions are kept again" : "Demo: submissions are answered but not kept")}
          />
          <span>Demo site — answer the sender but keep nothing</span>
        </label>
        <div className="row-gap" style={{ alignItems: "center" }}>
          <code style={{ ...codeBox, flex: 1, minWidth: 0, whiteSpace: "nowrap", padding: "0.8rem 1rem" }}>{address}</code>
          <button type="button" className="btn" onClick={() => copy("address", address)}>{copied === "address" ? "Copied" : "Copy"}</button>
        </div>
      </section>

      <section className="settings-card">
        <div className="panel-comp-head"><span className="panel-title">Where it may be sent from</span></div>
        <div className="form-fields narrow">
          <label className="field">
            <span>Other sites (one address per line)</span>
            <textarea rows={3} value={origins} placeholder="https://www.example.com" onChange={(e) => setOrigins(e.target.value)} />
            <small className="widget-hint">
              This project's own address and its site address (Settings › SEO) are always allowed. A page on any other
              site is refused unless its address is listed here.
            </small>
          </label>
          <label className="field">
            <span>After sending, go to (plain HTML forms)</span>
            <input value={redirectUrl} placeholder="https://www.example.com/thanks" onChange={(e) => setRedirectUrl(e.target.value)} />
            <small className="widget-hint">Empty: a short "Thank you" page. A form sent with JavaScript gets an answer instead and stays where it is.</small>
          </label>
          <label className="field">
            <span>Submissions per day</span>
            <input type="number" min={1} max={100000} value={dailyLimit} onChange={(e) => setDailyLimit(e.target.value)} style={{ maxWidth: "16rem" }} />
            <small className="widget-hint">The form stops taking more for the rest of the day once it has this many.</small>
          </label>
        </div>
        <div className="row-gap" style={{ marginTop: "var(--space-4)" }}>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save({}, "Saved")}>Save</button>
        </div>
      </section>

      <section className="settings-card">
        <div className="panel-comp-head">
          <span className="panel-title">Put it on a site</span>
        </div>
        <p className="widget-hint">
          A starting point built from this type's fields — the site styles it. Internal fields are not part of the form.
        </p>
        <div className="row-gap" style={{ justifyContent: "space-between", alignItems: "center", marginTop: "var(--space-3)" }}>
          <strong style={{ fontSize: "1.25rem" }}>HTML form</strong>
          <button type="button" className="btn btn-sm" onClick={() => copy("html", html)}>{copied === "html" ? "Copied" : "Copy"}</button>
        </div>
        <code style={codeBox}>{html}</code>
        <div className="row-gap" style={{ justifyContent: "space-between", alignItems: "center", marginTop: "var(--space-4)" }}>
          <strong style={{ fontSize: "1.25rem" }}>JavaScript</strong>
          <button type="button" className="btn btn-sm" onClick={() => copy("js", js)}>{copied === "js" ? "Copied" : "Copy"}</button>
        </div>
        <code style={codeBox}>{js}</code>
      </section>
    </div>
  );
}
