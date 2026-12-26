/**
 * API types/enums — kept in sync with prina-core `@prina/shared` (global rule: sync enums on both sides).
 * The shared package lives inside the core repo, so this file is admin's corresponding copy.
 */

export enum EntryStatus {
  Draft = "draft",
  Review = "review",
  Approved = "approved",
  Published = "published",
}

export enum ActorType {
  Human = "human",
  Ai = "ai",
  System = "system",
}

export enum ContentTypeKind {
  Collection = "collection",
  Single = "single",
  /** receives what visitors send — its entries are never published or read publicly (76-IMPL) */
  Form = "form",
}

/** The field types a form type may hold (kept in sync with @prina/shared FORM_FIELD_TYPES) */
export const FORM_FIELD_TYPES = ["text", "number", "boolean", "date", "enum"] as const;

export enum FieldType {
  Text = "text",
  Uid = "uid",
  Richtext = "richtext",
  Number = "number",
  Boolean = "boolean",
  Date = "date",
  Enum = "enum",
  Json = "json",
  Media = "media",
  Relation = "relation",
  Component = "component",
  DynamicZone = "dynamic_zone",
  VariantAxis = "variant_axis",
  /** 44-IMPL: reference to taxonomy node(s) — options taxonomy · multiple · depth */
  Taxonomy = "taxonomy",
}

export const SystemSubjects = {
  ContentTypeBuilder: "system:ctb",
  Components: "system:components",
  Media: "system:media",
  /** Originals of protected assets (46-IMPL): read = download, update = change the policy */
  MediaOriginal: "system:media_original",
  /** Usage rights of assets (46-IMPL G5): update = edit the record and decide change requests */
  MediaRights: "system:media_rights",
  Taxonomy: "system:taxonomy",
  Templates: "system:templates",
  TemplateScript: "system:template_script",
  Workflows: "system:workflows",
  Locales: "system:locales",
  UsersRoles: "system:users",
  Settings: "system:settings",
  McpConsole: "system:mcp",
  /** A knowledge base (92-IMPL): read = ask; update for the rest. Shown in the role matrix of a knowledge base only */
  KnowledgeAsk: "system:kb_ask",
  KnowledgeAdd: "system:kb_knowledge",
  KnowledgePolicy: "system:kb_policy",
  KnowledgeSystems: "system:kb_systems",
  KnowledgeSettings: "system:kb_settings",
} as const;

export interface FieldDef {
  name: string;
  type: FieldType;
  label?: string;
  description?: string;
  required?: boolean;
  localized?: boolean;
  completenessWeight?: number;
  // Per-type options (validated by the server defSchema)
  [key: string]: unknown;
}

export interface ContentTypeDefinition {
  fields: FieldDef[];
  displayField?: string;
  /** Edition namespace (opaque to core) — EE features keep per-type flags here, e.g. ee.chatbot.excluded */
  ee?: Record<string, unknown>;
  /** JSON-LD node mapping (41-IMPL, mirror of @prina/shared SemanticMapping) — on a component: what node it is */
  semantic?: SemanticMapping;
}

export interface SemanticMapping {
  schemaOrgType?: string | null;
  secondary?: string | null;
  /** field → property on the node */
  properties?: Record<string, string>;
  /** field → literal wrapped in a node */
  wrap?: Record<string, { property: string; schemaOrgType: string; valueProperty: string }>;
}

/** Per-entry SEO record (mirror of @prina/shared EntrySeo) */
export interface EntrySeo {
  metaTitle?: string;
  metaDescription?: string;
  keywords?: string;
  canonical?: string;
  ogImage?: string;
  ogTitle?: string;
  ogDescription?: string;
  noindex?: boolean;
}

/** Per-type SEO configuration (content_types.options.seo — mirror of @prina/shared) */
export interface SeoTypeOptions {
  enabled: boolean;
  urlPattern?: string;
  /** Absolute pattern to an external original (syndicated collections) — becomes the canonical */
  externalCanonicalPattern?: string;
  strictPublish?: boolean;
  sitemap?: { include: boolean; priority?: number; changefreq?: string };
}

