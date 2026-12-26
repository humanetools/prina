/**
 * Permission subject namespace (T2.2) — constants shared by Backend/Admin/MCP.
 * - Content types: `content:<uid>` (all = `content:*`)
 * - System resources: `system:<key>`
 * - Everything: `*`
 */

export enum SystemSubject {
  ContentTypeBuilder = "system:ctb",
  Components = "system:components",
  Media = "system:media",
  /** Originals of protected assets (46-IMPL): read = download the original, update = change the protection policy */
  MediaOriginal = "system:media_original",
  /** Usage rights of assets (46-IMPL G5): update = edit the rights record and decide change requests */
  MediaRights = "system:media_rights",
  Taxonomy = "system:taxonomy",
  Templates = "system:templates",
  /** Saving script.js — developer role only (§2.4, T2.2 DoD) */
  TemplateScript = "system:template_script",
  Workflows = "system:workflows",
  Locales = "system:locales",
  UsersRoles = "system:users",
  Settings = "system:settings",
  McpConsole = "system:mcp",
  /** A knowledge base (92-IMPL) — read = ask it */
  KnowledgeAsk = "system:kb_ask",
  /** update = make files sources, paste text, correct, answer, settle conflicts, merge entities */
  KnowledgeAdd = "system:kb_knowledge",
  /** update = say what is a policy, and change what is one */
  KnowledgePolicy = "system:kb_policy",
  /** update = connect systems and say what may be asked of them */
  KnowledgeSystems = "system:kb_systems",
  /** update = the knowledge base's own settings (daily limits) */
  KnowledgeSettings = "system:kb_settings",
}

export const ALL_SUBJECTS = "*";
export const ALL_CONTENT = "content:*";

export function contentSubject(typeUid: string): string {
  return `content:${typeUid}`;
}

/** Default role names (seeded at workspace creation) */
export enum DefaultRole {
  Admin = "admin",
  Developer = "developer",
  Editor = "editor",
  Publisher = "publisher",
}

/** Roles a knowledge-base workspace has besides the default ones (92-IMPL) */
export enum KnowledgeRole {
  /** asks, and opens what an answer rests on — nothing else */
  Asker = "asker",
  /** an editor who also says what is a policy */
  PolicyManager = "policy_manager",
}
