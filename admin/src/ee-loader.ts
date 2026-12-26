/**
 * EE loader (IMPL-ee-boundary, admin) — the only core→ee reference is this file's import.meta.glob.
 * OSS build = src/ee physically removed: the glob returns an empty object so adminEe = null,
 * and the EE chunk is never bundled at all. Every consuming site falls back via adminEe?.…
 */
import type { ComponentType } from "react";

/** What a workspace is for. `kb` — a knowledge base (82-IMPL): it has its own sections, not the content ones. */
export type WorkspaceKind = "cms" | "knowledge" | "kb";

export interface AdminEe {
  /**
   * 82-IMPL — a workspace whose kind has a home of its own: where the admin opens in it, and which core
   * sections (rail items and routes, by path) do not belong there. null = an ordinary workspace.
   */
  /** `bare`: this person has one thing to do here — the top bar shows none of the tools (92-IMPL) */
  useWorkspaceHome?: () => { home: string; hideCore: string[]; bare?: boolean } | null;
  /** Settings side items + child routes (workflow guard editing, audit log) */
  settingsItems: Array<{ to: string; label: string }>;
  settingsRoutes: Array<{ path: string; Component: ComponentType }>;
  /**
   * Tier-1 icon-rail items rendered ABOVE the core menu + their top-level routes
   * (chatbot section, 2026-09-01). Icon: 2rem 20-viewBox stroke SVG like the core rail.
   */
  navItems?: Array<{ to: string; label: string; icon: import("react").ReactNode; iconSolid?: import("react").ReactNode }>;
  /** Hook returning a predicate over navItems (feature discovery); absent = all of them show */
  useNavItemVisible?: () => (to: string) => boolean;
  navRoutes?: Array<{ path: string; Component: ComponentType }>;
  /** Header, right of the Light/Dark switch — Approvals (entries in the workflow + rights requests) */
  TopBarActions?: ComponentType;
  /**
   * Content Manager list — a second view of the entries: as a graph (57-IMPL). `useAvailable` says whether
   * the list offers it (knowledge workspaces); `View` draws a type's entries, or what surrounds `focus`.
   */
  EntryListGraph?: { useAvailable(): boolean; View: ComponentType<{ typeUid: string; focus?: string | null }> };
  /** CM right panel — what the entry links to and what links to it, with a way into the graph (57-IMPL) */
  EntryLinksSection?: ComponentType<{ entry: import("./api/types").Entry; typeUid: string }>;
  /** CM right panel, under Schedule — the releases an entry is in and "Add to release" (54-IMPL) */
  EntryReleaseSection?: ComponentType<{ entry: import("./api/types").Entry; typeUid: string }>;
  /** CM right panel — recent activity (depends on the audit query API) */
  EntryActivitySection: ComponentType<{ entryId: string }>;
  /** CM — version history/restore modal (versioning) */
  VersionHistoryModal: ComponentType<{ typeUid: string; entryId: string; onClose(): void }>;
  /** MCP console — AI activity log tab (label is EE-owned too) */
  mcpActivityItem: { key: "activity"; label: string };
  McpActivitySection: ComponentType;
  /** CM right panel — version history button and guard lock card (strings live in EE too) */
  VersionHistoryButton: ComponentType<{ onClick(): void }>;
  TransitionLockCard: ComponentType<{ toState: string }>;
  /** Users & Roles — custom role CRUD actions (creation/edit/delete are EE) */
  RoleManagerActions: ComponentType<{ role?: import("./api/types").Role }>;
  /** CTB type editor — "exclude from chatbot knowledge" switch (10-IMPL-chatbot §4.0a) */
  ChatbotTypeToggle?: ComponentType<{ contentType: import("./api/types").ContentType }>;
  /** CM right panel — per-entry chatbot exclusion switch (10-IMPL-chatbot §4.0a) */
  ChatbotEntryToggle?: ComponentType<{ entryId: string }>;
  /**
   * CM create view — one-shot initial values an EE flow stashed for this type (10-IMPL-chatbot
   * C3 §7 gap report). Consumed on read; null = start with an empty form.
   */
  consumeCreatePrefill?: (typeUid: string) => Record<string, unknown> | null;
  /** Media Library detail panel — protection policy, watermark notice, download history (46-IMPL) */
  AssetProtectionSection?: ComponentType<{ asset: import("./api/types").AssetDetail }>;
  /** Media grid card — marks a protected asset (46-IMPL) */
  AssetProtectionBadge?: ComponentType<{ asset: import("./api/types").Asset }>;
  /** Media Library page head — find the asset and download a leaked copy comes from (46-IMPL G4) */
  MediaLibraryActions?: ComponentType<{ onOpenAsset(id: string): void; folder?: string }>;
  /** Media Library detail panel, under Accessibility — AI proposal for alt text and tags (52-IMPL) */
  AssetAiSection?: ComponentType<{ asset: import("./api/types").AssetDetail }>;
  /** Sign-in screen, under the password form — single sign-on buttons and the reason a sign-in failed (49-IMPL) */
  LoginExtras?: ComponentType;
  /** Settings › Users (50-IMPL): true when an account can be made with an email address and no password */
  usePasswordlessAccounts?: () => boolean;
  /** Settings › Users, "Sign-in" column — the single sign-on side of an account (bound provider, not used yet) */
  UserSignInCell?: ComponentType<{ user: import("./api/types").UserRow }>;
  /** Settings › Users, edit dialog — the account's single sign-on bindings, removable */
  UserSignInSection?: ComponentType<{ user: import("./api/types").UserRow }>;
  /** New workspace dialog — what the workspace is for: CMS or knowledge (57-IMPL). Absent = every workspace is a CMS workspace */
  WorkspaceKindField?: ComponentType<{ value: WorkspaceKind; onChange(next: WorkspaceKind): void }>;
  /** Header workspace switcher and its list — a label saying what each workspace is for (57-IMPL) */
  WorkspaceKindBadge?: ComponentType<{ workspace: import("./api/types").Workspace }>;
  /** Settings › Workspaces row — the workspace's kind, changeable (57-IMPL) */
  WorkspaceKindCell?: ComponentType<{ workspace: import("./api/types").Workspace }>;
  /** Hook returning a predicate over settingsItems; absent = all of them show */
  useSettingsItemVisible?: () => (to: string) => boolean;
  /** MCP › Tokens, delivery plane — taxonomy scope of the token on the knowledge surface (57-IMPL) */
  TokenKnowledgeScope?: ComponentType<{ value: string[]; onChange(next: string[]): void }>;
  /**
   * CTB field dialog › Validation — what the field means to the knowledge surface (57-IMPL):
   * relation "replaces its target", date "valid from / until", text "subject". Renders nothing for other types.
   */
  FieldRoleField?: ComponentType<{ def: import("./api/types").FieldDef; set(k: string, v: unknown): void }>;
  /**
   * Token issue forms — the edition's own opt-in surface (59-IMPL): its name and what it opens. Absent in
   * OSS, where the scope row and grant item are not offered at all.
   */
  tokenAccess?: { knowledge: { label: string; paths: string; hint: string } };
  /** Media Library, above the page head — expired usage rights warning and its list (46-IMPL G5) */
  MediaLibraryBanner?: ComponentType<{ onOpenAsset(id: string): void }>;
}

const mods = import.meta.glob("./ee/index.tsx", { eager: true }) as Record<
  string,
  { adminEe: AdminEe }
>;

// VITE_PRINA_EDITION=oss: run a tree that still holds src/ee as OSS (local verification against an OSS
// install — hik-local, 2026-11-02). OSS builds never need it: src/ee is physically absent there.
export const adminEe: AdminEe | null =
  import.meta.env.VITE_PRINA_EDITION === "oss" ? null : (Object.values(mods)[0]?.adminEe ?? null);

// Edition marker for edition-specific styling (EE/Cloud point colour, src/ee/ee-theme.css) — 2026-11-14
if (adminEe && typeof document !== "undefined") document.documentElement.dataset.edition = "ee";