/** Workspace-global SEO settings (workspaces.settings.seo — mirror of @prina/shared) */
export interface WorkspaceSeoSettings {
  siteBaseUrl?: string;
  titleSuffix?: string;
  defaultOgImage?: string;
  robots?: { extraDisallow?: string[] };
}

/** Preview audit finding (mirror of @prina/shared AuditFinding) — "manual" = verify by hand */
export interface AuditFinding {
  rule: string;
  severity: "error" | "warn" | "manual";
  message: string;
  selectorPath?: string;
  snippet?: string;
}

/** Publish-readiness advisory (mirror of @prina/shared PublishAdvisory) */
export interface PublishAdvisory {
  code: string;
  severity: "error" | "warn";
  field?: string;
  message: string;
}

export interface ContentType {
  id: string;
  uid: string;
  kind: ContentTypeKind;
  name: string;
  description: string | null;
  schemaOrgType: string | null;
  schemaOrgSecondary?: string | null;
  definition: ContentTypeDefinition;
  /** Per-type options — seo is the only known key today, unknown keys pass through */
  options?: {
    seo?: SeoTypeOptions;
    /**
     * Who may read the type's published entries on /delivery (79-IMPL): `token` = only a request with a
     * delivery token, `public` = anyone even in a workspace that asks for a token. Absent = follows the workspace.
     */
    delivery?: { access?: "public" | "token"; listed?: boolean };
    [key: string]: unknown;
  };
  version: number;
  updatedAt: string;
  /** Entry count excluding variant children (nav count) */
  entryCount?: number;
  /** Admin navigation folder (38-IMPL) — `/` = unfiled, else a path in the folder tree of this kind */
  folder: string;
}

export interface ComponentDef {
  id: string;
  uid: string;
  name: string;
  definition: ContentTypeDefinition;
  version: number;
  /** `markup: true` = the component is a render unit (40-IMPL) — its partial is editable and rendered */
  options: { markup?: boolean } & Record<string, unknown>;
  /** Current version of the partial named by the uid, null until one is saved */
  markup: { version: number; hasCss: boolean; hasJs: boolean; updatedAt: string } | null;
  /** Effective toggle: options.markup when set, else true only when a partial already exists (legacy) */
  markupEnabled: boolean;
  /** Navigation folder (42-IMPL) — `/` = unfiled */
  folder: string;
}

/** AI-draft provenance (mirror of @prina/shared EntryAiDraft) — null once a human saves/transitions */
export interface EntryAiDraft {
  kind: "translation" | "assistant";
  sourceEntryId?: string;
  sourceLocale?: string;
  model: string;
  createdAt: string;
  fields: string[];
}

/** Translation glossary row (mirror of @prina/shared AiGlossaryRow, 37-IMPL) — terms keyed by locale code */
export interface AiGlossaryRow {
  id: string;
  terms: Record<string, string>;
}

export interface Entry {
  id: string;
  documentId: string;
  locale: string;
  status: EntryStatus;
  /**
   * A published entry with saved changes that are not on the site yet (78-IMPL): where those changes stand
   * in the workflow — draft, review or approved. `values` are then the saved changes. Null otherwise.
   */
  draftStatus?: EntryStatus | null;
  values: Record<string, unknown>;
  /** list rows only: stored values no longer fit the schema (56-IMPL) */
  needsFix?: true;
  /** list rows with `documents=1`: every language this document has (the row is one of them) */
  locales?: string[];
  /** list rows: language versions with fields the default language was published with other values in (87-IMPL) */
  sourceChanged?: Array<{ id: string; locale: string; fields: number }>;
  /** a document's versions: how many such fields this one has */
  sourceChangeCount?: number;
  aiDraft?: EntryAiDraft | null;
  variantValues: Record<string, string> | null;
  parentEntryId: string | null;
  completeness: { score: number } | null;
  seo?: EntrySeo | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  updatedBy: string | null;
}

export interface Completeness {
  score: number;
  missing: Array<{ field: string; label?: string; reason: string }>;
}

/** A stored value the field no longer accepts after a schema change (56-IMPL) */
export interface SchemaIssue {
  field: string;
  /** dotted path inside the field, e.g. `blocks.0.title` */
  path: string;
  message: string;
}

