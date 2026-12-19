/**
 * What the kind of a type decides (76-IMPL).
 *
 * A form type receives what visitors send. Its entries are never published and no public surface reads
 * them; the type is not rendered, has one language and no variants. These are properties of the kind —
 * there is no option that turns one of them off — so every rule lives here and the callers only ask.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { ContentTypeKind, FieldType, type ContentTypeDefinition } from "@prina/shared";
import { components, contentTypes } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";
import { ValidationError } from "../../lib/errors.js";

/**
 * How it is stored: a form type is a row with `is_form` set and the stored kind `collection` (db/schema).
 * Everyone outside this file sees one thing, the kind `form` — rows are given that kind when they leave
 * (`withKind`), and a row straight from the table answers through `isFormType`.
 */
type Kinded = { kind?: string; isForm?: boolean };
export const isFormType = (type: Kinded): boolean => type.isForm === true || type.kind === ContentTypeKind.Form;

/** A row as callers see it: `kind` says `form` for a form type, and the storage column is not shown */
export function withKind<T extends { kind: string; isForm: boolean }>(row: T): Omit<T, "isForm"> {
  const { isForm, ...rest } = row;
  return { ...rest, kind: isForm ? ContentTypeKind.Form : row.kind };
}

/** Query condition: leave form types out. Every public or machine-facing read of the type table carries it. */
export const notFormKind = eq(contentTypes.isForm, false);
/** Query condition: form types only */
export const formKind = eq(contentTypes.isForm, true);

/** The same condition for hand-written SQL, given the alias `content_types` has in that query */
export const notFormKindSql = (alias: string): SQL => sql`NOT ${sql.raw(alias)}.is_form`;

/** Refuse an operation a form type does not have. `what` completes "A form type …". */
export function assertNotFormType(type: Kinded & { uid: string }, what: string): void {
  if (isFormType(type)) throw new ValidationError(`'${type.uid}' is a form type — a form type ${what}`);
}

/** The kind of a type by uid, or null when there is no such type */
export async function kindOfType(db: Db, workspaceId: string, uid: string): Promise<string | null> {
  const [row] = await db
    .select({ kind: contentTypes.kind, isForm: contentTypes.isForm })
    .from(contentTypes)
    .where(and(eq(contentTypes.workspaceId, workspaceId), eq(contentTypes.uid, uid)))
    .limit(1);
  return row ? (row.isForm ? ContentTypeKind.Form : row.kind) : null;
}

const relationTargets = (definition: ContentTypeDefinition): string[] =>
  definition.fields
    .filter((f) => f.type === FieldType.Relation)
    .map((f) => (f as { target?: string }).target)
    .filter((t): t is string => typeof t === "string" && t.length > 0);

/**
 * A relation never points at a form type: populate would carry a submission out with the entry that
 * links to it. Checked whenever a type or component definition is saved.
 */
export async function assertNoFormRelationTargets(db: Db, workspaceId: string, definition: ContentTypeDefinition): Promise<void> {
  const targets = [...new Set(relationTargets(definition))];
  if (targets.length === 0) return;
  const forms = await db
    .select({ uid: contentTypes.uid })
    .from(contentTypes)
    .where(and(eq(contentTypes.workspaceId, workspaceId), formKind));
  const formUids = new Set(forms.map((f) => f.uid));
  const hit = targets.filter((t) => formUids.has(t));
  if (hit.length > 0) {
    throw new ValidationError(`A relation cannot point at a form type (${hit.join(", ")}) — submissions are not linked into content`);
  }
}

/**
 * The other direction: a form type cannot take a uid some relation already names as its target
 * (a relation may be saved before its target exists).
 */
export async function assertNotARelationTarget(db: Db, workspaceId: string, uid: string): Promise<void> {
  const probe = JSON.stringify([{ type: FieldType.Relation, target: uid }]);
  const [inType] = await db
    .select({ uid: contentTypes.uid })
    .from(contentTypes)
    .where(and(eq(contentTypes.workspaceId, workspaceId), sql`${contentTypes.definition} -> 'fields' @> ${probe}::jsonb`))
    .limit(1);
  const [inComponent] = inType
    ? [undefined]
    : await db
        .select({ uid: components.uid })
        .from(components)
        .where(and(eq(components.workspaceId, workspaceId), sql`${components.definition} -> 'fields' @> ${probe}::jsonb`))
        .limit(1);
  const holder = inType?.uid ?? inComponent?.uid;
  if (holder) {
    throw new ValidationError(`'${uid}' is the target of a relation in '${holder}' — a form type cannot be a relation target`);
  }
}
