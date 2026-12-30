import type { ContentTypeKind, FieldType } from "./enums.js";

/**
 * Content type definition (JSONB) structure — single source of truth for schemas (Absolute Principle 3).
 * JSON Schema → REST validation, OpenAPI, and MCP tool schemas are all derived from this definition.
 */

/** Properties common to all field definitions */
export interface BaseFieldDef {
  /** Field API key (the key in the values JSONB) */
  name: string;
  type: FieldType;
  /** Display name in Admin */
  label?: string;
  description?: string;
  required?: boolean;
  /** Whether the value is independent per locale (document-level i18n, §2.3) */
  localized?: boolean;
  /** Completeness score weight (default 1) */
  completenessWeight?: number;
  /** ISO time the field was added to an existing definition (server-stamped, 56-IMPL) — absent for original fields */
  addedAt?: string;
  /**
   * The value is filled by an integration (another system is its source), not typed by an editor: the admin
   * shows it read-only. The API takes values for it as for any field — that is how the integration writes.
   */
  managed?: boolean;
  /** The source's name, shown beside the field ("Managed in <managedBy>") */
  managedBy?: string;
  /**
   * Whether the value goes into the entry's search text (FTS and semantic search). Text-like fields
   * (text, rich text, uid, enum, media alt) are in unless this is `false`; a JSON field only when `true` —
   * its keys and values are written out as "key: value" lines.
   */
  searchable?: boolean;
  /**
   * On a form type (76-IMPL): a field the people handling submissions fill in (status, a note). A visitor's
   * submission never sets it — a value sent for it is dropped. Fields without it are what the visitor sends.
   */
  internal?: boolean;
}

export interface TextFieldDef extends BaseFieldDef {
  type: FieldType.Text;
  /**
   * System meaning of the field (57-IMPL) — `subject`: what the entry is about. Two current entries of
   * one type with the same subject contradict each other; the knowledge surface reports it.
   */
  role?: "subject" | "summary";
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /**
   * What the text has to be (76-IMPL) — checked whenever a value is saved. A frontend drawing an input
   * for the field can pick its kind from it (`<input type="email">`).
   */
  format?: TextFormat;
  /** Single-line/multi-line UI hint */
  multiline?: boolean;
  unique?: boolean;
}

export const TEXT_FORMATS = ["email", "url", "tel"] as const;
export type TextFormat = (typeof TEXT_FORMATS)[number];

export interface UidFieldDef extends BaseFieldDef {
  type: FieldType.Uid;
  /**
   * System meaning of the field (57-IMPL) — `subject`: what the entry is about. Two current entries of
   * one type with the same subject contradict each other; the knowledge surface reports it.
   */
  role?: "subject";
  /** Source field to derive the value from — when saved empty, the slug is generated from this field's value */
  targetField?: string;
}

export interface RichtextFieldDef extends BaseFieldDef {
  type: FieldType.Richtext;
}

export interface NumberFieldDef extends BaseFieldDef {
  type: FieldType.Number;
  min?: number;
  max?: number;
  integer?: boolean;
}

export interface BooleanFieldDef extends BaseFieldDef {
  type: FieldType.Boolean;
}

export interface DateFieldDef extends BaseFieldDef {
  type: FieldType.Date;
  /**
   * System meaning of the date (57-IMPL) — the entry holds from `valid_from` and through `valid_until`.
   * Outside that span the knowledge surface no longer treats the entry as current.
   */
  role?: "valid_from" | "valid_until";
  /** date | datetime */
  withTime?: boolean;
}

export interface EnumFieldDef extends BaseFieldDef {
  type: FieldType.Enum;
  /**
   * System meaning of the field (57-IMPL) — `subject`: what the entry is about. Two current entries of
   * one type with the same subject contradict each other; the knowledge surface reports it.
   */
  role?: "subject";
  options: string[];
  /**
   * Several options at once (76-IMPL): the value is a list of options, each at most once — what a
   * group of checkboxes sends. Without it the value is one option.
   */
  multiple?: boolean;
  /** One of `options`: the value a new entry or block starts with when none is given (not with `multiple`) */
  default?: string;
}

export interface JsonFieldDef extends BaseFieldDef {
  type: FieldType.Json;
}

export interface MediaFieldDef extends BaseFieldDef {
  type: FieldType.Media;
  multiple?: boolean;
  /** Min/max count when multiple — basis for completeness messages like "2 images missing" */
  min?: number;
  max?: number;
  allowedMimeTypes?: string[];
  /** Surface an alt-text input next to the picker in Content Manager (a11y, WCAG 1.1.1) */
  altText?: boolean;
}

export interface RelationFieldDef extends BaseFieldDef {
  /** System meaning of the relation (57-IMPL) — `supersedes`: this entry replaces its target */
  role?: "supersedes" | "part_of";
  type: FieldType.Relation;
  /** Target content type uid */
  target: string;
  relationKind: "oneToOne" | "oneToMany" | "manyToOne" | "manyToMany";
  /** KG placeholder (Absolute Principle 5): semantic predicate — v1 only stores it; the feature lands in Phase 9 */
  predicate?: string;
  /** Inverse predicate — when writeInverse is on, emitted under this name in the target entry's JSON-LD */
  inversePredicate?: string;
  writeInverse?: boolean;
}