/** A field the default-language version was published with another value in (87-IMPL) */
export interface SourceChange {
  /** field name, or `$seo.<key>` for the SEO record */
  field: string;
  /** `edited` = answered by the saved changes, over when they are published */
  state: "open" | "edited";
  was: unknown;
  now: unknown;
  at: string;
  by: string | null;
  /** the source's value may not be read by this person */
  hidden?: true;
}

export interface EntryDetail {
  entry: Entry;
  effectiveValues: Record<string, unknown>;
  completeness: Completeness;
  advisories: PublishAdvisory[];
  /** absent on servers older than 56-IMPL */
  schemaIssues?: SchemaIssue[];
  /** values still stored for fields that were removed from the schema — kept until their removal is confirmed */
  removedFields?: Array<{ path: string; value: unknown }>;
  /** absent on servers older than 87-IMPL */
  sourceChanges?: { entryId: string; locale: string; changes: SourceChange[] } | null;
  variants: Array<{
    id: string;
    variantValues: Record<string, string> | null;
    status: EntryStatus;
    values: Record<string, unknown>;
  }>;
  overriddenFields: string[] | null;
  taxonomies: Array<{
    nodeId: string;
    /** what this entry filled in for the node's entry component */
    entryComponentValues: Record<string, unknown> | null;
    name: string;
    path: string;
    entryComponentUid: string | null;
    /** the node's own attribute values (33-IMPL) */
    attributes: Record<string, unknown>;
    /** taxonomy uid — `<taxonomy>:<path>` is the asset / delivery filter spec */
    taxonomy: string;
  }>;
}

export interface Paginated<T> {
  items: T[];
  pagination: { page: number; pageSize: number; total: number; pageCount?: number };
}

export interface VersionRow {
  id: string;
  version: number;
  snapshot: { values: Record<string, unknown>; status: string; locale: string };
  diff: Record<string, { before: unknown; after: unknown }> | null;
  actorType: ActorType;
  actorId: string | null;
  createdAt: string;
}

export interface AuditRow {
  id: number;
  actorType: ActorType;
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  payload: Record<string, unknown> | null;
  createdAt: string;
}

export interface Role {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  permissions: PermissionRow[];
}

export interface PermissionRow {
  id: string;
  roleId: string;
  action: string;
  subject: string;
  fields: string[] | null;
  locales: string[] | null;
}

export interface UserRow {
  id: string;
  username: string;
  name: string;
  /** Address the person signs in with at an identity provider (50-IMPL) — null when none was entered */
  email: string | null;
  /** false = no password: the account signs in through single sign-on only */
  hasPassword: boolean;
  isInstanceAdmin: boolean;
  isActive: boolean;
  roleIds: string[];
}

export interface Locale {
  id: string;
  code: string;
  name: string;
  isDefault: boolean;
  /** Entries using this locale — the server refuses deletion while non-zero */
  entryCount: number;
}

export interface Workflow {
  id: string;
  name: string;
  states: string[];
  transitions: Array<{
    id: string;
    fromState: string;
    toState: string;
    allowedRoleIds: string[] | null;
  }>;
}

/** Mirror of @prina/shared TaxonomyAttributeType (33-IMPL) */
export enum TaxonomyAttributeType {
  Text = "text",
  Number = "number",
  Boolean = "boolean",
}
/** Attribute definition on a taxonomy — every node carries a value per field */
export interface TaxonomyAttributeField {
  name: string;
  label?: string;
  type: TaxonomyAttributeType;
  multiline?: boolean;
}

export interface TaxonomyRow {
  id: string;
  uid: string;
  name: string;
  description: string | null;
  attributeFields: TaxonomyAttributeField[];
  /** kept by the system: not edited by hand, and a thing carries one of its nodes (91-IMPL) */
  managed?: boolean;
}

export interface TaxonomyNode {
  id: string;
  taxonomyId: string;
  parentId: string | null;
  name: string;
  slug: string;
  path: string;
  /** component uid entries under this node fill in (was "attribute set" before 33-IMPL) */
  entryComponentUid: string | null;
  /** the node's own values for the taxonomy's attributeFields */
  attributes: Record<string, unknown>;
  position: number;
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  /** `kind: "knowledge"` marks a knowledge workspace (57-IMPL); absent = a CMS workspace */
  settings?: { kind?: string } & Record<string, unknown>;
}

