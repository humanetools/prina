/** Content type CRUD commands (T1.3 consumer) — shared by UI (CTB) and MCP */
import { dropSourceChanges } from "../entry/source-changes.js";
import { z } from "zod";
import { asc, eq, getTableColumns, sql } from "drizzle-orm";
import { ContentTypeKind, PermissionAction, SystemSubject } from "@prina/shared";
import { assertNoFormRelationTargets, assertNotARelationTarget, isFormType, withKind } from "./kinds.js";
import { formOptionsOf, formOptionsSchema } from "../form/options.js";
import { DELIVERY_ACCESS } from "../delivery/access.js";
import { contentTypes } from "../../db/schema/index.js";
import {
  analyzeSchemaChange,
  assertRenames,
  confirmationRequired,
  demoteBrokenEntries,
  followRenames,
  impactSummary,
  renameInEntries,
  resyncDerived,
  stampAddedAt,
  type SchemaChangeImpact,
} from "../entry/schema-issues.js";
import { defineCommand } from "../../commands/define.js";
import { validateDefinition } from "../../content/definition-validator.js";
import { ConflictError, ValidationError } from "../../lib/errors.js";
import { FOLDER_PATH_RE } from "../../lib/folder-path.js";
import { getContentTypeByUid, findContentTypeByUid } from "./repo.js";
import { rememberTypeFolders } from "./folder-commands.js";

const uidSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{1,63}$/, "uid must start with a lowercase letter and contain only letters, digits, _ or -");

/**
 * Uids shadowed by static routes — refused at creation only: `/api/content-types/<uid>` by the folder
 * routes (38-IMPL), `/api/templates/<uid>` by the partial routes (39-IMPL)
 */
/**
 * Uids a type cannot take: the names of fixed routes under /api/content-types and under /delivery.
 * A type called `search` would be shadowed by GET /delivery/search — its own list would be unreachable.
 */
const RESERVED_UIDS = new Set([
  "folders", "folder-tree", "partials",
  "forms", "search", "taxonomies", "resolve", "assets", "templates", "graphql", "flow", "site.js", "embed.js", "auth",
]);

/** Navigation folder of a type (38-IMPL) — `/` = unfiled; a path within the tree of the type's kind */
const typeFolderSchema = z.string().max(400).regex(FOLDER_PATH_RE, "Folder path format: /a/b");

/** CTB write permission — absent from editor role (T2.2 DoD: editor's CTB command calls get 403) */
const ctbPermission = (action: string) => () => ({
  action,
  subject: SystemSubject.ContentTypeBuilder,
});

