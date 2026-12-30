/**
 * GA4 dataLayer config, validation, payloads (T5.4, §2.4 confirmed decisions — handle carefully)
 * - Standard events only (no custom namespaces)
 * - Reject save when required params are unmapped: purchase→transaction_id, ecommerce→currency+value
 * - currency comes from the workspace-wide default (settings.currency) or the event config
 * - items: the entry itself (one item), or — with `itemsFrom` — one item per element of a relation or
 *   component field of the entry; on a list of entries (`?format=html`), one item per listed entry (83-IMPL)
 */
import { z } from "zod";
import { ValidationError } from "../lib/errors.js";

/**
 * GA4 recommended event catalog — the full official ecommerce/list/promotion/lead sets
 * (developers.google.com/analytics/devguides/collection/ga4/ecommerce, 2026-08 spec).
 * Groups drive validation and payload shape:
 * - ecommerce: currency+value+items required (purchase/refund also transaction_id)
 * - list:      items required, no value (view_item_list/select_item carry item_list_* params)
 * - promotion: items + promotion_id or promotion_name required
 * - lead:      the lead-generation funnel; currency/value optional, params at top level
 * - general:   every other standard event (recommended events for all properties and for games, and the
 *              automatically collected names a site sometimes has to send itself — a download a script
 *              opens, a search without a page load). No items, no currency: params at top level, names
 *              not checked. Checked against Google's reference 2026-12-23; left out on purpose:
 *              page_view / session_start / first_visit / user_engagement (GA counts them itself).
 */
export const GA4_CATALOG = {
  view_item: { group: "ecommerce", trigger: "view" },
  add_to_cart: { group: "ecommerce", trigger: "click" },
  remove_from_cart: { group: "ecommerce", trigger: "click" },
  view_cart: { group: "ecommerce", trigger: "click" },
  add_to_wishlist: { group: "ecommerce", trigger: "click" },
  begin_checkout: { group: "ecommerce", trigger: "click" },
  add_shipping_info: { group: "ecommerce", trigger: "click" },
  add_payment_info: { group: "ecommerce", trigger: "click" },
  purchase: { group: "ecommerce", trigger: "click" },
  refund: { group: "ecommerce", trigger: "click" },
  view_item_list: { group: "list", trigger: "view" },
  select_item: { group: "list", trigger: "click" },
  view_promotion: { group: "promotion", trigger: "view" },
  select_promotion: { group: "promotion", trigger: "click" },
  generate_lead: { group: "lead", trigger: "click" },
  qualify_lead: { group: "lead", trigger: "click" },
  disqualify_lead: { group: "lead", trigger: "click" },
  working_lead: { group: "lead", trigger: "click" },
  close_convert_lead: { group: "lead", trigger: "click" },
  close_unconvert_lead: { group: "lead", trigger: "click" },
  login: { group: "general", trigger: "click" },
  sign_up: { group: "general", trigger: "click" },
  search: { group: "general", trigger: "click" },
  select_content: { group: "general", trigger: "click" },
  share: { group: "general", trigger: "click" },
  join_group: { group: "general", trigger: "click" },
  tutorial_begin: { group: "general", trigger: "click" },
  tutorial_complete: { group: "general", trigger: "click" },
  earn_virtual_currency: { group: "general", trigger: "click" },
  spend_virtual_currency: { group: "general", trigger: "click" },
  level_start: { group: "general", trigger: "click" },
  level_end: { group: "general", trigger: "click" },
  level_up: { group: "general", trigger: "click" },
  post_score: { group: "general", trigger: "click" },
  unlock_achievement: { group: "general", trigger: "click" },
  click: { group: "general", trigger: "click" },
  file_download: { group: "general", trigger: "click" },
  form_start: { group: "general", trigger: "click" },
  form_submit: { group: "general", trigger: "click" },
  scroll: { group: "general", trigger: "click" },
  video_start: { group: "general", trigger: "click" },
  video_progress: { group: "general", trigger: "click" },
  video_complete: { group: "general", trigger: "click" },
  view_search_results: { group: "general", trigger: "view" },
} as const;

