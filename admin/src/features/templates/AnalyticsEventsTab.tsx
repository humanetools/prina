/**
 * Analytics events tab (T5.4) — GA4 dataLayer configuration.
 *
 * Layout (2026-08-22 rework): pick an event from the catalog → it appears below as a
 * collapsible card holding everything that event emits — its own event-level parameters,
 * its own items mapping, and the dataLayer snippet it will push. GA4 configures each
 * event independently, so the mapping belongs to the event, not to the bundle.
 * A new card inherits the previous event's items mapping so it need not be retyped.
 *
 * Items from (83-IMPL): an event's items are the entry itself (one item) or the elements of a relation /
 * component field of the type — a page that lists products pushes every one of them. The items mapping
 * then picks from the element's fields.
 */
import { useState } from "react";
import { IconChevronRight, IconTrash } from "@tabler/icons-react";
import { useComponents, useContentTypes } from "../../hooks/queries";
import {
  GA4_EVENTS,
  GA4_EVENT_PARAMS,
  GA4_ITEM_PARAMS,
  type ContentType,
  type Ga4Config,
} from "../../api/types";

/** Params the official spec types as numbers — mirrors core delivery/ga4.ts */
const NUMERIC = new Set(["price", "quantity", "discount", "index", "tax", "shipping"]);

/**
 * The payload this event will push, with `{field}` standing in for entry values.
 * Mirrors buildGaPayloads in core delivery/ga4.ts — if that changes, change this too.
 */
function snippetFor(
  ev: Ga4Config["events"][number],
  config: Ga4Config,
  fields: string[],
  currency: string,
): string {
  const eventName = ev.event;
  const params = ev.params;
  const itemMapping = ev.itemMapping ?? config.itemMapping;
  const valueField = ev.valueField ?? config.valueField;
  const group = GA4_EVENTS.find((e) => e.name === eventName)?.group ?? "E-commerce";
  const sub = (v: string) => (fields.includes(v) ? `{${v}}` : v);
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) if (v) extras[k] = sub(v);

  if (group === "General") return JSON.stringify({ event: eventName, ...extras }, null, 2);
  if (group === "Lead") {
    return JSON.stringify(
      {
        event: eventName,
        // a currency says what the value is in — it goes out with a value only
        ...(valueField ? { currency, value: `{${valueField}}` } : {}),
        ...extras,
      },
      null,
      2,
    );
  }
  const item: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(itemMapping)) if (v) item[k] = `{${v}}`;
  // items taken from a field: one per element, each with its position; the value adds them up when unmapped
  const many = !!ev.itemsFrom;
  // items read off the page (itemsFrom "@markup"): the snippet shows where they will come from
  if (ev.itemsFrom === "@markup") {
    return JSON.stringify({ event: eventName, ecommerce: { ...extras, items: ["… one for each element marked data-ga-item"] } }, null, 2);
  }
  if (many && item.index === undefined) item.index = 1;
  const value = valueField ? `{${valueField}}` : many && itemMapping.price ? "{sum of price × quantity}" : undefined;
  return JSON.stringify(
    {
      event: eventName,
      ecommerce: {
        ...(group === "E-commerce" && value === undefined ? {} : { currency }),
        ...(group === "E-commerce" && value !== undefined ? { value } : {}),
        ...extras,
        items: many ? [item, `… one for each of {${ev.itemsFrom}}`] : [item],
      },
    },
    null,
    2,
  );
}

function FieldSelect({
  value,
  fields,
  onChange,
  placeholder = "(not mapped)",
}: {
  value: string;
  fields: string[];
  onChange(v: string): void;
  placeholder?: string;
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {fields.map((f) => (
        <option key={f} value={f}>{f}</option>
      ))}
    </select>
  );
}