export interface TaxonomyFieldDef extends BaseFieldDef {
  type: FieldType.Taxonomy;
  /** Taxonomy uid the node(s) must belong to */
  taxonomy: string;
  multiple?: boolean;
  /** populate: levels of children inlined under each node (0 = node only, max 5) */
  depth?: number;
}

export interface ComponentFieldDef extends BaseFieldDef {
  type: FieldType.Component;
  /** Target component uid */
  component: string;
  repeatable?: boolean;
  min?: number;
  max?: number;
  /**
   * JSON-LD (41-IMPL): the schema.org property this field takes on the parent node (`offers`,
   * `mainEntity`, `hasPart`). Each value becomes a node of its component (see SemanticMapping).
   * Absent = legacy `additionalProperty` flattening.
   */
  predicate?: string;
}

export interface DynamicZoneFieldDef extends BaseFieldDef {
  type: FieldType.DynamicZone;
  /** Allowed component uid list */
  components: string[];
  min?: number;
  max?: number;
  /** JSON-LD (41-IMPL): property on the parent node that receives the blocks as nodes — see ComponentFieldDef.predicate */
  predicate?: string;
  /**
   * How deep blocks may nest (39-IMPL): a block's component may itself hold a dynamic zone, whose
   * blocks may hold another, ... up to this many levels. Default DYNAMIC_ZONE_DEFAULT_MAX_DEPTH.
   */
  maxDepth?: number;
  /**
   * Fixed structure (39-IMPL): authoring tools render the zone but do not let authors add, remove
   * or reorder its blocks. The API still accepts writes - this is a UI contract, not a permission.
   */
  locked?: boolean;
}

/** Key of the stable per-block id inside a dynamic-zone block (39-IMPL) - assigned on save if absent */
export const DYNAMIC_ZONE_BLOCK_ID = "_id";
/** Default nesting limit of dynamic zones (39-IMPL) */
export const DYNAMIC_ZONE_DEFAULT_MAX_DEPTH = 3;

export interface VariantAxisFieldDef extends BaseFieldDef {
  type: FieldType.VariantAxis;
  /** Axis definitions: [{ name: "Color", options: ["Red","Blue"] }] (§2.8) */
  axes: Array<{ name: string; options: string[] }>;
}

export type FieldDef =
  | TextFieldDef
  | UidFieldDef
  | RichtextFieldDef
  | NumberFieldDef
  | BooleanFieldDef
  | DateFieldDef
  | EnumFieldDef
  | JsonFieldDef
  | MediaFieldDef
  | RelationFieldDef
  | TaxonomyFieldDef
  | ComponentFieldDef
  | DynamicZoneFieldDef
  | VariantAxisFieldDef;

/** Full structure of the content_types.definition JSONB */
export interface ContentTypeDefinition {
  fields: FieldDef[];
  /** Default display field on list screens */
  displayField?: string;
  /** Edition namespace (opaque to core) — EE features keep per-type flags here, e.g. ee.chatbot.excluded */
  ee?: Record<string, unknown>;
  /**
   * JSON-LD node mapping (41-IMPL). On a component it says what node the component is — the job
   * `schema_org_type` does for a type; on a type only `properties`/`wrap` apply (the @type is the column).
   */
  semantic?: SemanticMapping;
}

/** How a definition's values become a JSON-LD node (41-IMPL) */
export interface SemanticMapping {
  /** Node @type. Absent on a component = a wrapper: no node, its mapped child edges are hoisted onto the parent */
  schemaOrgType?: string | null;
  secondary?: string | null;
  /** field name → property on the node (`question` → `name`); unmapped fields follow the "valid field name" rule */
  properties?: Record<string, string>;
  /** field name → the literal wrapped in a node: `answer` → `{ acceptedAnswer: { "@type": "Answer", text } }` */
  wrap?: Record<string, { property: string; schemaOrgType: string; valueProperty: string }>;
}

export interface ContentTypeInfo {
  uid: string;
  kind: ContentTypeKind;
  name: string;
  description?: string;
  /** KG placeholder (Absolute Principle 5): schema.org type mapping — v1 only stores it */
  schemaOrgType?: string | null;
  definition: ContentTypeDefinition;
  version: number;
}

/** Completeness score calculation result (T1.7) */
export interface CompletenessResult {
  /** 0~100 */
  score: number;
  missing: Array<{ field: string; label?: string; reason: string }>;
}

/**
 * Per-entry SEO record (entries.seo JSONB, §0.11 SEO axis).
 * Lives outside `values` — the compiled entry schema rejects unknown keys, and SEO
 * must stay out of search_text/completeness/MCP tool payloads by default.
 * All keys optional; a null column means the panel was never touched.
 */