/** Mirror of core modules/asset/analysis.ts (§0.11 4b) — lives in Asset.metadata.analysis */
export interface RegionStat {
  luminance: number;
  whiteContrast: number;
  blackContrast: number;
}
export interface AssetAnalysis {
  version: 1;
  dominant: string;
  overall: RegionStat;
  top: RegionStat;
  middle: RegionStat;
  bottom: RegionStat;
}

export interface Asset {
  id: string;
  folder: string;
  filename: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  /** a11y (WCAG 1.1.1) — null = not described yet, "" = decorative */
  alt: string | null;
  metadata: Record<string, unknown>;
  status: string;
  createdAt: string;
  /** who uploaded it — null for an upload over the API, or an account that is gone */
  createdBy?: string | null;
  usageCount?: number;
  renditions: Record<string, string> | null;
  downloadUrl: string;
  /** 46-IMPL — protection policy (set and enforced by EE; always null/absent on OSS) */
  protection?: AssetProtection | null;
  /** false when the asset is protected and this user may only see watermarked derivatives */
  originalAllowed?: boolean;
  /** true when the original is open to this viewer because of where they connect from (46-IMPL G6) */
  safeZone?: boolean;
}

export interface AssetProtection {
  watermark: "tile" | "viewer";
  delivery: "clean" | "watermarked" | "blocked";
  deliveryMaxEdge?: number;
  /** Invisible recipient code in downloaded originals — default true (46-IMPL G3) */
  traceOriginal?: boolean;
}

export interface AssetDetail extends Asset {
  usages: Array<{
    entryId: string;
    field: string;
    typeUid: string;
    typeName: string;
    entryValues: Record<string, unknown>;
    locale: string;
  }>;
  taxonomies: AssetTaxonomyRef[];
  deletable: boolean;
  /** The original with `Content-Disposition: attachment` — saves under `filename` instead of rendering */
  attachmentUrl: string;
}

/** A folder tree — flat, parents first; `count` = items directly in the folder. Shared by DAM (24-IMPL) and content types (38-IMPL) */
export interface FolderNode {
  path: string;
  name: string;
  parent: string | null;
  count: number;
}
export interface FolderTree {
  items: FolderNode[];
  /** items filed directly under `/` */
  rootCount: number;
  total: number;
}
export type AssetFolderNode = FolderNode;
export type AssetFolderTree = FolderTree;
/** Content-type folder tree of one kind (38-IMPL) */
export interface ContentTypeFolderTree extends FolderTree {
  kind: ContentTypeKind;
}

/** A taxonomy node an asset sits in (23-IMPL) — `taxonomy` is the taxonomy uid */
export interface AssetTaxonomyRef {
  taxonomy: string;
  nodeId: string;
  name: string;
  slug: string;
  path: string;
}

export interface UploadTicket {
  asset: Asset;
  upload: { url: string; method: "PUT"; headers?: Record<string, string> };
}

/** Per-market GA4 settings (workspaces.settings.ga4Markets) — mirror of core delivery/ga4.ts */
export interface Ga4Market {
  currency: string;
  containerId?: string;
}

export interface Ga4Config {
  currency?: string;
  /** Legacy fallback for events without their own mapping (pre-2026-08-22 configs) */
  itemMapping: Record<string, string>;
  valueField?: string;
  events: Array<{
    event: string;
    params: Record<string, string>;
    /** Per-event items mapping — GA4 lets each event carry its own items shape */
    itemMapping?: Record<string, string>;
    valueField?: string;
    /**
     * Where the items come from (83-IMPL): unset = the entry itself (one item); a relation or component
     * field of the type = one item per element, and the items mapping reads the element's fields.
     */
    itemsFrom?: string;
  }>;
}

export interface TemplateRow {
  id: string;
  version: number;
  liquid: string;
  css: string;
  js: string;
  events: Ga4Config | Record<string, never>;
  isCurrent: boolean;
  createdAt: string;
}