export type Ga4EventName = keyof typeof GA4_CATALOG;

/**
 * Standard GA4 item variables ← entry field mapping (e.g. item_id ← sku).
 * The official items-array parameter set (GTM ecommerce spec). creative_name/creative_slot
 * are event-level only per spec — pass them via event params, not the item mapping.
 */
const ITEM_PARAMS = [
  "item_id",
  "item_name",
  "item_brand",
  "item_variant",
  "item_category",
  "item_category2",
  "item_category3",
  "item_category4",
  "item_category5",
  "price",
  "quantity",
  "discount",
  "coupon",
  "affiliation",
  "index",
  "item_list_id",
  "item_list_name",
  "location_id",
  "promotion_id",
  "promotion_name",
  "google_business_vertical",
] as const;

export const ga4ConfigSchema = z.object({
  /** Falls back to the workspace-wide default when unset */
  currency: z.string().length(3).optional(),
  /** GA4 item param ← entry field name */
  itemMapping: z.record(z.enum(ITEM_PARAMS), z.string()).default({}),
  /** Entry field used as the value (total) param (required for ecommerce) */
  valueField: z.string().optional(),
  events: z
    .array(
      z.object({
        event: z.enum(Object.keys(GA4_CATALOG) as [Ga4EventName, ...Ga4EventName[]]),
        /** Element the click event binds to: matched against data-ga-event in the template */
        params: z.record(z.string()).default({}),
        /**
         * Per-event items mapping. GA4 lets each event carry its own items shape
         * (purchase may add quantity/coupon that view_item has no use for), so the
         * mapping belongs to the event. Falls back to the top-level mapping when unset —
         * that is how configs written before 2026-08-22 keep working.
         */
        itemMapping: z.record(z.enum(ITEM_PARAMS), z.string()).optional(),
        valueField: z.string().optional(),
        /**
         * Where the items come from (83-IMPL). Unset: the entry itself — one item. Set to the name of
         * a relation or component field of the type: one item per element, and the items mapping then
         * reads the element's fields (the related entry's, or the component's).
         */
        itemsFrom: z.string().min(1).max(100).optional(),
      }),
    )
    .default([]),
});

export type Ga4Config = z.infer<typeof ga4ConfigSchema>;

/**
 * `itemsFrom: "@markup"` — the items are not in the entry's fields but on the page: a block inside a dynamic
 * zone repeats them, or a script or the site draws the list. The server builds no items; the runtime reads
 * them off the elements marked `data-ga-item` (their `data-ga-item-<param>` attributes).
 */
export const MARKUP_ITEMS = "@markup";

/** The parameters an item can carry — for clients that build the mapping (REST · MCP) */
export const GA4_ITEM_PARAMS: readonly string[] = ITEM_PARAMS;
/** At most this many items in one push (GA4 reads up to 200 per event) */
export const GA4_ITEMS_MAX = 200;

/** Per-event mapping wins; the top-level one is the pre-2026-08-22 fallback */
function effectiveItemMapping(
  config: Ga4Config,
  e: Ga4Config["events"][number],
): Partial<Record<(typeof ITEM_PARAMS)[number], string>> {
  return e.itemMapping ?? config.itemMapping;
}