export interface EntrySeo {
  metaTitle?: string;
  metaDescription?: string;
  /** Comma-separated — emitted as <meta name="keywords">. Search engines mostly ignore it; some sites require it. */
  keywords?: string;
  /** Absolute URL override — wins over the type's urlPattern resolution */
  canonical?: string;
  /** DAM asset id for og:image */
  ogImage?: string;
  ogTitle?: string;
  ogDescription?: string;
  noindex?: boolean;
}

/**
 * AI-draft provenance (entries.ai_draft JSONB) — set when AI wrote this entry's content
 * (locale translation, IMPL-ai-locale-translation) and cleared the moment a human saves
 * or transitions the entry ("reviewed" is defined by those existing actions, not a button).
 */
export interface EntryAiDraft {
  /** translation = locale draft from a sibling; assistant = written via the admin AI assistant */
  kind: "translation" | "assistant";
  /** Entry the translation was made from (translation kind only) */
  sourceEntryId?: string;
  sourceLocale?: string;
  model: string;
  createdAt: string;
  /** Field names the AI wrote (the rest were copied/untouched) */
  fields: string[];
}

/**
 * AI translation glossary row (37-IMPL-translation-glossary) — one concept, worded per locale.
 * `terms` is keyed by locale code; a missing/empty key means "no wording in that locale yet".
 */
export interface AiGlossaryRow {
  id: string;
  terms: Record<string, string>;
}

/** Per-type SEO configuration (content_types.options.seo) */
export interface SeoTypeOptions {
  enabled: boolean;
  /**
   * Public URL pattern with {token} placeholders resolved from entry values,
   * e.g. "/products/{slug}". Also accepts {locale}, {id}, {documentId}.
   */
  urlPattern?: string;
  /**
   * Absolute pattern pointing at an external original, for syndicated/republished
   * collections — e.g. "https://origin.example.com/posts/{slug}". When it resolves,
   * it becomes the emitted canonical and the entry drops out of this site's sitemap
   * (a sitemap must list canonical URLs only).
   */
  externalCanonicalPattern?: string;
  /** Block publish while error-severity SEO advisories exist (default: warn only) */
  strictPublish?: boolean;
  sitemap?: {
    include: boolean;
    priority?: number;
    changefreq?: string;
  };
  /**
   * llms.txt — in when `include` (default: the sitemap's include), at most `limit` lines per language
   * (default 50, up to 5000). A line is "- [title](page address): description"; the description is the entry's
   * meta description, else the value of `summaryField` (a text field) when one is named.
   */
  llms?: {
    include?: boolean;
    limit?: number;
    summaryField?: string;
  };
}

/** Workspace-global SEO settings (workspaces.settings.seo) */
export interface WorkspaceSeoSettings {
  /** Customer site origin for canonical/sitemap URLs, e.g. "https://example.com" (no trailing slash) */
  siteBaseUrl?: string;
  /**
   * What `{locale}` becomes in a URL when the site's path differs from the locale code —
   * e.g. { "ko": "kr", "ja": "jp" } makes "/{locale}/about" read "/kr/about" for ko. Resolving a path reads it back.
   */
  localePaths?: Record<string, string>;
  /** Appended to meta titles, e.g. " | Acme" */
  titleSuffix?: string;
  /** DAM asset id used as og:image fallback */
  defaultOgImage?: string;
  robots?: { extraDisallow?: string[] };
}

/**
 * Media field value item (§0.12 two-level alt): a bare asset uuid, or an object carrying a
 * per-usage alt override. Both shapes coexist forever — writers only produce the object form
 * when an override is actually entered; readers must accept both (normalize via toMediaRefs).
 * Effective alt = usage alt ?? asset alt.
 */
/** populate=1 shape of a taxonomy field value (44-IMPL) */
export interface TaxonomyNodeRef {
  id: string;
  taxonomy: string;
  name: string;
  slug: string;
  path: string;
  depth: number;
  position: number;
  attributes: Record<string, unknown>;
  children: TaxonomyNodeRef[];
}

export type MediaRefValue = string | { id: string; alt?: string | null };

/**
 * Preview audit finding (§0.11 WA axis) — structure checks run server-side on rendered HTML,
 * contrast checks client-side in the admin preview. selectorPath is an nth-child chain of
 * element-only indexes ("div:nth-child(1) > img:nth-child(2)") computed identically on both sides.
 */
export interface AuditFinding {
  /** Stable rule id, e.g. "img-alt-missing", "contrast" */
  rule: string;
  /** "manual" = statically undecidable (e.g. text over an image) — verify by hand */
  severity: "error" | "warn" | "manual";
  message: string;
  selectorPath?: string;
  snippet?: string;
}

/** Publish-readiness advisory (SEO/a11y checks) — surfaced in entry detail and the publish gate */
export interface PublishAdvisory {
  /** Stable rule id, e.g. "seo-meta-title-missing" */
  code: string;
  severity: "error" | "warn";
  field?: string;
  message: string;
}
