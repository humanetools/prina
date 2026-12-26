/** Operation declarations — entries, publish, import, assets, templates */
import {
  entryCreate,
  entryList,
  entryDismissSourceChanges, entryUpdate,
} from "../../modules/entry/commands.js";
import { entryTransition } from "../../modules/entry/transition-commands.js";
import { entrySetSeo } from "../../modules/entry/seo.js";
import { entrySetTaxonomies } from "../../modules/entry/document-commands.js";
import { importExecute, importParse, importValidate } from "../../modules/import/commands.js";
import { assetList, assetReplaceFile, assetRequestUpload, assetUpdate } from "../../modules/asset/commands.js";
import { assetFolderCreate, assetFolderRename } from "../../modules/asset/folder-commands.js";
import { assetSetTaxonomies } from "../../modules/asset/taxonomy-commands.js";
import { entryAiTranslate } from "../../modules/ai/translate-commands.js";
import { templateEventsSet, templateRenderPreview, templateSave } from "../../modules/template/commands.js";
import { scriptCheck } from "../../modules/template/script-gate.js";
import { partialRender, partialSave } from "../../modules/template/partial-commands.js";
import { draftTokenIssue } from "../routes/templates.js";
import type { OpDecl } from "./types.js";

const ENT = "content";
const IMP = "import";
const AST = "assets";
const TPL = "templates";

const FILTER_PARAM = {
  name: "filter[field]",
  description: "Exact-match value filter, repeatable (`filter[status_label]=final`). ANDed.",
};