/** Validation at save time (T5.4 DoD: reject save when unmapped) */
export function validateGa4Config(
  raw: unknown,
  workspaceCurrency: string | undefined,
): Ga4Config {
  const parsed = ga4ConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ValidationError("Invalid analytics event configuration", {
      issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    });
  }
  const config = parsed.data;
  const issues: string[] = [];
  // A currency says what a value is in — it is needed only where a value is sent
  const valued = config.events.some((e) => {
    if (GA4_CATALOG[e.event].group !== "ecommerce") return false;
    if (e.itemsFrom === MARKUP_ITEMS) return false;
    return !!(e.valueField ?? config.valueField) || !!(e.itemsFrom && effectiveItemMapping(config, e).price);
  });
  if (valued && !config.currency && !workspaceCurrency) {
    issues.push(
      "Ecommerce events need a currency — set a global default in Settings or on the event",
    );
  }
  // Requirements are per event: each one carries (or inherits) its own items mapping
  for (const e of config.events) {
    const group = GA4_CATALOG[e.event].group;
    const items = effectiveItemMapping(config, e);
    const valueField = e.valueField ?? config.valueField;
    // items read off the page: what they are, and what they add up to, is not known here
    if (e.itemsFrom === MARKUP_ITEMS) {
      if ((e.event === "purchase" || e.event === "refund") && !e.params.transaction_id) issues.push(`A ${e.event} event requires a transaction_id parameter mapping`);
      continue;
    }
    // A site without prices (a catalogue) sends view_item and the like without a value. What money was
    // taken or given back does need one — and a list of items can price itself: Σ price × quantity
    if ((e.event === "purchase" || e.event === "refund") && !valueField && !(e.itemsFrom && items.price)) {
      issues.push(e.itemsFrom ? `${e.event}: needs a value field, or a price mapping to add the items up` : `${e.event}: needs a value field mapping`);
    }
    if (group !== "lead" && group !== "general" && !items.item_id) {
      issues.push(`${e.event}: needs an item_id mapping (e.g. item_id ← sku)`);
    }
    if (
      group === "promotion" &&
      !items.promotion_id &&
      !items.promotion_name &&
      !e.params.promotion_id &&
      !e.params.promotion_name
    ) {
      issues.push(`${e.event}: needs a promotion_id or promotion_name mapping`);
    }
    // Official spec: transaction_id is required for purchase AND refund
    if ((e.event === "purchase" || e.event === "refund") && !e.params.transaction_id) {
      issues.push(`A ${e.event} event requires a transaction_id parameter mapping`);
    }
  }
  if (issues.length > 0) {
    throw new ValidationError("GA4 standard schema violation — cannot save", { issues });
  }
  return config;
}

/**
 * Per-market GA4 settings (workspaces.settings.ga4Markets).
 * A "market" is whatever the customer serves separately — a country, a region, or a locale.
 * Each market installs its own GTM container and prices in its own currency, so the
 * dataLayer we push has to match the market the page was served for.
 */
export interface Ga4Market {
  currency: string;
  /** GTM container the host page installs for this market — informational, we never load it */
  containerId?: string;
}

export function ga4Markets(settings: unknown): Record<string, Ga4Market> {
  if (!settings || typeof settings !== "object") return {};
  const m = (settings as { ga4Markets?: unknown }).ga4Markets;
  return m && typeof m === "object" ? (m as Record<string, Ga4Market>) : {};
}

/**
 * Market resolution: explicit ?market= → the entry's locale → none.
 * Currency then falls back to the workspace default, keeping single-market installs unchanged.
 */
export function resolveMarket(
  settings: unknown,
  requested: string | undefined,
  locale: string | undefined,
): { market: string | null; currency: string | undefined; containerId?: string } {
  const markets = ga4Markets(settings);
  const key = [requested, locale].find((k) => k && markets[k]) ?? null;
  const hit = key ? markets[key] : undefined;
  const fallback = (settings as { currency?: string } | null)?.currency;
  return {
    market: key,
    currency: hit?.currency ?? fallback,
    ...(hit?.containerId ? { containerId: hit.containerId } : {}),
  };
}

export interface GaRuntimePayload {
  /**
   * View events auto-pushed at render time (null if none). An array because more than one
   * view-trigger event can apply (e.g. view_item + view_promotion on a promoted product);
   * the runtimes accept both a single object (legacy payloads) and an array.
   */
  view: Array<Record<string, unknown>> | null;
  /** data-ga-event value → push payload */
  click: Record<string, Record<string, unknown>>;
  /** Market this payload was priced for (null = single-market install) */
  market?: string | null;
  /** GTM container expected on the host page for that market — lets consumers assert */
  containerId?: string;
}

