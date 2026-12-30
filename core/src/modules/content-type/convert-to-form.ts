/**
 * Turning a collection type into a form type (76-IMPL F5) — one way only.
 *
 * It exists for types that have been receiving what visitors send all along (the chatbot's lead form
 * stored into an ordinary type): their entries are submissions in everything but kind. Moving them
 * takes capabilities away and adds none — after it the entries can no longer be published or read
 * publicly — which is why this direction is safe and the other one does not exist.
 *
 * Refused unless the type already looks like a form type: plain value fields only, nothing links to it,
 * every entry a draft in the workspace's one language.
 */
import { z } from "zod";
import { and, count, eq, isNotNull, ne, or } from "drizzle-orm";
import { ContentTypeKind, EntryStatus, PermissionAction, SystemSubject } from "@prina/shared";
import { defineCommand } from "../../commands/define.js";
import { contentTypes, entries } from "../../db/schema/index.js";
import { AppError, ValidationError } from "../../lib/errors.js";
import { validateDefinition } from "../../content/definition-validator.js";
import { defaultLocale } from "../entry/save-helpers.js";
import { assertNotARelationTarget, isFormType, withKind } from "./kinds.js";
import { rememberTypeFolders } from "./folder-commands.js";
import { getContentTypeByUid } from "./repo.js";

export const contentTypeConvertToForm = defineCommand({
  name: "content_type.convert_to_form",
  resource: "content_type",
  input: z.object({
    uid: z.string().min(1).max(64),
    /** The kind cannot be changed back — the caller says so on purpose */
    confirm: z.literal(true, { errorMap: () => ({ message: "Send confirm: true — a form type cannot be turned back into a collection" }) }),
  }),
  permission: () => ({ action: PermissionAction.Update, subject: SystemSubject.ContentTypeBuilder }),
  async execute(input, ctx) {
    const type = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.uid);
    if (isFormType(type)) throw new ValidationError(`'${type.uid}' is already a form type`);
    if (type.kind !== ContentTypeKind.Collection) {
      throw new ValidationError("Only a collection type can become a form type");
    }

    const issues: string[] = [];
    // the definition has to be one a form type could have been created with
    try {
      validateDefinition(ctx.services.registry, type.definition, { isForm: true });
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      issues.push(...((e.details as { issues?: string[] } | undefined)?.issues ?? [e.message]));
    }
    try {
      await assertNotARelationTarget(ctx.db, ctx.workspaceId, type.uid);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      issues.push(e.message);
    }

    const mine = and(eq(entries.workspaceId, ctx.workspaceId), eq(entries.contentTypeId, type.id));
    const n = async (cond: ReturnType<typeof and>) => Number((await ctx.db.select({ n: count() }).from(entries).where(and(mine, cond)))[0]?.n ?? 0);
    const live = await n(or(ne(entries.status, EntryStatus.Draft), isNotNull(entries.publishedAt)));
    if (live > 0) issues.push(`${live} ${live === 1 ? "entry is" : "entries are"} published or on the way to it — take them back to draft first (a form type's entries are never published)`);
    const locale = await defaultLocale(ctx);
    const elsewhere = await n(ne(entries.locale, locale));
    if (elsewhere > 0) issues.push(`${elsewhere} ${elsewhere === 1 ? "entry is" : "entries are"} in another language than '${locale}' — a form type has one language`);
    const variants = await n(isNotNull(entries.parentEntryId));
    if (variants > 0) issues.push(`${variants} variant ${variants === 1 ? "entry" : "entries"} — a form type has no variants`);

    if (issues.length > 0) {
      throw new ValidationError(`'${type.uid}' cannot become a form type as it is`, { issues });
    }

    // not rendered any more: the structured-data type and the SEO options go; the form starts closed
    const { seo: _seo, ...keptOptions } = (type.options ?? {}) as Record<string, unknown>;
    const [row] = await ctx.db
      .update(contentTypes)
      .set({
        // stored as a collection that is a form (db/schema) — callers see the kind `form`
        isForm: true,
        schemaOrgType: null,
        schemaOrgSecondary: null,
        options: { ...keptOptions, form: { enabled: false } },
        // form types are not filed in folders
        folder: "/",
        // the public GraphQL schema is keyed by uid@version: bumping it drops the type from the next build
        version: type.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(contentTypes.id, type.id))
      .returning();
    ctx.services.events.emit("content-types-changed", ctx.workspaceId);
    // the folder it leaves stays in the collection tree (38-IMPL D5)
    await rememberTypeFolders(ctx, ContentTypeKind.Collection, [type.folder]);
    return withKind(row!);
  },
  resourceId: (_i, o) => o.id,
  auditPayload: (i) => ({ uid: i.uid, from: ContentTypeKind.Collection, to: ContentTypeKind.Form }),
});