export const CONTENT_OPS: OpDecl[] = [
  {
    method: "GET", path: "/api/content/:typeUid", tag: ENT, summary: "List entries", input: entryList.input, omit: ["filter"], query: [FILTER_PARAM], perType: true,
    description: "Drafts included — this is the management plane. For published-only reads use `/delivery/*`. A published entry with saved changes is listed as its working copy (`draftStatus` set); `status=modified` lists only those. `status=source_changed` lists entries (with `documents=1`: documents) that have a language version whose source text — the default language — was published with other values since; each such row carries `sourceChanged[]`: { id, locale, fields }. Narrow by classification with `taxonomy=<taxonomyUid>:<node.path>` (same rule as `/delivery/*` and `/api/assets`), and ask for `include=taxonomies` to get every row's taxonomy nodes in this one call.",
    returns: "{ items[], pagination: { page, pageSize, total, pageCount } } — with `include=taxonomies` each item also carries taxonomies[]: { nodeId, name, path, taxonomy, attributes, entryComponentUid, entryComponentValues }",
  },
  {
    method: "POST", path: "/api/content/:typeUid", tag: ENT, summary: "Create an entry", input: entryCreate.input, status: 201, perType: true,
    description: "Creates a draft. Pass `documentId` + `locale` to add a locale variant of an existing document.",
    returns: "The created entry (id, documentId, locale, status, values, …)",
  },
  {
    method: "GET", path: "/api/content/:typeUid/:id", tag: ENT, summary: "Get an entry", perType: true,
    query: [{ name: "published", description: "`1` = what is on the site instead of the working copy. Differs only for a published entry with saved changes (`entry.draftStatus` set)." }],
    description: "The working copy — what the editors see. For a published entry with saved changes that are not on the site yet, `entry.status` is `published`, `entry.draftStatus` says where those changes stand (`draft`, `review`, `approved`) and `values`/`seo` are the saved changes.",
    returns: "{ entry, effectiveValues, completeness, advisories, variants[], sourceChanges } — sourceChanges (null when there are none): { entryId, locale, changes[]: { field, state: open | edited, was, now, at, by } }, the fields the default-language version was published with other values in since this version was last in step with it; `$seo.<key>` for the SEO record",
  },
  {
    method: "PUT", path: "/api/content/:typeUid/:id", tag: ENT, summary: "Update an entry", input: entryUpdate.input, perType: true,
    description: "`values` is merged into the stored values — send only the fields that change. Saving a PUBLISHED entry does not change the site: the result is kept as its saved changes (`entry.draftStatus` becomes `draft`) and goes live with `POST …/transition { \"to\": \"published\" }`. Saved changes equal to what is live are dropped (`draftStatus` null). `publish: true` saves and publishes in one call — the ordinary transition to `published` (Publish permission, workflow rules, required fields); when it is refused nothing is saved.",
    returns: "The updated entry (the working copy)",
  },
  { method: "DELETE", path: "/api/content/:typeUid/:id", tag: ENT, summary: "Delete an entry", perType: true, returns: "{ id }" },
  { method: "PUT", path: "/api/content/:typeUid/:id/seo", tag: ENT, summary: "Replace the entry's SEO record", input: entrySetSeo.input, returns: "{ entry, version }", description: "On a published entry the record joins its saved changes and reaches the site when they are published." },
  {
    method: "POST", path: "/api/content/:typeUid/:id/discard-draft", tag: ENT, summary: "Throw away a published entry's saved changes", perType: true,
    description: "What is on the site stays as it is. 422 when the entry has no saved changes.",
    returns: "{ entry, version, discardedStatus }",
  },
  {
    method: "POST", path: "/api/content/:typeUid/:id/source-changes/dismiss", tag: ENT, summary: "Dismiss source change notices of a language version", input: entryDismissSourceChanges.input, perType: true,
    description: "For when the default language changed and this version needs no change. Values and status stay as they are. Without `fields` every open notice of the entry goes. `undo: true` brings back what was dismissed.",
    returns: "{ id, fields[] }",
  },
  { method: "POST", path: "/api/content/:typeUid/:id/duplicate", tag: ENT, summary: "Duplicate an entry as a new draft", status: 201, returns: "The new entry" },
  {
    method: "GET", path: "/api/content/:typeUid/:id/traverse", tag: ENT, summary: "Walk the relation graph from an entry",
    query: [
      { name: "path", description: "Dot-separated relation chain, e.g. `series.brand`" },
      { name: "depth", description: "Expand every relation N hops (when `path` is not given)", schema: { type: "integer" } },
      { name: "published", description: "`1` = published targets only" },
    ],
    returns: "{ start, mode, depth, nodes[], edges[], targets[], truncated }",
  },
  { method: "GET", path: "/api/content/:typeUid/:id/jsonld-preview", tag: ENT, summary: "JSON-LD of an entry, drafts included", returns: "{ jsonld, status }" },
  { method: "GET", path: "/api/content/:typeUid/document/:documentId", tag: ENT, summary: "All locale variants of a document", returns: "Array of entries sharing the documentId" },
  { method: "PUT", path: "/api/content/:typeUid/:id/taxonomies", tag: ENT, summary: "Replace the entry's taxonomy attachments", input: entrySetTaxonomies.input, returns: "{ entryId, attached }", description: "`attachments` is the full set (≤ 1,000) — `[]` detaches everything. `entryComponentValues` is validated against the node's entry component." },
  {
    method: "POST", path: "/api/content/:typeUid/:id/translate", tag: ENT, summary: "AI-translate an entry into one missing locale, or translate chosen fields again", input: entryAiTranslate.input, omit: ["sourceEntryId"], status: 201,
    description: "Creates a DRAFT sibling of the entry in `targetLocale` with its text translated by the workspace's AI provider (BYOK — the cost is the workspace's). Publishing stays a separate, human step. One locale per call; an existing locale is never overwritten (409). Taxonomy attachments are copied. `fields` narrows what is translated (logical paths such as `title`, `seo.meta_title`; default: the type's localizable text); `includeSeo=false` leaves the SEO record as is. `mode: \"update\"` translates only `fields` again into the EXISTING `targetLocale` version and writes them over its values (blocks paired by `_id`); every other value, the status and the taxonomy stay — a published version shows the new text at once, `dryRun: true` returns the result without saving. In that mode SEO is left alone unless `includeSeo: true`. The call lasts as long as the model takes — allow 120 s.",
    returns: "{ entry, translatedFields[], segmentCount, issues[], saved } — `entry.aiDraft` records the source entry, source locale and model; `issues` lists segments kept untranslated or trimmed to a field's maxLength",
    errors: { "400": "AiNotConfigured", "502": "AiProvider" },
  },
  {
    method: "GET", path: "/api/content/:typeUid/:id/versions", tag: ENT, summary: "Version history of an entry",
    description: "Present only on editions that include version history.", returns: "Array of versions (version, status, createdAt, actor, …)",
  },
  {
    method: "POST", path: "/api/content/:typeUid/:id/versions/:version/restore", tag: ENT, summary: "Restore a version as the current draft",
    description: "Present only on editions that include version history.", returns: "The restored entry",
  },
  {
    method: "POST", path: "/api/content/:typeUid/:id/transition", tag: "publish", summary: "Move an entry through the workflow (publish, unpublish, …)", input: entryTransition.input, perType: true,
    description: "`to` is an entry status (`draft`, `review`, `approved`, `published`); which moves are allowed depends on the workspace's workflow. A transition the workflow does not allow from the current state answers 422 and names the allowed targets in `error.message`; publishing with incomplete required fields answers 422 with `error.details.missing`. A published entry with saved changes (`draftStatus` set): the move applies to those changes — `published` puts them on the site (re-publish), `review`/`approved` move them along with the same role rules, `draft` sends them back from review/approved. `draft` on a published entry whose changes are not in review takes it off the site; `unpublish: true` always does (the working copy is what remains).",
    returns: "{ entry, version, from, to, revision } — `from` is where the working copy stood; `revision` is true when the move was made on a published entry's saved changes",
  },
  {
    method: "POST", path: "/api/delivery/draft-token", tag: ENT, summary: "Issue a delivery draft token", input: draftTokenIssue.input,
    description: "The token (`dt1…`) goes on `/delivery/*` requests as `?draft=` to include unpublished entries in previews.",
    returns: "{ token, expiresAt }",
  },

  { method: "POST", path: "/api/import/parse", tag: IMP, summary: "Parse an uploaded sheet (CSV / XLSX) into rows", input: importParse.input, returns: "{ sheetName, columns[], columnSamples, rows[], totalRows, truncated }" },
  { method: "POST", path: "/api/import/validate", tag: IMP, summary: "Validate mapped rows against a content type", input: importValidate.input, returns: "{ total, validCount, errors[] }" },
  { method: "POST", path: "/api/import/execute", tag: IMP, summary: "Create entries from mapped rows", input: importExecute.input, returns: "Bulk-create report (created ids, per-row errors)" },

  { method: "GET", path: "/api/assets", tag: AST, summary: "List assets", input: assetList.input, returns: "{ items[], pagination: { page, pageSize, total } }" },
  { method: "GET", path: "/api/assets/folders", tag: AST, summary: "List asset folders", description: "Plain paths — empty folders and ancestors included. For names, parents and counts use `/api/assets/folder-tree`.", returns: "Array of folder paths" },
  {
    method: "GET", path: "/api/assets/folder-tree", tag: AST, summary: "Asset folder tree",
    description: "Flat and path-ordered (parents first) — assemble the tree from `parent`. `count` is the number of assets directly in the folder.",
    returns: "{ items: [{ path, name, parent, count }], rootCount, total }",
  },
  {
    method: "POST", path: "/api/assets/folders", tag: AST, summary: "Create a folder", input: assetFolderCreate.input, status: 201,
    description: "Missing ancestors are created too (`/a/b/c` creates `/a` and `/a/b`). 409 when the folder exists.",
    returns: "{ path }",
  },
  {
    method: "PATCH", path: "/api/assets/folders", tag: AST, summary: "Rename or move a folder", input: assetFolderRename.input,
    description: "Rewrites the path of the folder, its subfolders and the assets inside. 409 when `newPath` exists, 422 when it lies inside `path`.",
    returns: "{ path, previousPath, movedAssets }",
  },
  {
    method: "DELETE", path: "/api/assets/folders", tag: AST, summary: "Delete an empty folder",
    query: [{ name: "path", description: "Folder path, e.g. `/products/2026`" }],
    description: "Only while no asset is filed in the folder or anywhere under it (409 otherwise). Empty subfolders are removed with it.",
    returns: "{ path, removed[] }",
  },
  {
    method: "POST", path: "/api/assets/uploads", tag: AST, summary: "Start an upload (step 1 of 3)", input: assetRequestUpload.input, status: 201,
    description: "Upload flow: ① this call returns the asset row and `upload` = { url, method, headers?, expiresIn } — a presigned target (a relative url means this host). ② Send the file bytes there with that method and those headers. ③ `POST /api/assets/{id}/confirm`. Until confirmed the asset is not usable in media fields.",
    returns: "{ asset, upload: { url, method, headers?, expiresIn } }",
  },
  { method: "POST", path: "/api/assets/:id/confirm", tag: AST, summary: "Confirm an upload (step 3 of 3)", returns: "The asset with dimensions / metadata filled in (422 when the file is not in storage yet)" },
  {
    method: "POST", path: "/api/assets/:id/replace", tag: AST, summary: "Replace an asset's file", input: assetReplaceFile.input, omit: ["id"],
    description: "Start an upload for the new file (`POST /api/assets/uploads`) and send its bytes, then call this with that upload's asset id instead of confirming it. The asset keeps its id — so its `/delivery/assets/{id}` address and every entry that uses it — its folder, taxonomies and alt text. The new file must be of the same kind (an image for an image; a PDF for a PDF). Browsers and CDNs may show the old file for up to an hour.",
    returns: "The updated asset plus replaced: { filename, size } (422 for a file of another kind, or when the upload has not arrived)",
  },
  { method: "POST", path: "/api/assets/:id/analyze", tag: AST, summary: "Re-run image analysis (contrast, dominant colors)", returns: "The updated asset" },
  { method: "GET", path: "/api/assets/:id", tag: AST, summary: "Get an asset", returns: "The asset plus { usages[], taxonomies[], deletable, renditions, downloadUrl (inline), attachmentUrl (saves as the original filename) }" },
  { method: "PATCH", path: "/api/assets/:id", tag: AST, summary: "Update asset metadata — alt text, folder (move)", input: assetUpdate.input, returns: "The updated asset" },
  {
    method: "PUT", path: "/api/assets/:id/taxonomies", tag: AST, summary: "Replace the asset's taxonomy attachments", input: assetSetTaxonomies.input,
    description: "`nodeIds` is the full set (≤ 1,000) — `[]` detaches everything. Assets share the taxonomies entries use; find assets by node with `GET /api/assets?taxonomy=`.",
    returns: "{ assetId, filename, taxonomies[] }",
  },
  { method: "DELETE", path: "/api/assets/:id", tag: AST, summary: "Delete an asset", description: "409 while entries still reference it.", returns: "{ id, filename }" },
  {
    method: "PUT", path: "/api/assets/local-upload", tag: AST, summary: "Presigned upload target of the local storage adapter (step 2 of 3)",
    description: "Exists only when the instance stores files locally (no S3). Do not build this URL yourself — use `upload.url` from step 1, which carries the signature.",
    query: [
      { name: "key", description: "Storage key (from `upload.url`)" },
      { name: "expires", description: "Expiry (from `upload.url`)" },
      { name: "sig", description: "HMAC signature (from `upload.url`)" },
    ],
    rawBody: { contentType: "application/octet-stream", description: "The file bytes" },
    returns: "{ ok, size }",
  },
  { method: "GET", path: "/api/assets/raw/:key", tag: AST, summary: "Original file (local storage adapter only)", returns: "The file bytes" },

  { method: "GET", path: "/api/templates/:typeUid", tag: TPL, summary: "Get the render template of a content type", returns: "{ current, versions[], canEditScript }" },
  { method: "PUT", path: "/api/templates/:typeUid", tag: TPL, summary: "Save the template as a new version", input: templateSave.input, returns: "The saved template version" },
  { method: "POST", path: "/api/templates/:typeUid/versions/:version/activate", tag: TPL, summary: "Make a saved version current", returns: "The activated version" },
  {
    method: "GET", path: "/api/templates/script-contract", tag: TPL, summary: "The script contract and this workspace's script policy",
    description: "What a script Prina delivers may do: inside its own block without asking; `capabilities` are what the workspace's script policy (`settings.scripts`) can open; `forbidden` is never open. The policy is set with PUT /api/workspace-settings `{ settings: { scripts: { mode: off|report|enforce, allow[], grants{ \"type:<uid>\"|\"partial:<name>\": [] }, origins{ net[], embed[] }, strict, run: page|runner, scope: block|content, raw: allow|sanitize|sandbox } } }`. `mode` is the check at save; `run: \"runner\"` also hands the scripts to `/delivery/script-runner.js` on the site.",
    returns: "{ capabilities{ name: description }, forbidden{ rule: description }, policy }",
  },
  {
    method: "GET", path: "/api/templates/script-report", tag: TPL, summary: "Every script of the workspace held against the script policy",
    description: "The live script of each content type's template and of each partial that has one: what it uses (`needs`), what the policy has not opened for it (`missing`), what is never allowed (`forbidden`). Scripts that do not fit come first.",
    returns: "{ policy, capabilities, forbidden, units[{ unit, kind: type|partial, name, label, chars, needs[], missing[], forbidden[], undecided, parseError, ok, issues[] }] }",
  },
  {
    method: "POST", path: "/api/templates/script-check", tag: TPL, summary: "Check a script against the script policy — saves nothing", input: scriptCheck.input,
    description: "With `js`: that code, judged as the type (`typeUid`) or partial (`partial`) named, if any. Without `js`: the live script of that type or partial. Answers while the policy is off too — that is how to see what turning it on would say. The check reads code as written: it does not follow dynamic access (`window[name]`), which it lists under `undecided`.",
    returns: "{ mode, unit, ok, issues[], needs[], granted[], missing[], capabilities[{ capability, api, line, column }], forbidden[{ rule, api, line, column }], undecided[{ api, line, column }], parseError }",
  },
  { method: "GET", path: "/api/templates/:typeUid/script-check", tag: TPL, summary: "Check the live script of a content type", returns: "{ mode, unit, ok, issues[], needs[], granted[], missing[], capabilities[{ capability, api, line, column }], forbidden[{ rule, api, line, column }], undecided[{ api, line, column }], parseError }" },
  { method: "GET", path: "/api/templates/partials/:name/script-check", tag: TPL, summary: "Check the live script of a partial", returns: "{ mode, unit, ok, issues[], needs[], granted[], missing[], capabilities[{ capability, api, line, column }], forbidden[{ rule, api, line, column }], undecided[{ api, line, column }], parseError }" },
  {
    method: "GET", path: "/api/templates/:typeUid/events", tag: TPL, summary: "Get the analytics events of a content type — and what can be set",
    description: "GA4 dataLayer events of the type (standard events only). `events[]`: `{ event, params, itemMapping, valueField, itemsFrom }` — `itemMapping` maps a GA4 item parameter to a field (`{ item_id: 'sku' }`); `itemsFrom` names a relation or component field of the type whose elements become the items (the mapping then reads the element's fields), unset = the entry itself is the one item; `\"@markup\"` = the items are read off the page (`data-ga-item=\"<item_id>\"` elements with `data-ga-item-<param>` attributes; a `data-ga-on=\"view\"` trigger is sent when it comes into view). Rendered pages push view events when drawn and click events from `data-ga-event=\"<event>\"` elements; with several items, `data-ga-item=\"<item_id>\"` on the pressed card narrows the push to that item. A list of the type (`?format=html`) pushes one item per listed entry.",
    returns: "{ typeUid, hasTemplate, templateVersion, events, currency, catalog[{ event, group, trigger }], itemParams[], fields[{ name, type }], itemSources[{ field, kind, of, fields[] }] }",
  },
  {
    method: "PUT", path: "/api/templates/:typeUid/events", tag: TPL, summary: "Set the analytics events of a content type (the markup stays)",
    description: "Saved as a new template version with the same markup. 409 when the type has no template yet. Rejected (422) when a GA4 requirement is unmet: events with items need an item_id mapping; purchase/refund need a value (a value field, or `itemsFrom` with a price mapping), a currency and `params.transaction_id`; promotion events a promotion_id or promotion_name. Other shopping events may be saved without a value — they are sent without value and currency. General events (search, file_download, select_content …) and lead events carry no items.",
    input: templateEventsSet.input, returns: "{ typeUid, templateVersion, events }",
  },
  {
    method: "POST", path: "/api/templates/:typeUid/preview", tag: TPL, summary: "Render an entry with a (possibly unsaved) template", input: templateRenderPreview.input,
    description: "Stores nothing — a read for access purposes. `values` renders an unsaved tree in place of the entry's values; `edit` uses the authoring-marked partial variants. `assets` are the workspace's preview assets (settings.previewAssets — single-type text fields such as site CSS) with their current text, drafts included, for the admin preview to inline.", returns: "{ html, css, head, checks[], assets: [{ type, field, as, body, missing? }] }",
  },
  // Template partials (39-IMPL) — fragments a page template pulls in with {% render 'name' with blk as blk %}
  { method: "GET", path: "/api/templates/partials", tag: TPL, summary: "List template partials (current versions)", returns: "[{ name, version, hasEditVariant, hasCss, hasJs, component, enabled, updatedAt }]",
    description: "A partial named exactly like a component uid is that component's markup (`component: true`); it is reachable by `{% render %}` only while the component's `options.markup` is on (`enabled`)." },
  { method: "GET", path: "/api/templates/partials/:name", tag: TPL, summary: "Get a partial (liquid, css, js) with its version list", returns: "{ current, versions[] }" },
  { method: "PUT", path: "/api/templates/partials/:name", tag: TPL, summary: "Save a partial (liquid, css, js) as a new version", input: partialSave.input, returns: "The saved partial version",
    description: "For a component's markup the name is the component uid and `options.markup` must be on — otherwise 409 COMPONENT_MARKUP_DISABLED. `css` and `js` default to the previous version when omitted." },
  { method: "POST", path: "/api/templates/partials/:name/versions/:version/activate", tag: TPL, summary: "Make a saved partial version current", returns: "The activated version" },
  { method: "DELETE", path: "/api/templates/partials/:name", tag: TPL, summary: "Delete a partial (every version)", returns: "{ name, deleted }" },
  {
    method: "POST", path: "/api/templates/partials/:name/render", tag: TPL, summary: "Render one partial with a block value → { html, css, assets }", input: partialRender.input,
    description: "Stores nothing — a read for access purposes. `values` becomes `blk` in the partial scope; `liquid` renders unsaved source.", returns: "{ html }",
  },
];