/** Params the official spec types as numbers — coerce mapped text fields */
const NUMERIC_PARAMS = new Set(["price", "quantity", "discount", "index"]);

type Ga4Event = Ga4Config["events"][number];
type Values = Record<string, unknown>;

/** One element of a relation or component field as plain values: a populated relation carries `values` */
function elementValues(el: unknown): Values | null {
  if (!el || typeof el !== "object" || Array.isArray(el)) return null;
  const inner = (el as { values?: unknown }).values;
  return inner && typeof inner === "object" && !Array.isArray(inner) ? (inner as Values) : (el as Values);
}

/** The elements of a relation / component field — one or many, ids that were not populated left out */
export function itemSourceValues(value: unknown): Values[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list.map(elementValues).filter((v): v is Values => v !== null).slice(0, GA4_ITEMS_MAX);
}

/** `entry.<field>` in an items mapping names a field of the page's own entry — also when the items come from elsewhere */
const ENTRY_PREFIX = "entry.";

function itemOf(mapping: Partial<Record<string, string>>, values: Values, position: number | null, entry?: Values): Values {
  const item: Values = {};
  for (const [param, field] of Object.entries(mapping)) {
    const name = field as string;
    const raw = name.startsWith(ENTRY_PREFIX) ? entry?.[name.slice(ENTRY_PREFIX.length)] : values[name];
    if (raw === undefined || raw === null) continue;
    item[param] = NUMERIC_PARAMS.has(param) ? Number(raw) || 0 : raw;
  }
  // in a list the position is part of the item — 1-based, unless the mapping gave one
  if (position !== null && item.index === undefined) item.index = position;
  return item;
}

const sumOf = (items: Values[]): number =>
  items.reduce((n, it) => n + (Number(it.price) || 0) * (it.quantity === undefined ? 1 : Number(it.quantity) || 0), 0);

/** One event's push payload: `scope` fills the event-level params and the value, `items` are its items */
function payloadFor(config: Ga4Config, e: Ga4Event, currency: string, scope: Values, items: Values[], many: boolean): Values {
  const base: Values = { event: e.event };
  const group = GA4_CATALOG[e.event].group;
  // Extra params: substitute when the value is an entry field name, else keep as a literal
  const extras: Values = {};
  for (const [k, v] of Object.entries(e.params)) {
    extras[k] = scope[v] !== undefined ? scope[v] : v;
  }
  const f = e.valueField ?? config.valueField;
  const mapped = f ? Number(scope[f]) || 0 : undefined;
  if (group === "general") {
    // no items, no money: the event and its params
    Object.assign(base, extras);
    return base;
  }
  if (group === "lead") {
    // Lead events have no ecommerce object — value/lead params sit at top level. A currency says what
    // the value is in: without a value there is nothing for it to describe (GA4 asks for it with value only).
    if (mapped !== undefined) {
      base.currency = currency;
      base.value = mapped;
    }
    Object.assign(base, extras);
    return base;
  }
  // the entry's own value field when there is one; a list of items adds itself up otherwise — when it has
  // prices. Nothing priced, no value (a catalogue without prices).
  const priced = items.some((it) => it.price !== undefined);
  const value = f && scope[f] !== undefined ? mapped : many ? (priced ? sumOf(items) : undefined) : mapped;
  // ecommerce / list / promotion: params live INSIDE the ecommerce object (GTM dataLayer
  // spec — transaction_id, item_list_*, promotion_*, shipping_tier etc. are ecommerce keys)
  base.ecommerce = {
    // A currency says what money is in. An ecommerce event carries it with its value; a list or a
    // promotion (no value per spec — no revenue at that step) with the prices of its items. Nothing priced,
    // no currency.
    ...((group === "ecommerce" ? value !== undefined : priced) ? { currency } : {}),
    ...(group === "ecommerce" && value !== undefined ? { value } : {}),
    ...extras,
    items,
  };
  return base;
}

