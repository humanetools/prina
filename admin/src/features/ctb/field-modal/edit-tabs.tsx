/** Edit field tab bodies — Basic / Validation / Advanced (design EDIT FIELD modal) */
import { useState } from "react";
import { FieldType, type ComponentDef, type FieldDef } from "../../../api/types";
import { FieldTypeTile } from "../../../components/common/FieldTypeTile";

/** Field types whose text goes into an entry's search text unless switched off (JSON opts in instead) */
const SEARCH_TEXT_TYPES = new Set<string>([FieldType.Text, FieldType.Richtext, FieldType.Uid, FieldType.Enum, FieldType.Media]);
import { ReviewNote, Switch } from "./ui";
import { PredicateInput } from "../semantic/PredicateInput";
import { useContentOnlyTypes, useTaxonomies } from "../../../hooks/queries";
import { ComponentPickerModal } from "../ComponentPickerModal";
import { adminEe } from "../../../ee-loader";

export interface TabProps {
  def: FieldDef;
  set(k: string, v: unknown): void;
  isNew: boolean;
  /** previous name of an existing field whose name is being changed */
  renamedFrom?: string;
  typeUid: string;
  /** All fields of the type being edited (uid targetField candidates) */
  typeFields: FieldDef[];
  components: ComponentDef[];
  typeUids: string[];
  /** the field belongs to a form type (76-IMPL) */
  isForm?: boolean;
  onDelete?: () => void;
}

const numOrUndef = (s: string) => (s === "" ? undefined : Number(s));

function NumInput({
  label, value, placeholder, onChange,
}: { label: string; value: unknown; placeholder?: string; onChange(v: number | undefined): void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        className="mono" type="number" value={(value as number) ?? ""}
        placeholder={placeholder ?? "none"}
        onChange={(e) => onChange(numOrUndef(e.target.value))}
      />
    </label>
  );
}

/** Three ghost entry rows — LINKED from the top up to linkedCount (design relLeftRows/relRightRows) */
function RelEntryCard({
  label,
  linked,
  shortRow,
}: {
  label: string;
  linked: (i: number) => boolean;
  /** Row index that gets the short bar (the design's 62% bar) */
  shortRow: number;
}) {
  return (
    <div className="rel-ecard">
      <span className="rel-ecard-label">{label}</span>
      {[0, 1, 2].map((i) => (
        <span key={i} className={linked(i) ? "rel-erow on" : "rel-erow"}>
          <span className={i === shortRow ? "rel-erow-bar short" : "rel-erow-bar"} />
          {linked(i) && <b>LINKED</b>}
        </span>
      ))}
      <span className="rel-ehint">entries</span>
    </div>
  );
}

/**
 * Relation settings (design Prina New Field Modal — Target type list + Relation shape container).
 * Two axes folded into a single relationKind: count (one/many) × exclusivity (exclusive) → 4 kinds.
 */
