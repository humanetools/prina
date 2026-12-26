/**
 * MCP tools for markup — the three files a render unit is made of: template.liquid, style.css, script.js.
 *
 * Two kinds of unit, both already there in REST and the admin, now in front of an agent:
 *   template_*  the page template of a content type (CTB › Markup)
 *   partial_*   a partial, rendered with `{% render 'name' %}`. A component's markup is the partial named
 *               by the component's uid (40-IMPL) — saving one switches that component's Markup on.
 *
 * Saving makes the new version the live one at once; *_activate goes back to an earlier version.
 * script.js needs its own permission (`system:template_script`) — a role without it saves liquid and css
 * only, and a save that changes the script is refused.
 */
import type { CommandCtx } from "../commands/context.js";
import { templateEventsGet, templateEventsSet, templateGet, templateRenderPreview, templateSave, templateSetCurrent } from "../modules/template/commands.js";
import { partialDelete, partialGet, partialList, partialRender, partialSave, partialSetCurrent } from "../modules/template/partial-commands.js";
import { componentList, componentUpdate } from "../modules/content-type/component-commands.js";
import type { McpToolDef } from "./tools.js";
import { scriptCheck } from "../modules/template/script-gate.js";

type Json = Record<string, unknown>;
type Handler = (args: Json) => Promise<unknown>;

const TYPE_UID = { type: "string", description: "The content type's uid" };
const PARTIAL = { type: "string", description: "The partial's name — lowercase segments joined by dots (ds.hero). A component's markup uses the component's uid." };
const LIQUID = { type: "string", description: "template.liquid — the whole file (standard Liquid)", maxLength: 200_000 };
/** What the markup can reach — said once in each save tool, where an agent writing liquid reads it */
const TEMPLATE_SCOPE =
  "In the liquid: `values.<field>` are the entry's field values, `entry` has id · locale · status, `type` has uid · name. " +
  "Filters beyond standard Liquid: asset_url, richtext_to_html (see the delivery docs).";
const PARTIAL_SCOPE =
  "In the liquid: `blk` is the value the partial was given — a template passes it with {% render 'name' with item as blk %}. " +
  "For a component's markup, `blk.<field>` are that component's field values.";
const EVENTS = {
  type: "object",
  description:
    "GA4 dataLayer events of the type (standard events only — see template_events_get for the catalog). " +
    "Pages Prina renders push view events when drawn, and click events from elements marked data-ga-event=\"<event>\" in the liquid.",
  properties: {
    currency: { type: "string", description: "ISO 4217 code; default is the workspace currency" },
    events: {
      type: "array",
      items: {
        type: "object",
        properties: {
          event: { type: "string", description: "A GA4 standard event — see `catalog` of template_events_get. Shopping (view_item, add_to_cart, purchase …), lists and promotions (view_item_list, select_item, view_promotion …), leads (generate_lead …), and the general ones that carry no items: search, select_content, share, sign_up, login, file_download, form_submit, video_start, view_search_results …" },
          params: { type: "object", additionalProperties: { type: "string" }, description: "Event-level parameters: a field name of the entry (its value is sent) or a literal. purchase/refund need transaction_id." },
          itemMapping: { type: "object", additionalProperties: { type: "string" }, description: "GA4 item parameter ← field name, e.g. {\"item_id\":\"sku\",\"item_name\":\"title\",\"price\":\"price\"}. item_id is required (not for lead and general events — they have no items). `entry.<field>` names a field of the page's own entry also when the items come from itemsFrom, e.g. {\"item_category\":\"entry.category\"}." },
          valueField: { type: "string", description: "The field that is the event's value (ecommerce events). With itemsFrom and a price mapping the items are added up. A site without prices leaves it out: the event is sent without value and currency (purchase and refund do need a value)." },
          itemsFrom: {
            type: "string",
            description:
              "A relation or component field of the type: one item per element, and itemMapping then reads the element's fields. " +
              "Or \"@markup\" when the items are only on the page (a block inside a dynamic zone repeats them, or a script or the site draws the list): no itemMapping then — " +
              "mark each item in the markup with data-ga-item=\"<item_id>\" and data-ga-item-<param> (name, category, price, quantity …); a list element with data-ga-event=\"view_item_list\" data-ga-on=\"view\" " +
              "is sent when it comes into view with every item inside it, and a click sends the one item nearest to it. Event-level values such as the list's name go on the element as data-ga-param-item_list_name=\"…\". " +
              "Unset: the entry itself is the one item. In the liquid, put data-ga-item=\"<item_id>\" on each card so a click sends only that item. " +
              "A click event fires on a click of the element that carries data-ga-event=\"<event>\"; data-ga-on=\"submit\" on a <form> fires it on submit instead, and " +
              "data-ga-on=\"signal\" only when the site's script dispatches new CustomEvent(\"prina:ga\", { bubbles: true, detail: { params: { … } } }) from it — e.g. once a form was sent; params are added to the event. " +
              "Inside the trigger, an element marked data-ga-param=\"<name>\" (default: its name) adds its value to the event — a control's value, a checkbox as true/false, the chosen radio; " +
              "only marked elements are read, so do not mark a field that holds personal data. " +
              "The trigger can carry values of its own: data-ga-param-<name>=\"<value>\" attributes on it (<a data-ga-event=\"file_download\" data-ga-param-file_name=\"x.pdf\">). " +
              "A form's submit is sent only if it got past the form's own handlers — a form script should stop the event (stopPropagation) for a submit it refuses, and only then.",
          },
        },
        required: ["event"],
      },
    },
  },
};
const CSS = { type: "string", description: "style.css — the whole file", maxLength: 200_000 };
const JS = {
  type: "string",
  description: "script.js — the whole file. Omit to keep the current script. Changing it needs the template-script permission.",
  maxLength: 200_000,
};
const VERSION = { type: "integer", minimum: 1, description: "A version number from the *_get tool's `versions`" };