/**
 * Entry values + mapping → dataLayer push payloads (precomputed on the server).
 * `populated` is the entry with its relations inline (their `values`) — needed only when an event takes
 * its items from a relation field; a component field reads the same from the raw values.
 */
export function buildGaPayloads(
  config: Ga4Config,
  values: Record<string, unknown>,
  workspaceCurrency: string | undefined,
  populated?: Record<string, unknown>,
): GaRuntimePayload {
  const currency = config.currency ?? workspaceCurrency ?? "KRW";
  const view: Array<Record<string, unknown>> = [];
  const click: Record<string, Record<string, unknown>> = {};
  for (const e of config.events) {
    const mapping = effectiveItemMapping(config, e);
    const group = GA4_CATALOG[e.event].group;
    if (e.itemsFrom === MARKUP_ITEMS && group !== "lead" && group !== "general") {
      // no items here, and never pushed on its own: the runtime fills the items in from the page when the
      // marked element is seen (data-ga-on="view") or pressed. The currency rides along for a value the
      // runtime may add up from marked prices.
      const payload = payloadFor(config, { ...e, valueField: undefined }, currency, values, [], true);
      (payload.ecommerce as Values).currency = currency;
      click[e.event] = payload;
      continue;
    }
    const items = e.itemsFrom
      ? itemSourceValues((populated ?? values)[e.itemsFrom]).map((v, i) => itemOf(mapping, v, i + 1, values))
      : [itemOf(mapping, values, null, values)];
    const payload = payloadFor(config, e, currency, values, items, !!e.itemsFrom);
    if (GA4_CATALOG[e.event].trigger === "view") view.push(payload);
    else click[e.event] = payload;
  }
  return { view: view.length > 0 ? view : null, click };
}

/** Does any event of this config take its items from a field (so the entry must be populated)? */
export const usesItemSources = (config: Ga4Config): boolean => config.events.some((e) => !!e.itemsFrom && e.itemsFrom !== MARKUP_ITEMS);

/** Events whose value is money (the ecommerce group) — the runtime adds marked prices up for these only */
export const GA4_VALUED_EVENTS: readonly string[] = Object.entries(GA4_CATALOG).filter(([, v]) => v.group === "ecommerce").map(([k]) => k);

/**
 * A list of entries of the type (`?format=html`) → payloads where every listed entry is one item.
 * - view: only list / promotion events (`view_item_list`, `view_promotion`) — seeing a list is not `view_item`
 * - click: every click event that speaks of items; the runtime narrows it to the card that was pressed
 *   (`data-ga-item`)
 * Lead events and events that take their items from a field are about one entry and are left out.
 */
export function buildGaListPayloads(
  config: Ga4Config,
  entries: Array<Record<string, unknown>>,
  workspaceCurrency: string | undefined,
): GaRuntimePayload {
  const currency = config.currency ?? workspaceCurrency ?? "KRW";
  const view: Array<Record<string, unknown>> = [];
  const click: Record<string, Record<string, unknown>> = {};
  const listed = entries.slice(0, GA4_ITEMS_MAX);
  if (listed.length === 0) return { view: null, click };
  for (const e of config.events) {
    const { group, trigger } = GA4_CATALOG[e.event];
    if (e.itemsFrom || group === "lead" || group === "general") continue;
    if (trigger === "view" && group === "ecommerce") continue;
    const mapping = effectiveItemMapping(config, e);
    const items = listed.map((v, i) => itemOf(mapping, v, i + 1));
    // no single entry stands behind a list: event-level params are literals, the value is the items' sum
    const payload = payloadFor({ ...config, valueField: undefined }, { ...e, valueField: undefined }, currency, {}, items, true);
    if (trigger === "view") view.push(payload);
    else click[e.event] = payload;
  }
  return { view: view.length > 0 ? view : null, click };
}