export interface TemplateGetResult {
  current: TemplateRow | null;
  versions: Array<{ id: string; version: number; isCurrent: boolean; createdAt: string }>;
  canEditScript: boolean;
}

/** Preview asset (43-IMPL) — a single-type text field the admin previews inline (site CSS, icon sprite) */
export interface PreviewAssetRef {
  type: string;
  field: string;
  as: "css" | "svg";
}
export interface PreviewAsset extends PreviewAssetRef {
  body: string;
  missing?: true;
}

/** Template partial = a component's markup when the name is a component uid (40-IMPL) */
export interface PartialRow {
  id: string;
  name: string;
  version: number;
  liquid: string;
  liquidEdit: string;
  css: string;
  js: string;
  isCurrent: boolean;
  createdAt: string;
}

export interface PartialGetResult {
  current: PartialRow | null;
  versions: Array<{ id: string; version: number; isCurrent: boolean; createdAt: string }>;
  canEditScript: boolean;
}

/** REST access-token scopes (mirror of @prina/shared ApiScope / ApiScopeLevel — keep in sync) */
export enum ApiScope {
  Content = "content",
  Schema = "schema",
  Assets = "assets",
  Locales = "locales",
  Templates = "templates",
  Taxonomies = "taxonomies",
  // opt-in surfaces (59-IMPL) — closed unless the token is issued with them
  Knowledge = "knowledge",
  Ai = "ai",
  Tokens = "tokens",
  Settings = "settings",
  /** the entries of form types — what visitors submitted (76-IMPL); `content` does not cover them */
  Forms = "forms",
}
export enum ApiScopeLevel {
  Read = "read",
  Edit = "edit",
}
export type ApiScopes = Partial<Record<ApiScope, ApiScopeLevel>>;

/** Custom-mode grants (mirror of @prina/shared ApiGrant* — keep in sync) */
export enum ApiGrantArea {
  Ctb = "ctb",
  Content = "content",
  Media = "media",
  Templates = "templates",
  Locales = "locales",
  Taxonomies = "taxonomies",
  Operations = "operations",
}
export enum ApiGrantItem {
  ContentTypes = "content_types",
  Components = "components",
  Entries = "entries",
  Publish = "publish",
  Import = "import",
  Assets = "assets",
  Templates = "templates",
  Locales = "locales",
  Taxonomies = "taxonomies",
  Knowledge = "knowledge",
  AiSettings = "ai_settings",
  Tokens = "tokens",
  WorkspaceSettings = "workspace_settings",
  /** the entries of form types (76-IMPL) — narrowable by form type; `entries` does not cover them */
  Forms = "forms",
}
export enum ApiGrantLevel {
  Read = "read",
  Edit = "edit",
}
export interface ApiGrant {
  item: ApiGrantItem;
  level: ApiGrantLevel;
  /** entries / publish / import only — content type uids; omitted = all */
  types?: string[];
}