export function addMarkupTools(add: (tool: McpToolDef, handler: Handler) => void, ctx: CommandCtx): void {
  // ── a content type's template ──
  add(
    {
      name: "template_get",
      description:
        "Read a content type's markup: the live version (`current`: liquid, css, js — null when the type has no template yet) " +
        "and the list of earlier versions.",
      inputSchema: { type: "object", properties: { uid: TYPE_UID }, required: ["uid"] },
    },
    (args) => templateGet.run({ typeUid: args.uid }, ctx),
  );
  add(
    {
      name: "template_save",
      description:
        "Write a content type's markup — template.liquid and style.css, and optionally script.js and the analytics events. Each file is sent whole. " +
        "It is saved as a new version and that version is live at once (delivery ?format=html and embeds use it); " +
        "go back with template_activate. Check the result with template_preview first when unsure. " +
        TEMPLATE_SCOPE,
      inputSchema: {
        type: "object",
        properties: { uid: TYPE_UID, liquid: LIQUID, css: CSS, js: JS, events: { ...EVENTS, description: `${EVENTS.description} Omit to keep the current events.` } },
        required: ["uid", "liquid", "css"],
      },
    },
    ({ uid, ...rest }) => templateSave.run({ ...rest, typeUid: uid }, ctx),
  );
  add(
    {
      name: "script_check",
      description:
        "Check a script against the workspace's script policy — saves nothing. Pass `js` (judged as the type `uid` or the `partial` named, if any), " +
        "or name a type / partial to check its live script. The answer sorts what the script uses: nothing to declare (its own block), `capabilities` the " +
        "policy must open (page.query, page.scroll, page.events, page.overlay, nav, net, storage, html, embed, device), `forbidden` (eval, cookies, " +
        "document.write, globals, prototype patching, parent/top) and `undecided` (dynamic access it cannot follow) — each with its line. " +
        "Use it before template_save / partial_save: under an enforcing policy a script that does not fit is refused.",
      inputSchema: { type: "object", properties: { uid: TYPE_UID, partial: PARTIAL, js: JS } },
    },
    (args) => scriptCheck.run({ ...(args.uid ? { typeUid: args.uid } : {}), ...(args.partial ? { partial: args.partial } : {}), ...(args.js !== undefined ? { js: args.js } : {}) }, ctx),
  );
  add(
    {
      name: "template_events_get",
      description:
        "Read a content type's analytics events (GA4 dataLayer — what a GTM container on the site picks up): the events that are set, " +
        "and what can be set — `catalog` (the standard events with their group and trigger), `itemParams`, the type's `fields`, and " +
        "`itemSources` (the relation and component fields items can come from, with the fields of what they hold).",
      inputSchema: { type: "object", properties: { uid: TYPE_UID }, required: ["uid"] },
    },
    (args) => templateEventsGet.run({ typeUid: args.uid }, ctx),
  );
  add(
    {
      name: "template_events_set",
      description:
        "Set a content type's analytics events (GA4 dataLayer) without touching its markup — saved as a new template version, live at once. " +
        "The whole configuration is sent; an empty `events` list turns them off. The type needs a template first (template_save). " +
        "Rejected when a GA4 requirement is unmet (an event with items but no item_id mapping, a purchase without transaction_id or value, a promotion without a name or id). " +
        "For a page that lists things, set `itemsFrom` on the event to the relation or component field that holds them — every element becomes an item.",
      inputSchema: { type: "object", properties: { uid: TYPE_UID, events: EVENTS }, required: ["uid", "events"] },
    },
    (args) => templateEventsSet.run({ typeUid: args.uid, events: args.events }, ctx),
  );
  add(
    {
      name: "template_activate",
      description: "Make an earlier version of a content type's markup the live one.",
      inputSchema: { type: "object", properties: { uid: TYPE_UID, version: VERSION }, required: ["uid", "version"] },
    },
    (args) => templateSetCurrent.run({ typeUid: args.uid, version: args.version }, ctx),
  );
  add(
    {
      name: "template_preview",
      description:
        "Render a content type's markup without saving anything: with an entry (`entryId`) or with values given here, " +
        "and with the live template or with `liquid` / `css` given here. Returns the HTML — use it to check markup before template_save.",
      inputSchema: {
        type: "object",
        properties: {
          uid: TYPE_UID,
          entryId: { type: "string", format: "uuid", description: "Render this entry. Omit to render `values` as an unsaved entry." },
          values: { type: "object", description: "Field values to render instead of the entry's own" },
          locale: { type: "string", description: "Locale of an unsaved entry" },
          liquid: { ...LIQUID, description: "Markup to try — omit to use the live template" },
          css: { ...CSS, description: "Styles to try — omit to use the live ones" },
          populate: { type: "boolean", description: "Inline relations and media, as delivery ?populate=1 does" },
        },
        required: ["uid"],
      },
    },
    ({ uid, ...rest }) => templateRenderPreview.run({ ...rest, typeUid: uid }, ctx),
  );

  // ── partials (and with them, a component's markup) ──
  add(
    {
      name: "partial_list",
      description: "List the partials: name, live version, and whether each is a component's markup.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => partialList.run({}, ctx),
  );
  add(
    {
      name: "partial_get",
      description: "Read a partial: the live version (liquid, css, js) and the list of earlier versions. A component's markup is the partial named by its uid.",
      inputSchema: { type: "object", properties: { name: PARTIAL }, required: ["name"] },
    },
    (args) => partialGet.run({ name: args.name }, ctx),
  );
  add(
    {
      name: "partial_save",
      description:
        "Write a partial — template.liquid, and optionally style.css and script.js (omitted files keep their current content). " +
        "Each file is sent whole; the new version is live at once. Templates include it with {% render 'name' %}. " +
        "To give a component its markup, use the component's uid as the name: the component's Markup is switched on if it was off. " +
        PARTIAL_SCOPE,
      inputSchema: {
        type: "object",
        properties: { name: PARTIAL, liquid: LIQUID, css: { ...CSS, description: "style.css — the whole file. Omit to keep the current styles." }, js: JS },
        required: ["name", "liquid"],
      },
    },
    async (args) => {
      // a component whose Markup is off refuses its partial — writing markup for it is the request to switch it on
      const components = (await componentList.run({}, ctx)) as Array<{ uid: string; options?: { markup?: boolean } | null }>;
      const component = components.find((c) => c.uid === args.name);
      let switchedOn = false;
      if (component && component.options?.markup !== true) {
        await componentUpdate.run({ uid: component.uid, options: { markup: true } }, ctx);
        switchedOn = true;
      }
      const saved = await partialSave.run(args, ctx);
      return { ...(saved as object), component: component ? component.uid : null, ...(switchedOn ? { componentMarkupSwitchedOn: true } : {}) };
    },
  );
  add(
    {
      name: "partial_activate",
      description: "Make an earlier version of a partial the live one.",
      inputSchema: { type: "object", properties: { name: PARTIAL, version: VERSION }, required: ["name", "version"] },
    },
    (args) => partialSetCurrent.run({ name: args.name, version: args.version }, ctx),
  );
  add(
    {
      name: "partial_render",
      description:
        "Render a partial with sample values without saving anything — with the live markup, or with `liquid` / `css` given here. " +
        "Returns the HTML. For a component's markup, `values` are the component's field values. A partial that is not saved yet can be tried by passing `liquid`.",
      inputSchema: {
        type: "object",
        properties: {
          name: PARTIAL,
          values: { type: "object", description: "The value the partial is rendered with — it becomes `blk` in the liquid" },
          liquid: { ...LIQUID, description: "Markup to try — omit to use the live version" },
          css: { ...CSS, description: "Styles to try — omit to use the live ones" },
        },
        required: ["name"],
      },
    },
    (args) => partialRender.run(args, ctx),
  );
  add(
    {
      name: "partial_delete",
      description:
        "Delete a partial and all its versions. Templates that render it show nothing in its place; a component whose markup it was keeps its fields.",
      inputSchema: { type: "object", properties: { name: PARTIAL }, required: ["name"] },
    },
    (args) => partialDelete.run({ name: args.name }, ctx),
  );
}