function RelationNature({
  def,
  set,
  isNew,
  typeUid,
  typeUids,
}: {
  def: FieldDef;
  set(k: string, v: unknown): void;
  isNew: boolean;
  typeUid: string;
  typeUids: string[];
}) {
  const kind = (def.relationKind as string) ?? "manyToOne";
  const hasMany = kind === "manyToMany" || kind === "oneToMany";
  const exclusive = kind === "oneToOne" || kind === "oneToMany";
  const target = (def.target as string) ?? "";
  const shown = target || "target";
  const pick = (many: boolean, excl: boolean) =>
    set("relationKind", many ? (excl ? "oneToMany" : "manyToMany") : (excl ? "oneToOne" : "manyToOne"));

  // Types by the name people know them by, the identifier after it — one list, however many types there are
  const { data: allTypes } = useContentOnlyTypes();
  const nameOf = new Map((allTypes ?? []).map((t) => [t.uid, t.name]));
  const options = typeUids
    .map((uid) => ({ uid, label: nameOf.get(uid) && nameOf.get(uid) !== uid ? `${nameOf.get(uid)} (${uid})` : uid }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const pickTarget = (t: string) => {
    const prevAuto = target.replace(/-/g, "_");
    set("target", t);
    if (isNew && (!def.name || def.name === prevAuto)) set("name", t.replace(/-/g, "_"));
  };

  const sentence = hasMany
    ? exclusive
      ? `One ${typeUid} holds many ${shown} entries, and each of those belongs to that ${typeUid} alone.`
      : `One ${typeUid} holds many ${shown} entries, and each of those can be shared across ${typeUid} entries.`
    : exclusive
      ? `One ${typeUid} points to a single ${shown}, and that entry belongs to this ${typeUid} only.`
      : `One ${typeUid} points to a single ${shown}, which many ${typeUid} entries may share.`;

  return (
    <>
      <div className="fm-group">
        <label className="field">
          <span>Target type</span>
          <select value={target} onChange={(e) => e.target.value && pickTarget(e.target.value)}>
            {!target && <option value="">Select a type…</option>}
            {options.map((o) => (
              <option key={o.uid} value={o.uid}>{o.label}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="fm-group">
        <div className="field"><span>Relation shape</span></div>
        <div className="rel-shape">
          <div className="rel-shape-diagram">
            <RelEntryCard
              label={`This type · ${typeUid}`}
              linked={(i) => i === 0}
              shortRow={1}
            />
            <div className="rel-connector">
              <span className="rel-node">{exclusive ? "1" : "N"}</span>
              <i className="rel-wire" />
              <span className="rel-node">{hasMany ? "N" : "1"}</span>
            </div>
            <RelEntryCard
              label={`Target type · ${shown}`}
              linked={(i) => i === 0 || (hasMany && i === 1)}
              shortRow={2}
            />
          </div>
          <div className="rel-shape-controls">
            <div className="rel-pill">
              <button className={hasMany ? "" : "active"} onClick={() => pick(false, exclusive)}>
                has one
              </button>
              <button className={hasMany ? "active" : ""} onClick={() => pick(true, exclusive)}>
                has many
              </button>
            </div>
            <span className="rel-divider" />
            <span className="switch-row-text">
              <span className="switch-row-label">Exclusive</span>
              <span className="switch-row-desc">
                One {shown} can be linked from only one {typeUid}
              </span>
            </span>
            <button
              type="button"
              className={exclusive ? "switch on" : "switch"}
              role="switch" aria-checked={exclusive} aria-label="Exclusive"
              onClick={() => pick(hasMany, !exclusive)}
            >
              <span className="switch-knob" />
            </button>
          </div>
          <div className="rel-shape-summary">
            <span>{sentence}</span>
            <code className="rel-code">{kind}</code>
          </div>
        </div>
      </div>
    </>
  );
}

export function BasicTab({ def, set, isNew, renamedFrom, typeUid, typeFields, components, typeUids, isForm }: TabProps) {
  return (
    <div className="fm-pane">
      <div className="fm-name-row">
        <label className="field">
          <span>Field name</span>
          <input
            value={def.name} placeholder="e.g. price"
            onChange={(e) => set("name", e.target.value)}
          />
          {renamedFrom && (
            <span className="widget-hint">
              Renamed from <code>{renamedFrom}</code> — existing entries keep their values under the new name. API consumers and templates
              that read <code>{renamedFrom}</code> need updating.
            </span>
          )}
        </label>
        <Switch
          on={def.required === true} label="Required"
          desc={isForm
            ? def.type === FieldType.Boolean ? "A submission is refused unless this is ticked" : "A submission without it is refused"
            : "Entries cannot leave draft without it"}
          onToggle={() => set("required", def.required ? undefined : true)}
        />
        {isForm ? (
          <Switch
            on={def.internal === true} label="Internal"
            desc="Filled in by the people handling submissions (a status, a note) — a visitor cannot set it"
            onToggle={() => set("internal", def.internal ? undefined : true)}
          />
        ) : (
        <Switch
          on={def.managed === true} label="Filled by an integration"
          desc="Another system is the source of this value: it is read-only here, and written through the API"
          onToggle={() => { if (def.managed) { set("managed", undefined); set("managedBy", undefined); } else set("managed", true); }}
        />
        )}
        {def.managed === true && (
          <label className="field">
            <span>Source (optional)</span>
            <input value={(def.managedBy as string | undefined) ?? ""} maxLength={60} placeholder="PIS" onChange={(e) => set("managedBy", e.target.value || undefined)} />
            <span className="widget-hint">Shown beside the field as "Managed in …".</span>
          </label>
        )}
        {def.type === FieldType.Json ? (
          <Switch
            on={def.searchable === true} label="Include in search"
            desc={'Write its keys and values into site search as "key: value" lines (e.g. product specs). Off for settings or ids'}
            onToggle={() => set("searchable", def.searchable === true ? undefined : true)}
          />
        ) : SEARCH_TEXT_TYPES.has(def.type) && (
          <Switch
            on={def.searchable !== false} label="Include in search"
            desc="Its text is found by site search (full-text and semantic). Turn off for codes, internal notes or markup"
            onToggle={() => set("searchable", def.searchable === false ? undefined : false)}
          />
        )}
      </div>

      {def.type === FieldType.Text && (
        <div className="fm-group">
          <div className="field"><span>Type</span></div>
          <div className="fm-grid-2">
            {[
              { multiline: false, label: "Short text", desc: "Single line — names, SKUs, labels" },
              { multiline: true, label: "Long text", desc: "Multi-line textarea, no formatting" },
            ].map((o) => {
              const on = (def.multiline === true) === o.multiline;
              return (
                <button
                  key={o.label} className={on ? "opt-card on" : "opt-card"}
                  onClick={() => set("multiline", o.multiline || undefined)}
                >
                  <FieldTypeTile type={FieldType.Text} />
                  <span className="opt-card-text">
                    <span className="opt-card-name">{o.label}</span>
                    <span className="opt-card-desc">{o.desc}</span>
                  </span>
                  <span className="opt-radio" />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {def.type === FieldType.Uid && (
        <label className="field">
          <span>Derived from</span>
          <select
            value={(def.targetField as string) ?? ""}
            onChange={(e) => set("targetField", e.target.value || undefined)}
          >
            <option value="">None — entered manually</option>
            {typeFields
              .filter((f) => f.type === FieldType.Text && f.name !== def.name)
              .map((f) => (
                <option key={f.name} value={f.name}>{f.label ?? f.name}</option>
              ))}
          </select>
        </label>
      )}

      {def.type === FieldType.Enum && (
        <label className="field">
          <span>Options (comma-separated)</span>
          {/* Parsing on every keystroke makes commas impossible to type — parse on blur */}
          <input
            defaultValue={((def.options as string[]) ?? []).join(", ")}
            placeholder="Draft, Review, Published"
            onBlur={(e) => {
              const options = e.target.value.split(",").map((s) => s.trim()).filter(Boolean);
              set("options", options);
              // a default that is no longer an option goes with it
              if (typeof def.default === "string" && !options.includes(def.default)) set("default", undefined);
            }}
          />
        </label>
      )}
      {def.type === FieldType.Enum && (
        <Switch
          on={def.multiple === true} label="Several options"
          desc="The value is a list of options — an editor ticks any number of them"
          onToggle={() => {
            const on = def.multiple !== true;
            set("multiple", on || undefined);
            // a list has no single starting value
            if (on) set("default", undefined);
          }}
        />
      )}
      {def.type === FieldType.Enum && def.multiple !== true && (
        <label className="field">
          <span>Default value</span>
          <select value={(def.default as string | undefined) ?? ""} onChange={(e) => set("default", e.target.value || undefined)}>
            <option value="">None — starts unselected</option>
            {((def.options as string[]) ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
          <span className="widget-hint">What a new entry or block starts with. Entries saved before are not changed.</span>
        </label>
      )}

      {def.type === FieldType.Date && (
        <Switch
          on={def.withTime === true} label="With time"
          desc="Store a datetime instead of a plain date"
          onToggle={() => set("withTime", def.withTime ? undefined : true)}
        />
      )}

      {def.type === FieldType.Media && (
        <Switch
          on={def.multiple === true} label="Multiple assets"
          desc="A gallery instead of a single file — min/max live on Validation"
          onToggle={() => set("multiple", def.multiple ? undefined : true)}
        />
      )}

      {def.type === FieldType.Relation && (
        <RelationNature def={def} set={set} isNew={isNew} typeUid={typeUid} typeUids={typeUids} />
      )}

      {def.type === FieldType.Taxonomy && <TaxonomyNature def={def} set={set} />}

      {def.type === FieldType.Component && (
        <>
          <ComponentChoice
            value={(def.component as string) ?? ""}
            components={components}
            onChange={(uid) => set("component", uid)}
          />
          <Switch
            on={def.repeatable === true} label="Repeatable"
            desc="Editors can add the group multiple times"
            onToggle={() => set("repeatable", def.repeatable ? undefined : true)}
          />
        </>
      )}

      {def.type === FieldType.VariantAxis && (
        <label className="field">
          <span>Axes — one per line as "name: option1, option2"</span>
          <textarea
            rows={3}
            defaultValue={
              ((def.axes as Array<{ name: string; options: string[] }>) ?? [])
                .map((a) => `${a.name}: ${a.options.join(", ")}`).join("\n")
            }
            placeholder={"Colour: Red, Blue\nSize: S, M, L"}
            onBlur={(e) => {
              const axes = e.target.value.split("\n").map((l) => l.trim()).filter(Boolean)
                .map((line) => {
                  const [name, opts] = line.split(":");
                  return {
                    name: name!.trim(),
                    options: (opts ?? "").split(",").map((s) => s.trim()).filter(Boolean),
                  };
                })
                .filter((a) => a.name && a.options.length > 0);
              set("axes", axes);
            }}
          />
        </label>
      )}
    </div>
  );
}

/** Taxonomy field (44-IMPL): which taxonomy, one or many nodes, how deep populate inlines children */
function TaxonomyNature({ def, set }: Pick<TabProps, "def" | "set">) {
  const { data: taxonomies } = useTaxonomies();
  return (
    <>
      <label className="field">
        <span>Taxonomy</span>
        <select value={(def.taxonomy as string) ?? ""} onChange={(e) => set("taxonomy", e.target.value || undefined)}>
          <option value="">Select…</option>
          {(taxonomies ?? []).map((t) => <option key={t.uid} value={t.uid}>{t.name} · {t.uid}</option>)}
        </select>
      </label>
      <Switch
        on={def.multiple === true} label="Multiple nodes"
        desc="An array of nodes instead of one"
        onToggle={() => set("multiple", def.multiple ? undefined : true)}
      />
      <label className="field">
        <span>Populate depth</span>
        <input
          type="number" min={0} max={5} value={(def.depth as number | undefined) ?? 0}
          onChange={(e) => set("depth", e.target.value === "" || Number(e.target.value) === 0 ? undefined : Math.min(5, Math.max(0, Number(e.target.value))))}
        />
        <small className="muted">Levels of children inlined under each node on <code>?populate=1</code> — 0 = the node only (a menu block wants 2–3)</small>
      </label>
    </>
  );
}

/** Which component a component field holds — chosen in the folder picker (same one a dynamic zone uses) */
function ComponentChoice({ value, components, onChange }: { value: string; components: ComponentDef[]; onChange(uid: string): void }) {
  const [open, setOpen] = useState(false);
  const chosen = components.find((c) => c.uid === value);
  return (
    <div className="field">
      <span>Component</span>
      <div className="fm-choice">
        {value ? (
          <>
            <FieldTypeTile type={FieldType.Component} />
            <span className="opt-card-text">
              <span className="opt-card-name">{chosen?.name ?? value}</span>
              <span className="opt-card-desc">
                {chosen ? `${chosen.definition.fields.length} fields · ${chosen.uid}` : "This component is not available here"}
              </span>
            </span>
          </>
        ) : (
          <span className="fm-choice-empty">No component chosen</span>
        )}
        <button type="button" className="btn" onClick={() => setOpen(true)}>{value ? "Change" : "Choose"}</button>
      </div>
      {open && (
        <ComponentPickerModal
          title="Choose a component"
          subtitle="The fields of this component appear as one group."
          components={components}
          emptyText="No components yet — create one first."
          onPick={(c) => { onChange(c.uid); setOpen(false); }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

export function ValidationTab({ def, set, components }: TabProps) {
  const noConstraints = ![
    FieldType.Text, FieldType.Uid, FieldType.Number, FieldType.Media,
    FieldType.Relation, FieldType.DynamicZone,
  ].includes(def.type);

  return (
    <div className="fm-pane">
      {def.type === FieldType.Uid && (
        <div className="fm-info">
          UID values are <strong>always unique</strong> — saving a duplicate is rejected.
          Allowed characters: lowercase letters, digits, <code>-</code> and <code>_</code>.
          Leave the value empty on an entry to derive it from the source field.
        </div>
      )}
      {def.type === FieldType.Text && (
        <div className="fm-fields-2">
          <NumInput label="Min length" value={def.minLength} onChange={(v) => set("minLength", v)} />
          <NumInput label="Max length" value={def.maxLength} onChange={(v) => set("maxLength", v)} />
          <label className="field fm-span-2">
            <span>Format</span>
            <select value={(def.format as string | undefined) ?? ""} onChange={(e) => set("format", e.target.value || undefined)}>
              <option value="">Any text</option>
              <option value="email">Email address</option>
              <option value="url">Web address (http, https)</option>
              <option value="tel">Phone number</option>
            </select>
            <span className="widget-hint">Checked whenever a value is saved.</span>
          </label>
          <label className="field fm-span-2">
            <span>Regex pattern</span>
            <input
              className="mono" value={(def.pattern as string) ?? ""} placeholder="^[\w\s\-]+$"
              onChange={(e) => set("pattern", e.target.value || undefined)}
            />
          </label>
        </div>
      )}

      {def.type === FieldType.Number && (
        <div className="fm-fields-3">
          <NumInput label="Minimum" value={def.min} onChange={(v) => set("min", v)} />
          <NumInput label="Maximum" value={def.max} onChange={(v) => set("max", v)} />
          <div className="field">
            <span>Precision</span>
            <div style={{ height: "4.2rem", display: "flex", alignItems: "center" }}>
              <Switch
                on={def.integer === true} label="Integer only"
                onToggle={() => set("integer", def.integer ? undefined : true)}
              />
            </div>
          </div>
        </div>
      )}

      {def.type === FieldType.Media && (def.multiple === true ? (
        <div className="fm-fields-2">
          <NumInput label="Minimum assets" value={def.min} onChange={(v) => set("min", v)} />
          <NumInput label="Maximum assets" value={def.max} onChange={(v) => set("max", v)} />
          <label className="field fm-span-2">
            <span>Allowed MIME types (comma-separated, empty = all)</span>
            <input
              className="mono" defaultValue={((def.allowedMimeTypes as string[]) ?? []).join(", ")}
              placeholder="image/jpeg, image/png, image/webp"
              onBlur={(e) =>
                set("allowedMimeTypes",
                  e.target.value ? e.target.value.split(",").map((s) => s.trim()).filter(Boolean) : undefined)
              }
            />
          </label>
        </div>
      ) : (
        <div className="fm-info">
          Count constraints apply to galleries — enable <strong>Multiple assets</strong> on
          the Basic tab to set minimum and maximum.
        </div>
      ))}

      {def.type === FieldType.Relation && (
        <div className="fm-fields-2">
          <div className="field">
            <span>Cardinality</span>
            <div className="fm-readonly">{(def.relationKind as string) ?? "—"}</div>
          </div>
          <div className="field">
            <span>Predicate (KG slot)</span>
            <PredicateInput
              value={(def.predicate as string) ?? ""}
              onChange={(v) => set("predicate", v)}
            />
          </div>
        </div>
      )}

      {def.type === FieldType.DynamicZone && (
        <div className="fm-group">
          <div className="field"><span>Allowed components</span></div>
          <div className="fm-grid-2">
            {components.map((c) => {
              const cur = (def.components as string[]) ?? [];
              const on = cur.includes(c.uid);
              return (
                <button
                  key={c.uid} className={on ? "opt-card on" : "opt-card"}
                  onClick={() =>
                    set("components", on ? cur.filter((u) => u !== c.uid) : [...cur, c.uid])
                  }
                >
                  <FieldTypeTile type={FieldType.Component} />
                  <span className="opt-card-text">
                    <span className="opt-card-name">{c.name}</span>
                    <span className="opt-card-desc">{c.definition.fields.length} fields · {c.uid}</span>
                  </span>
                </button>
              );
            })}
            {components.length === 0 && (
              <div className="fm-info fm-span-2">No components yet — create one first.</div>
            )}
          </div>
        </div>
      )}

      {noConstraints && (
        <div className="fm-info">
          This type has no numeric or pattern constraints — required is set on the Basic tab.
        </div>
      )}

      {adminEe?.FieldRoleField && <adminEe.FieldRoleField def={def} set={set} />}

      <ReviewNote>
        Tightening a rule does not invalidate existing entries — they keep their values and
        surface in the completeness column instead.
      </ReviewNote>
    </div>
  );
}

export function AdvancedTab({ def, set, isNew, typeUid, onDelete, isForm }: TabProps) {
  return (
    <div className="fm-pane">
      <div className="fm-fields-2">
        <div className="field">
          <span>API identifier</span>
          <div className="fm-readonly">{typeUid}.{def.name || "…"}</div>
        </div>
        <label className="field">
          <span>Display label</span>
          <input
            value={(def.label as string) ?? ""} placeholder={def.name || "Same as field name"}
            onChange={(e) => set("label", e.target.value || undefined)}
          />
        </label>
      </div>

      <label className="field">
        <span>Help text shown to editors</span>
        <input
          value={(def.description as string) ?? ""}
          placeholder="Optional — appears under the input in Content Manager"
          onChange={(e) => set("description", e.target.value || undefined)}
        />
      </label>

      <div className="fm-adv-toggles">
        {def.type === FieldType.Text && !isForm && (
          <Switch
            on={def.unique === true} label="Unique"
            desc="No two entries of this type may share the value"
            onToggle={() => set("unique", def.unique ? undefined : true)}
          />
        )}
        {def.type === FieldType.Media && (
          <Switch
            on={def.altText === true} label="Alt text"
            desc="Editors describe each image for screen readers (a11y). Alt is stored on the asset and reused everywhere"
            onToggle={() => set("altText", def.altText ? undefined : true)}
          />
        )}
        {!isForm && (
          <Switch
            on={def.localized === true} label="Localizable"
            desc="Separate value per locale — also the default selection for Translate with AI"
            onToggle={() => set("localized", def.localized ? undefined : true)}
          />
        )}
      </div>

      {!isNew && onDelete && (
        <button className="btn-danger-outline" onClick={onDelete}>Delete this field</button>
      )}
    </div>
  );
}