/** content_types.options — known keys validated strictly, unknown keys pass through untouched */
const seoOptionsSchema = z
  .object({
    enabled: z.boolean(),
    urlPattern: z
      .string()
      .max(500)
      .regex(/^\//, "urlPattern must start with /")
      .optional(),
    externalCanonicalPattern: z
      .string()
      .max(500)
      .regex(/^https?:\/\//, "externalCanonicalPattern must be an absolute http(s) URL")
      .optional(),
    strictPublish: z.boolean().optional(),
    sitemap: z
      .object({
        include: z.boolean(),
        priority: z.number().min(0).max(1).optional(),
        changefreq: z
          .enum(["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"])
          .optional(),
      })
      .strict()
      .optional(),
    llms: z
      .object({
        include: z.boolean().optional(),
        // a catalogue of a few thousand pages is still a file of a few hundred kilobytes
        limit: z.number().int().min(1).max(5000).optional(),
        /** A text field whose value describes the entry on its line when the entry has no meta description */
        summaryField: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
/**
 * Who may read the type's published entries on the delivery plane (79-IMPL): `token` = only a request with a
 * delivery token, `public` = anyone even in a workspace that asks for a token. Absent = follows the workspace.
 * `listed` lets a protected type's pages be named to crawlers all the same (sitemap.xml, llms.txt).
 * Strict on purpose: a misspelt value must not leave a type public that its owner believes is protected.
 */
const deliveryOptionsSchema = z
  .object({
    access: z.enum(DELIVERY_ACCESS).optional(),
    /**
     * A protected type whose pages are public on the site: name its entries in sitemap.xml and llms.txt
     * (address, title, description). Means nothing on a public type.
     */
    listed: z.boolean().optional(),
  })
  .strict();
const optionsSchema = z
  .object({ seo: seoOptionsSchema.optional(), form: formOptionsSchema.optional(), delivery: deliveryOptionsSchema.optional() })
  .passthrough();

export const contentTypeCreate = defineCommand({
  name: "content_type.create",
  resource: "content_type",
  input: z.object({
    uid: uidSchema,
    kind: z.nativeEnum(ContentTypeKind).default(ContentTypeKind.Collection),
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    schemaOrgType: z.string().max(200).optional(),
    schemaOrgSecondary: z.string().max(200).optional(),
    options: optionsSchema.optional(),
    definition: z.unknown(),
    folder: typeFolderSchema.optional(),
  }),
  permission: ctbPermission(PermissionAction.Create),
  async execute(input, ctx) {
    if (RESERVED_UIDS.has(input.uid)) throw new ValidationError(`'${input.uid}' is a reserved uid`);
    const isForm = input.kind === ContentTypeKind.Form;
    // form types are few and are not filed: folders are kept per stored kind, and a form is stored as a collection
    if (isForm && input.folder && input.folder !== "/") throw new ValidationError("Form types are not filed in folders");
    const definition = validateDefinition(ctx.services.registry, input.definition, { isForm });
    const existing = await findContentTypeByUid(ctx.db, ctx.workspaceId, input.uid);
    if (existing) throw new ConflictError(`Content type '${input.uid}' already exists`);
    await assertNoFormRelationTargets(ctx.db, ctx.workspaceId, definition);
    if (isForm) {
      await assertNotARelationTarget(ctx.db, ctx.workspaceId, input.uid);
      // never rendered: no structured-data type, no SEO defaults
      if (input.schemaOrgType || input.schemaOrgSecondary || input.options?.seo) {
        throw new ValidationError("A form type is not rendered — it has no schema.org type and no SEO options");
      }
    } else if (input.options?.form) {
      throw new ValidationError("Form settings belong to a form type");
    }
    const [row] = await ctx.db
      .insert(contentTypes)
      .values({
        workspaceId: ctx.workspaceId,
        uid: input.uid,
        kind: isForm ? ContentTypeKind.Collection : input.kind,
        isForm,
        name: input.name,
        description: input.description ?? null,
        schemaOrgType: input.schemaOrgType ?? null,
        schemaOrgSecondary: input.schemaOrgSecondary ?? null,
        options: input.options ?? {},
        definition,
        folder: input.folder ?? "/",
      })
      .returning();
    if (input.folder && !isForm) await rememberTypeFolders(ctx, input.kind, [input.folder]);
    ctx.services.events.emit("content-types-changed", ctx.workspaceId); // MCP listChanged (T6.2)
    return withKind(row!);
  },
  resourceId: (_i, o) => o.id,
  auditPayload: (i) => ({ uid: i.uid, kind: i.kind }),
});

export const contentTypeUpdate = defineCommand({
  name: "content_type.update",
  resource: "content_type",
  input: z.object({
    uid: uidSchema,
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).nullable().optional(),
    schemaOrgType: z.string().max(200).nullable().optional(),
    schemaOrgSecondary: z.string().max(200).nullable().optional(),
    options: optionsSchema.optional(),
    definition: z.unknown().optional(),
    folder: typeFolderSchema.optional(),
    /**
     * A definition change that leaves existing entries needing a fix is refused (409) until this is true —
     * their published versions are then taken back to draft (56-IMPL).
     */
    confirm: z.boolean().optional(),
    /**
     * Fields that only changed their name: `{ oldName: newName }`. The values of existing entries move to
     * the new name. Without this a renamed field reads as "one removed, one added" and its values are left
     * behind (56-IMPL).
     */
    renames: z.record(z.string().min(1).max(64)).optional(),
  }),
  permission: ctbPermission(PermissionAction.Update),
  async execute(input, ctx) {
    const current = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.uid);
    const patch: Partial<typeof contentTypes.$inferInsert> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name;
    const moving = input.folder !== undefined && input.folder !== current.folder;
    if (moving && isFormType(current)) throw new ValidationError("Form types are not filed in folders");
    if (moving) patch.folder = input.folder;
    if (input.description !== undefined) patch.description = input.description;
    if (input.schemaOrgType !== undefined) patch.schemaOrgType = input.schemaOrgType;
    if (input.schemaOrgSecondary !== undefined) patch.schemaOrgSecondary = input.schemaOrgSecondary;
    if (isFormType(current) && (input.schemaOrgType || input.schemaOrgSecondary || input.options?.seo)) {
      throw new ValidationError("A form type is not rendered — it has no schema.org type and no SEO options");
    }
    if (!isFormType(current) && input.options?.form) throw new ValidationError("Form settings belong to a form type");
    // Options are a top-level-key merge patch; no version bump — they never affect the compiled schema
    if (input.options !== undefined) {
      patch.options = { ...current.options, ...input.options };
      // `closed` is set when the type is made and stays: a type the system writes must not be opened to the
      // public plane by a later options patch (a form patch replaces the whole `form` key)
      if (formOptionsOf(current).closed) {
        if (input.options.form?.enabled) throw new ValidationError("This record type is written by the system — it cannot take submissions");
        patch.options = { ...patch.options, form: { ...((patch.options as { form?: object }).form ?? {}), closed: true } };
      }
    }
    let impact: SchemaChangeImpact | null = null;
    let renamed: string[] = [];
    if (input.definition !== undefined) {
      const renames = input.renames ?? {};
      let next = validateDefinition(ctx.services.registry, followRenames(input.definition, renames), { isForm: isFormType(current) });
      await assertNoFormRelationTargets(ctx.db, ctx.workspaceId, next);
      assertRenames(current.definition, next, renames);
      next = stampAddedAt(current.definition, next, renames);
      patch.definition = next;
      patch.version = current.version + 1; // schema cache invalidation key (T1.3)
      // A rename moves the stored values first (inside this command's transaction — a refusal below undoes it)
      renamed = await renameInEntries(ctx, { type: current }, renames);
      // Which entries stop fitting? Nothing is rewritten — they are flagged, and the caller is asked first
      impact = await analyzeSchemaChange(ctx, { type: current, definition: next });
      if (impact.affected > 0 && !input.confirm) throw confirmationRequired(impact);
    }
    const [updated] = await ctx.db
      .update(contentTypes)
      .set(patch)
      .where(eq(contentTypes.id, current.id))
      .returning();
    await resyncDerived(ctx, renamed);
    if (input.definition !== undefined) await dropSourceChanges(ctx, updated!);
    const unpublished = impact ? await demoteBrokenEntries(ctx, impact, { kind: "content_type", uid: current.uid }) : 0;
    const row = { ...withKind(updated!), ...(impact && impact.affected > 0 ? { schemaChange: { ...impactSummary(impact), unpublished } } : {}) };
    // the folder the type leaves stays in the tree; the target becomes explicit (38-IMPL D5)
    if (moving) await rememberTypeFolders(ctx, current.kind as ContentTypeKind, [current.folder, input.folder!]);
    ctx.services.events.emit("content-types-changed", ctx.workspaceId);
    return row;
  },
  resourceId: (_i, o) => o.id,
  auditPayload: (i, o) => ({
    uid: i.uid,
    definitionChanged: i.definition !== undefined,
    ...(i.renames && Object.keys(i.renames).length ? { renames: i.renames } : {}),
    ...("schemaChange" in o && o.schemaChange ? { entriesNeedingFix: o.schemaChange.affected, unpublished: o.schemaChange.unpublished } : {}),
    ...(i.folder !== undefined ? { folder: i.folder } : {}),
  }),
});

export const contentTypeDelete = defineCommand({
  name: "content_type.delete",
  resource: "content_type",
  input: z.object({ uid: uidSchema }),
  permission: ctbPermission(PermissionAction.Delete),
  async execute(input, ctx) {
    const current = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.uid);
    await ctx.db.delete(contentTypes).where(eq(contentTypes.id, current.id));
    if (!isFormType(current)) await rememberTypeFolders(ctx, current.kind as ContentTypeKind, [current.folder]); // its folder survives the last type (38-IMPL D5)
    ctx.services.events.emit("content-types-changed", ctx.workspaceId);
    return { id: current.id, uid: current.uid };
  },
  resourceId: (_i, o) => o.id,
  auditPayload: (i) => ({ uid: i.uid }),
});

export const contentTypeGet = defineCommand({
  name: "content_type.get",
  resource: "content_type",
  skipAudit: true,
  input: z.object({ uid: uidSchema }),
  permission: ctbPermission(PermissionAction.Read),
  async execute(input, ctx) {
    return withKind(await getContentTypeByUid(ctx.db, ctx.workspaceId, input.uid));
  },
});

export const contentTypeList = defineCommand({
  name: "content_type.list",
  resource: "content_type",
  skipAudit: true,
  input: z.object({}).default({}),
  permission: ctbPermission(PermissionAction.Read),
  async execute(_input, ctx) {
    const rows = await ctx.db
      .select({
        ...getTableColumns(contentTypes),
        // For CM nav counts — excludes variant children.
        // Note: in a correlated subquery ${contentTypes.id} loses its qualifier and
        // compares against e.id (same drizzle trap as asset usageCount) — use raw qualifiers.
        entryCount: sql<number>`(select count(*)::int from entries e
          where e.content_type_id = content_types.id and e.parent_entry_id is null)`,
      })
      .from(contentTypes)
      .where(eq(contentTypes.workspaceId, ctx.workspaceId))
      .orderBy(asc(contentTypes.uid));
    return rows.map(withKind);
  },
});