export interface McpToken {
  id: string;
  plane: "management" | "delivery";
  name: string;
  roleId: string | null;
  localeScope: string | null;
  /** delivery: taxonomy node specs the token is limited to on the knowledge surface (EE) — null = no limit */
  knowledgeScope?: string[] | null;
  /** management: REST surface per resource group (server resolves legacy NULL to { content: edit }); delivery: null */
  scopes: ApiScopes | null;
  /** management, custom mode: explicit grants (non-empty) — null for role-mode tokens */
  grants: ApiGrant[] | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  /** 67-IMPL: `oauth` = an MCP client got it by signing in (a connection); `console` = a person issued it */
  issuedVia?: "oauth" | "console";
  /** for a sign-in token: the client as it registered (e.g. `claude`, `chatgpt`) */
  client?: string | null;
  /** who issued it, or who signed the client in */
  createdByName?: string | null;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** GA4 catalog — in sync with server delivery/ga4.ts (the official ecommerce/list/promotion/lead sets, and the general events that carry no items) */
export const GA4_EVENTS: Array<{ name: string; group: string; trigger: string }> = [
  { name: "view_item", group: "E-commerce", trigger: "view" },
  { name: "add_to_cart", group: "E-commerce", trigger: "click" },
  { name: "remove_from_cart", group: "E-commerce", trigger: "click" },
  { name: "view_cart", group: "E-commerce", trigger: "click" },
  { name: "add_to_wishlist", group: "E-commerce", trigger: "click" },
  { name: "begin_checkout", group: "E-commerce", trigger: "click" },
  { name: "add_shipping_info", group: "E-commerce", trigger: "click" },
  { name: "add_payment_info", group: "E-commerce", trigger: "click" },
  { name: "purchase", group: "E-commerce", trigger: "click" },
  { name: "refund", group: "E-commerce", trigger: "click" },
  { name: "view_item_list", group: "List", trigger: "view" },
  { name: "select_item", group: "List", trigger: "click" },
  { name: "view_promotion", group: "Promotion", trigger: "view" },
  { name: "select_promotion", group: "Promotion", trigger: "click" },
  { name: "generate_lead", group: "Lead", trigger: "click" },
  { name: "qualify_lead", group: "Lead", trigger: "click" },
  { name: "disqualify_lead", group: "Lead", trigger: "click" },
  { name: "working_lead", group: "Lead", trigger: "click" },
  { name: "close_convert_lead", group: "Lead", trigger: "click" },
  { name: "close_unconvert_lead", group: "Lead", trigger: "click" },
  { name: "search", group: "General", trigger: "click" },
  { name: "view_search_results", group: "General", trigger: "view" },
  { name: "select_content", group: "General", trigger: "click" },
  { name: "share", group: "General", trigger: "click" },
  { name: "file_download", group: "General", trigger: "click" },
  { name: "click", group: "General", trigger: "click" },
  { name: "form_start", group: "General", trigger: "click" },
  { name: "form_submit", group: "General", trigger: "click" },
  { name: "sign_up", group: "General", trigger: "click" },
  { name: "login", group: "General", trigger: "click" },
  { name: "join_group", group: "General", trigger: "click" },
  { name: "scroll", group: "General", trigger: "click" },
  { name: "video_start", group: "General", trigger: "click" },
  { name: "video_progress", group: "General", trigger: "click" },
  { name: "video_complete", group: "General", trigger: "click" },
  { name: "tutorial_begin", group: "General", trigger: "click" },
  { name: "tutorial_complete", group: "General", trigger: "click" },
  { name: "earn_virtual_currency", group: "General", trigger: "click" },
  { name: "spend_virtual_currency", group: "General", trigger: "click" },
  { name: "level_start", group: "General", trigger: "click" },
  { name: "level_end", group: "General", trigger: "click" },
  { name: "level_up", group: "General", trigger: "click" },
  { name: "post_score", group: "General", trigger: "click" },
  { name: "unlock_achievement", group: "General", trigger: "click" },
];
/**
 * Event-level parameters per GA4 event (official GTM ecommerce spec).
 * These live in `events[].params` and are emitted INSIDE the ecommerce object
 * (lead events emit them at top level). Item-array params are shared — GA4_ITEM_PARAMS.
 */
export const GA4_EVENT_PARAMS: Record<string, Array<{ name: string; required?: boolean }>> = {
  view_item: [], add_to_cart: [], remove_from_cart: [], view_cart: [], add_to_wishlist: [],
  begin_checkout: [{ name: "coupon" }],
  add_shipping_info: [{ name: "coupon" }, { name: "shipping_tier" }],
  add_payment_info: [{ name: "coupon" }, { name: "payment_type" }],
  purchase: [{ name: "transaction_id", required: true }, { name: "tax" }, { name: "shipping" }, { name: "coupon" }],
  refund: [{ name: "transaction_id", required: true }, { name: "tax" }, { name: "shipping" }, { name: "coupon" }],
  view_item_list: [{ name: "item_list_id" }, { name: "item_list_name" }],
  select_item: [{ name: "item_list_id" }, { name: "item_list_name" }],
  view_promotion: [{ name: "promotion_id" }, { name: "promotion_name" }, { name: "creative_name" }, { name: "creative_slot" }],
  select_promotion: [{ name: "promotion_id" }, { name: "promotion_name" }, { name: "creative_name" }, { name: "creative_slot" }],
  generate_lead: [{ name: "lead_source" }],
  qualify_lead: [], disqualify_lead: [], working_lead: [], close_convert_lead: [], close_unconvert_lead: [],
  // general events — parameter names as Google's reference lists them; none is enforced (a form field often supplies them)
  search: [{ name: "search_term" }],
  view_search_results: [{ name: "search_term" }],
  select_content: [{ name: "content_type" }, { name: "content_id" }],
  share: [{ name: "method" }, { name: "content_type" }, { name: "item_id" }],
  file_download: [{ name: "file_name" }, { name: "file_extension" }, { name: "link_url" }, { name: "link_text" }],
  click: [{ name: "link_url" }, { name: "link_domain" }, { name: "outbound" }],
  form_start: [{ name: "form_id" }, { name: "form_name" }, { name: "form_destination" }],
  form_submit: [{ name: "form_id" }, { name: "form_name" }, { name: "form_destination" }, { name: "form_submit_text" }],
  sign_up: [{ name: "method" }], login: [{ name: "method" }], join_group: [{ name: "group_id" }],
  scroll: [],
  video_start: [{ name: "video_title" }, { name: "video_url" }, { name: "video_provider" }],
  video_progress: [{ name: "video_title" }, { name: "video_url" }, { name: "video_provider" }, { name: "video_percent" }],
  video_complete: [{ name: "video_title" }, { name: "video_url" }, { name: "video_provider" }],
  tutorial_begin: [], tutorial_complete: [],
  earn_virtual_currency: [{ name: "virtual_currency_name" }, { name: "value" }],
  spend_virtual_currency: [{ name: "virtual_currency_name" }, { name: "value" }, { name: "item_name" }],
  level_start: [{ name: "level_name" }], level_end: [{ name: "level_name" }, { name: "success" }], level_up: [{ name: "level" }, { name: "character" }],
  post_score: [{ name: "score" }, { name: "level" }, { name: "character" }], unlock_achievement: [{ name: "achievement_id" }],
};

/** Official items-array parameter set (creative_name/slot are event-level only — via event params) */
export const GA4_ITEM_PARAMS = [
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
];

export interface Me {
  user: { id: string; username: string; name: string; isInstanceAdmin: boolean; mustChangePassword?: boolean };
  memberships: Array<{ workspaceId: string; roleId: string }>;
  /** 88-IMPL: rights in the workspace on screen — "all" for an instance administrator */
  permissions?: "all" | Array<{ action: string; subject: string; locales: string[] | null }>;
  /** 61-IMPL: the owner of a hosted install has yet to choose their sign-in ID and password */
  credentialsPending?: boolean;
}

export interface SetupState {
  adminCreated: boolean;
  workspaceConfigured: boolean;
  localesConfigured: boolean;
  completed: boolean;
}

/** License state (T8.2/T8.3) — copy of core modules/license/service.ts LicenseState */
export interface LicenseState {
  status: "unlicensed" | "valid" | "expired" | "revoked" | "invalid" | "grace" | "grace_expired";
  reason: string | null;
  customer: string | null;
  plan: string | null;
  expiresAt: number | null;
  lastCheckedAt: number | null;
  lastServerOkAt: number | null;
  source: "offline" | "server";
  latestPatch: string | null;
  latestCritical: boolean;
  updateAvailable: boolean;
}

/** Webhooks (70-IMPL) — where Prina sends a signed POST when an entry goes live, changes or goes away */
export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";
export interface Webhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  /** null = every content type */
  typeUids: string[] | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastDelivery: { status: WebhookDeliveryStatus; responseStatus: number | null; error: string | null; at: string } | null;
  failedLastDay: number;
}
export interface WebhookList {
  webhooks: Webhook[];
  /** Every event a webhook can ask for */
  events: string[];
}
export interface WebhookDelivery {
  id: string;
  event: string;
  data: { entry?: { id: string; typeUid: string; locale?: string } };
  status: WebhookDeliveryStatus;
  attempts: number;
  nextAttemptAt: string;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  deliveredAt: string | null;
}
