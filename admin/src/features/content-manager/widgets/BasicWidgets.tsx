/** Primitive type widgets: text/number/boolean/date/enum/json/media (schema-driven form, P4) */
import { useEffect, useState } from "react";
import { useOutsideChange } from "../../../hooks/useOutsideChange";
import type { FieldDef } from "../../../api/types";

export interface WidgetProps {
  field: FieldDef;
  value: unknown;
  onChange(value: unknown): void;
  /** For displaying values a variant child inherits */
  inherited?: boolean;
  /** Entry being edited (to exclude itself from self-relation candidates) */
  self?: { id: string; documentId: string | null };
}

/** A text field's `format` (76-IMPL) → the input that fits it. The server checks the value; this is the keyboard and the hint */
const TEXT_FORMATS: Record<string, { type: string; placeholder: string } | undefined> = {
  email: { type: "email", placeholder: "name@example.com" },
  url: { type: "url", placeholder: "https://" },
  tel: { type: "tel", placeholder: "+82 10 1234 5678" },
};

export function TextWidget({ field, value, onChange }: WidgetProps) {
  const v = (value as string) ?? "";
  const max = typeof field.maxLength === "number" ? field.maxLength : null;
  // counted the way the server counts (code points — an emoji is one)
  const length = [...v].length;
  const format = TEXT_FORMATS[field.format as string];
  const input = field.multiline ? (
    <textarea rows={4} value={v} onChange={(e) => onChange(e.target.value || null)} />
  ) : (
    <input
      value={v} type={format?.type ?? "text"} placeholder={format?.placeholder}
      onChange={(e) => onChange(e.target.value || null)}
    />
  );
  if (max === null) return input;
  return (
    <>
      {input}
      <div className={length > max ? "char-count over" : "char-count"} aria-live="polite">
        {length} / {max}{length > max ? ` — ${length - max} over the limit` : ""}
      </div>
    </>
  );
}

export function UidWidget({ field, value, onChange }: WidgetProps) {
  const v = (value as string) ?? "";
  const source = field.targetField as string | undefined;
  return (
    <>
      <input
        value={v} className="mono"
        placeholder={source ? `Auto-generated from '${source}' when left empty` : "my-page"}
        onChange={(e) => onChange(e.target.value || null)}
      />
      <p className="widget-hint">Unique — lowercase letters, digits, - and _ only.</p>
    </>
  );
}

export function NumberWidget({ value, onChange }: WidgetProps) {
  return (
    <input
      type="number"
      value={value === null || value === undefined ? "" : String(value)}
      onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
    />
  );
}

export function BooleanWidget({ value, onChange }: WidgetProps) {
  return (
    <div className="bool-row">
      <div className="bool-seg" role="radiogroup">
        <button
          type="button" role="radio" aria-checked={value === false}
          className={value === false ? "on false" : ""}
          onClick={() => onChange(false)}
        >
          FALSE
        </button>
        <button
          type="button" role="radio" aria-checked={value === true}
          className={value === true ? "on true" : ""}
          onClick={() => onChange(true)}
        >
          TRUE
        </button>
      </div>
      {value !== null && value !== undefined && (
        <button type="button" className="link-btn" onClick={() => onChange(null)}>
          Clear
        </button>
      )}
    </div>
  );
}

export function DateWidget({ field, value, onChange }: WidgetProps) {
  return (
    <input
      type={field.withTime ? "datetime-local" : "date"}
      value={(value as string) ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
    />
  );
}

export function EnumWidget({ field, value, onChange }: WidgetProps) {
  const options = (field.options as string[]) ?? [];
  if (field.multiple === true) {
    // The value is a list of options, kept in the order the field defines them
    const chosen = new Set(Array.isArray(value) ? (value as string[]) : []);
    const toggle = (o: string) => {
      const next = options.filter((x) => (x === o ? !chosen.has(o) : chosen.has(x)));
      onChange(next.length > 0 ? next : null);
    };
    return (
      <div className="enum-checks" role="group">
        {options.map((o) => (
          <label key={o} className="check-row">
            <input type="checkbox" checked={chosen.has(o)} onChange={() => toggle(o)} />
            <span>{o}</span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <select value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">Select…</option>
      {options.map((o) => (
        <option key={o} value={o}>{o}</option>
      ))}
    </select>
  );
}

export function JsonWidget({ value, onChange }: WidgetProps) {
  const [invalid, setInvalid] = useState(false);
  const { epoch, own } = useOutsideChange(value);
  useEffect(() => setInvalid(false), [epoch]);
  const change = (next: unknown) => { own(next); onChange(next); };
  return (
    <>
      <textarea
        key={epoch}
        className={invalid ? "code-area json-area invalid" : "code-area json-area"}
        spellCheck={false}
        defaultValue={value === null || value === undefined ? "" : JSON.stringify(value, null, 2)}
        onBlur={(e) => {
          const text = e.target.value.trim();
          if (!text) { setInvalid(false); return change(null); }
          try {
            change(JSON.parse(text));
            setInvalid(false);
          } catch {
            setInvalid(true); // Value not applied — previous value kept until fixed
          }
        }}
      />
      {invalid && <p className="widget-hint" style={{ color: "var(--danger)" }}>Invalid JSON — the value is not applied until fixed.</p>}
    </>
  );
}

