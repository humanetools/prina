/**
 * Default role presets (T2.2) — seeded on workspace creation.
 * DoD rationale:
 * - editor has no system:ctb write → CTB commands 403
 * - editor/publisher lack system:template_script → script.js save 403 (developer-only, §2.4)
 * - only publisher holds the publish action → basis of the "AI up to draft, humans publish" policy
 */
import { and, eq } from "drizzle-orm";
import { ALL_CONTENT, ALL_SUBJECTS, DefaultRole, PermissionAction, SystemSubject, KnowledgeRole } from "@prina/shared";
import { permissions, roles } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";

interface PermSpec {
  action: string;
  subject: string;
}

const CONTENT_CRUD: PermSpec[] = [
  { action: PermissionAction.Create, subject: ALL_CONTENT },
  { action: PermissionAction.Read, subject: ALL_CONTENT },
  { action: PermissionAction.Update, subject: ALL_CONTENT },
  { action: PermissionAction.Delete, subject: ALL_CONTENT },
  { action: PermissionAction.Transition, subject: ALL_CONTENT },
];

const READ_BASICS: PermSpec[] = [
  { action: PermissionAction.Read, subject: SystemSubject.ContentTypeBuilder },
  { action: PermissionAction.Read, subject: SystemSubject.Components },
  { action: PermissionAction.Read, subject: SystemSubject.Taxonomy },
  { action: PermissionAction.Read, subject: SystemSubject.Locales },
  { action: PermissionAction.Read, subject: SystemSubject.Workflows },
  { action: PermissionAction.Read, subject: SystemSubject.Templates },
];

/** Editors and developers get full media CRUD (everyday upload flow) */
const MEDIA_CRUD: PermSpec[] = [
  { action: "*", subject: SystemSubject.Media },
];

export const DEFAULT_ROLE_PERMISSIONS: Record<DefaultRole, PermSpec[]> = {
  [DefaultRole.Admin]: [{ action: "*", subject: ALL_SUBJECTS }],
  [DefaultRole.Developer]: [
    ...CONTENT_CRUD,
    ...READ_BASICS,
    ...MEDIA_CRUD,
    { action: "*", subject: SystemSubject.ContentTypeBuilder },
    { action: "*", subject: SystemSubject.Components },
    { action: "*", subject: SystemSubject.Templates },
    { action: "*", subject: SystemSubject.TemplateScript },
    { action: "*", subject: SystemSubject.Taxonomy },
  ],
  [DefaultRole.Editor]: [
    ...CONTENT_CRUD,
    ...READ_BASICS,
    ...MEDIA_CRUD,
    { action: PermissionAction.Update, subject: SystemSubject.Templates },
  ],
  [DefaultRole.Publisher]: [
    { action: PermissionAction.Read, subject: ALL_CONTENT },
    { action: PermissionAction.Transition, subject: ALL_CONTENT },
    { action: PermissionAction.Publish, subject: ALL_CONTENT },
    ...READ_BASICS,
    { action: PermissionAction.Read, subject: SystemSubject.Media },
  ],
};

export async function seedDefaultRoles(db: Db, workspaceId: string): Promise<void> {
  for (const [name, specs] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
    const [existing] = await db
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.workspaceId, workspaceId), eq(roles.name, name)))
      .limit(1);
    if (existing) continue;
    const [role] = await db
      .insert(roles)
      .values({ workspaceId, name, isSystem: true })
      .returning();
    await db.insert(permissions).values(
      specs.map((s) => ({
        workspaceId,
        roleId: role!.id,
        action: s.action,
        subject: s.subject,
        fields: null,
        locales: null,
        conditions: null,
      })),
    );
  }
}

const KNOWLEDGE_SUBJECTS: string[] = [SystemSubject.KnowledgeAsk, SystemSubject.KnowledgeAdd, SystemSubject.KnowledgePolicy, SystemSubject.KnowledgeSystems, SystemSubject.KnowledgeSettings];
const ASK: PermSpec = { action: PermissionAction.Read, subject: SystemSubject.KnowledgeAsk };
const update = (subject: string): PermSpec => ({ action: PermissionAction.Update, subject });

const KNOWLEDGE_ROLES: Record<KnowledgeRole, { description: string; specs: PermSpec[] }> = {
  [KnowledgeRole.Asker]: { description: "Asks the knowledge base", specs: [ASK] },
  [KnowledgeRole.PolicyManager]: {
    description: "Adds knowledge and says what is a policy",
    specs: [ASK, ...MEDIA_CRUD, { action: PermissionAction.Read, subject: SystemSubject.Taxonomy }, update(SystemSubject.KnowledgeAdd), update(SystemSubject.KnowledgePolicy)],
  },
};

/**
 * What a knowledge-base workspace needs of its roles (92-IMPL): two of its own, and — for the roles it already
 * has — the knowledge-base permissions that match what they could do. Once per workspace: when the workspace
 * has the asker role, it was done, and what an administrator changed since stays.
 */
export async function seedKnowledgeRoles(db: Db, workspaceId: string): Promise<boolean> {
  const have = await db.select({ id: roles.id, name: roles.name }).from(roles).where(eq(roles.workspaceId, workspaceId));
  if (have.some((r) => r.name === KnowledgeRole.Asker)) return false;
  const rows = await db.select({ roleId: permissions.roleId, action: permissions.action, subject: permissions.subject }).from(permissions).where(eq(permissions.workspaceId, workspaceId));
  const add = async (roleId: string, specs: PermSpec[]) => {
    if (specs.length) await db.insert(permissions).values(specs.map((s) => ({ workspaceId, roleId, action: s.action, subject: s.subject, fields: null, locales: null, conditions: null })));
  };
  for (const role of have) {
    const mine = rows.filter((p) => p.roleId === role.id);
    if (mine.some((p) => p.subject === ALL_SUBJECTS || KNOWLEDGE_SUBJECTS.includes(p.subject))) continue;
    const updates = (subject: string) => mine.some((p) => p.subject === subject && (p.action === "*" || p.action === PermissionAction.Update));
    await add(role.id, [
      ASK,
      ...(updates(SystemSubject.Media) ? [update(SystemSubject.KnowledgeAdd)] : []),
      ...(updates(SystemSubject.Settings) ? [SystemSubject.KnowledgePolicy, SystemSubject.KnowledgeSystems, SystemSubject.KnowledgeSettings].map(update) : []),
    ]);
  }
  for (const [name, { description, specs }] of Object.entries(KNOWLEDGE_ROLES)) {
    // (a role somebody had already named so keeps what it was given)
    const [made] = await db.insert(roles).values({ workspaceId, name, description, isSystem: true }).onConflictDoNothing().returning({ id: roles.id });
    if (made) await add(made.id, specs);
  }
  return true;
}