export function AnalyticsEventsTab({
  config,
  onChange,
  contentType,
  workspaceCurrency,
}: {
  config: Ga4Config;
  onChange(next: Ga4Config): void;
  contentType: ContentType;
  workspaceCurrency?: string;
}) {
  const fields = contentType.definition.fields.map((f) => f.name);
  // where items can come from: the relation and component fields of the type, each with the fields of what it holds
  const { data: allTypes } = useContentTypes();
  const { data: allComponents } = useComponents();
  const itemSources = contentType.definition.fields.flatMap((f) => {
    if (f.type === "relation") {
      const target = allTypes?.find((x) => x.uid === String(f.target));
      return [{ field: f.name, label: `${f.name} — ${target?.name ?? String(f.target)}`, fields: target?.definition.fields.map((x) => x.name) ?? [] }];
    }
    if (f.type === "component") {
      const comp = allComponents?.find((x) => x.uid === String(f.component));
      return [{ field: f.name, label: `${f.name} — ${comp?.name ?? String(f.component)}`, fields: comp?.definition.fields.map((x) => x.name) ?? [] }];
    }
    return [];
  });
  const usedEvents = new Set(config.events.map((e) => e.event));
  const currency = config.currency ?? workspaceCurrency ?? "(unset)";
  const [open, setOpen] = useState<Set<string>>(new Set());

  const toggle = (key: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const setParam = (idx: number, key: string, value: string) =>
    onChange({
      ...config,
      events: config.events.map((e, i) =>
        i === idx ? { ...e, params: { ...e.params, [key]: value } } : e,
      ),
    });

  const setItemParam = (idx: number, key: string, value: string) =>
    onChange({
      ...config,
      events: config.events.map((e, i) => {
        if (i !== idx) return e;
        const next = { ...(e.itemMapping ?? config.itemMapping) };
        if (value) next[key] = value;
        else delete next[key];
        return { ...e, itemMapping: next };
      }),
    });


  return (
    <div className="form-fields">
      <p className="widget-hint">
        Only GA4 <strong>standard events</strong> (no custom namespace). If a required
        parameter is missing, saving is refused — you cannot break the standard even without
        knowing GA4. Global currency: <code>{currency}</code>
      </p>

      {/* Add — the picker sits above the list it feeds */}
      <select
        value=""
        style={{ maxWidth: "36rem" }}
        onChange={(e) => {
          if (!e.target.value) return;
          const prev = config.events[config.events.length - 1];
          onChange({
            ...config,
            events: [
              ...config.events,
              {
                event: e.target.value,
                params: {},
                // inherit so the same item shape need not be retyped per event
                itemMapping: { ...(prev?.itemMapping ?? config.itemMapping) },
                valueField: prev?.valueField ?? config.valueField,
              },
            ],
          });
          setOpen((s) => new Set(s).add(e.target.value));
          e.target.value = "";
        }}
      >
        <option value="">+ Add an event from the GA4 catalog…</option>
        {["E-commerce", "List", "Promotion", "Lead", "General"].map((group) => (
          <optgroup key={group} label={group}>
            {GA4_EVENTS.filter((g) => g.group === group && !usedEvents.has(g.name)).map((g) => (
              <option key={g.name} value={g.name}>
                {g.name} ({g.trigger})
              </option>
            ))}
          </optgroup>
        ))}
      </select>

      {/* Event cards */}
      {config.events.length === 0 && (
        <p className="widget-hint">No events yet — nothing is pushed to the dataLayer.</p>
      )}
      {config.events.map((e, i) => {
        const meta = GA4_EVENTS.find((g) => g.name === e.event);
        const spec = GA4_EVENT_PARAMS[e.event] ?? [];
        const isOpen = open.has(e.event);
        const itemMap = e.itemMapping ?? config.itemMapping;
        const source = itemSources.find((x) => x.field === e.itemsFrom);
        // the items mapping picks from the element's fields when the items come from a field
        // …and can still name a field of this page's entry (`entry.<field>`)
        const itemFields = e.itemsFrom ? [...(source?.fields ?? []), ...fields.map((f) => `entry.${f}`)] : fields;
        const hasItems = meta?.group !== "Lead" && meta?.group !== "General";
        // the items are on the page (itemsFrom "@markup"): nothing to map here
        const fromPage = e.itemsFrom === "@markup";
        const missing = [
          ...spec.filter((p) => p.required && !e.params[p.name]).map((p) => p.name),
          ...(hasItems && !fromPage && !itemMap.item_id ? ["item_id"] : []),
          // only money taken or given back needs a value — and a list of items can price itself: Σ price × quantity
          ...((e.event === "purchase" || e.event === "refund") && !fromPage && !(e.valueField ?? config.valueField) && !(e.itemsFrom && itemMap.price)
            ? ["value"]
            : []),
        ];
        return (
          <div key={e.event} className={isOpen ? "ga-card open" : "ga-card"}>
            <button className="ga-card-head" onClick={() => toggle(e.event)}>
              <IconChevronRight size="1.4rem" className="ga-caret" />
              <code className="ga-event-name">{e.event}</code>
              <span className="muted">
                {meta?.group} ·{" "}
                {meta?.trigger === "view"
                  ? "auto on render"
                  : `click — data-ga-event="${e.event}"`}
              </span>
              <span style={{ flex: 1 }} />
              {missing.length > 0 && (
                <span className="ga-missing">{missing.join(", ")} unmapped</span>
              )}
              <span
                className="btn btn-ghost btn-icon"
                title="Remove event"
                onClick={(ev) => {
                  ev.stopPropagation();
                  onChange({ ...config, events: config.events.filter((_, j) => j !== i) });
                }}
              >
                <IconTrash size="1.4rem" />
              </span>
            </button>

            {isOpen && (
              <div className="ga-card-body">
                {spec.length > 0 ? (
                  <div className="ga-params">
                    {spec.map((pm) => (
                      <label className="field-inline ga-param" key={pm.name}>
                        <span>
                          <code>{pm.name}</code>
                          {pm.required && <em className="req">*</em>}
                        </span>
                        <FieldSelect
                          value={e.params[pm.name] ?? ""}
                          fields={fields}
                          onChange={(v) => setParam(i, pm.name, v)}
                        />
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="widget-hint">
                    {hasItems
                      ? "This event has no extra event-level parameters — it emits the items array mapped below, with a value and its currency when one is mapped."
                      : "This event has no parameters of its own."}
                  </p>
                )}

                {meta?.trigger === "click" && (
                  <p className="widget-hint" style={{ marginTop: 0 }}>
                    Sent on a click of the element that carries <code>data-ga-event="{e.event}"</code>. On a form, add{" "}
                    <code>data-ga-on="submit"</code> to send it when the form is submitted, or <code>data-ga-on="signal"</code> to send it only
                    when your script says so — <code>el.dispatchEvent(new CustomEvent("prina:ga", {"{"} bubbles: true, detail: {"{"} params: {"{"} … {"}"} {"}"} {"}"}))</code>,
                    for example once the form was accepted. <code>params</code> are added to the event. A field inside it marked{" "}
                    <code>data-ga-param="&lt;name&gt;"</code> adds its value too — only marked fields are read, so leave personal data unmarked. The element itself can carry
                    values: <code>data-ga-param-file_name="x.pdf"</code>. A submit is sent only if it got past the form&apos;s own handlers, so a form
                    script should stop the event for a submit it refuses — and only then.
                  </p>
                )}
                {hasItems && (
                  <div>
                    {(
                      <label className="field-inline ga-param" style={{ marginBottom: "1.2rem", maxWidth: "52rem" }}>
                        <span><code>items</code> from</span>
                        <select
                          value={e.itemsFrom ?? ""}
                          onChange={(ev) =>
                            onChange({
                              ...config,
                              // another source has other fields: the mapping starts over
                              events: config.events.map((x, j) => (j === i ? { ...x, itemsFrom: ev.target.value || undefined, itemMapping: {} } : x)),
                            })
                          }
                        >
                          <option value="">This entry — one item</option>
                          {itemSources.map((src) => <option key={src.field} value={src.field}>{src.label} — one item each</option>)}
                          <option value="@markup">The page — elements marked data-ga-item</option>
                        </select>
                      </label>
                    )}
                    {fromPage && (
                      <p className="widget-hint" style={{ marginTop: 0 }}>
                        The items are read off the page — for lists a block repeats, or a script or the site draws. Mark each one{" "}
                        <code>data-ga-item="&lt;item_id&gt;"</code> with <code>data-ga-item-name</code>, <code>data-ga-item-category</code>,{" "}
                        <code>data-ga-item-price</code> … A list marked <code>data-ga-event="{e.event}" data-ga-on="view"</code> is sent when it
                        comes into view, with every item inside it; a click sends the item nearest to it. The list&apos;s name goes on the
                        element: <code>data-ga-param-item_list_name="…"</code>.
                      </p>
                    )}
                    {e.itemsFrom && !fromPage && (
                      <p className="widget-hint" style={{ marginTop: 0 }}>
                        Every element of <code>{e.itemsFrom}</code> becomes an item, with its position as <code>index</code>.
                        {meta?.trigger === "click" && <> Put <code>data-ga-item="&lt;item_id&gt;"</code> on each card in the markup, so a click sends only that item.</>}
                      </p>
                    )}
                    {!fromPage && (
                      <div className="widget-hint" style={{ fontWeight: 600, marginBottom: "0.6rem" }}>
                        items parameters · value
                      </div>
                    )}
                    <div className="ga-params" hidden={fromPage}>
                      {GA4_ITEM_PARAMS.map((param) => (
                        <label className="field-inline ga-param" key={param}>
                          <span>
                            <code>{param}</code>
                            {param === "item_id" && <em className="req">*</em>}
                            {NUMERIC.has(param) && <span className="muted"> num</span>}
                          </span>
                          <FieldSelect
                            value={itemMap[param] ?? ""}
                            fields={itemFields}
                            onChange={(v) => setItemParam(i, param, v)}
                          />
                        </label>
                      ))}
                      {meta?.group === "E-commerce" && (
                        <label className="field-inline ga-param">
                          <span>
                            <code>value</code> (total){(e.event === "purchase" || e.event === "refund") && !(e.itemsFrom && itemMap.price) && <em className="req">*</em>}
                          </span>
                          <FieldSelect
                            value={e.valueField ?? config.valueField ?? ""}
                            fields={fields}
                            placeholder={e.itemsFrom && itemMap.price ? "(the items added up)" : "(not mapped)"}
                            onChange={(v) =>
                              onChange({
                                ...config,
                                events: config.events.map((x, j) =>
                                  j === i ? { ...x, valueField: v || undefined } : x,
                                ),
                              })
                            }
                          />
                        </label>
                      )}
                    </div>
                  </div>
                )}

                <div>
                  <div className="widget-hint" style={{ fontWeight: 600, marginBottom: "0.4rem" }}>
                    dataLayer snippet
                  </div>
                  <pre className="ga-snippet">{snippetFor(e, config, fields, currency)}</pre>
                </div>
              </div>
            )}
          </div>
        );
      })}

    </div>
  );
}
