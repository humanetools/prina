/**
 * Taking a submission (76-IMPL F2): what a visitor sent becomes one entry of a form type.
 *
 * The caller is anyone on the internet. So the values are picked, not accepted: only the fields a
 * visitor fills in are read, everything else in the request is dropped, and what remains is checked
 * field by field before the entry command sees it. The entry is written by the system actor —
 * whoever's browser sent the request, their admin session plays no part.
 */
import { and, eq, sql } from "drizzle-orm";
import { ActorType, FieldType, type FieldDef } from "@prina/shared";
import type { Db } from "../../db/client.js";
import type { CommandCtx, Services } from "../../commands/context.js";
import { entries } from "../../db/schema/index.js";
import { AppError, ValidationError } from "../../lib/errors.js";
import type { ContentTypeRow } from "../content-type/repo.js";
import { entryCreate } from "../entry/commands.js";
import { validateEntryValues } from "../entry/validate.js";
import { FORMAT_PATTERNS } from "../../content/field-types/basic.js";
import { enqueueFormSubmitted, WEBHOOKS_PENDING } from "../webhook/delivery.js";

/** A field of the request that is never a value: a hidden input people leave empty and scripts fill in */
export const HONEYPOT_FIELD = "_gotcha";

type Values = Record<string, unknown>;
type Loose = FieldDef & Record<string, unknown>;

/** The fields a visitor fills in — everything not marked `internal` */
export const visitorFields = (type: ContentTypeRow): Loose[] =>
  (type.definition.fields as Loose[]).filter((f) => f.internal !== true);

/**
 * What a frontend needs to draw the form and check it before sending: the visitor's fields with the
 * rules a value has to meet. Internal fields are not part of it — their names are not published either.
 */
export function publicFormDefinition(type: ContentTypeRow) {
  const pick = (f: Loose, keys: string[]) => Object.fromEntries(keys.filter((k) => f[k] !== undefined).map((k) => [k, f[k]]));
  return {
    uid: type.uid,
    name: type.name,
    description: type.description ?? null,
    fields: visitorFields(type).map((f) => ({
      name: f.name,
      type: f.type,
      ...pick(f, ["label", "description", "required"]),
      ...(f.type === FieldType.Text ? pick(f, ["format", "multiline", "minLength", "maxLength", "pattern"]) : {}),
      ...(f.type === FieldType.Number ? pick(f, ["min", "max", "integer"]) : {}),
      ...(f.type === FieldType.Date ? pick(f, ["withTime"]) : {}),
      ...(f.type === FieldType.Enum ? pick(f, ["options", "multiple"]) : {}),
    })),
    /** send this field empty — a submission that fills it in is dropped */
    honeypot: HONEYPOT_FIELD,
  };
}

const FORMAT_HINT: Record<string, string> = {
  email: "Enter a valid email address",
  url: "Enter a web address starting with http:// or https://",
  tel: "Enter a valid phone number",
};
const NOT_AS_EXPECTED = "This value is not in the expected form";
/** A first reading of each format — the same rules the schema applies, an address being the one it knows better */
const FORMAT_CHECKS: Record<string, RegExp | undefined> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  url: new RegExp(FORMAT_PATTERNS.url),
  tel: new RegExp(FORMAT_PATTERNS.tel),
};
/** A field's own pattern, read the way JSON Schema reads it; a pattern that does not compile decides nothing here */
function matches(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern, "u").test(value);
  } catch {
    return true;
  }
}

const TRUE = new Set(["true", "on", "1", "yes"]);
const FALSE = new Set(["false", "off", "0", "no"]);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * One value as it arrived (a string from an HTML form, or JSON) → the value the field stores,
 * or the reason it cannot be one. `undefined` value = the field was left empty.
 */
function read(field: Loose, raw: unknown): { value?: unknown; error?: string } {
  // an HTML form repeats the key for a group of checkboxes; a single field takes the last one
  const one = Array.isArray(raw) && !(field.type === FieldType.Enum && field.multiple) ? raw[raw.length - 1] : raw;
  if (one === undefined || one === null) return {};
  switch (field.type) {
    case FieldType.Text: {
      if (typeof one !== "string") return { error: "Enter text" };
      const v = field.multiline ? one.replace(/\r\n/g, "\n").trim() : one.trim();
      if (v === "") return {};
      const length = [...v].length;
      if (typeof field.maxLength === "number" && length > field.maxLength) return { error: `Use at most ${field.maxLength} characters` };
      if (typeof field.minLength === "number" && length < field.minLength) return { error: `Use at least ${field.minLength} characters` };
      // Said here so every problem of a submission comes back at once; the schema check below stays the authority
      const format = typeof field.format === "string" ? field.format : null;
      if (format && !FORMAT_CHECKS[format]?.test(v)) return { error: FORMAT_HINT[format] ?? NOT_AS_EXPECTED };
      if (typeof field.pattern === "string" && !matches(field.pattern, v)) return { error: NOT_AS_EXPECTED };
      return { value: v };
    }
    case FieldType.Number: {
      if (typeof one === "string" && one.trim() === "") return {};
      const n = typeof one === "number" ? one : typeof one === "string" ? Number(one.trim()) : NaN;
      if (!Number.isFinite(n)) return { error: "Enter a number" };
      if (field.integer && !Number.isInteger(n)) return { error: "Enter a whole number" };
      if (typeof field.min === "number" && n < field.min) return { error: `Enter ${field.min} or more` };
      if (typeof field.max === "number" && n > field.max) return { error: `Enter ${field.max} or less` };
      return { value: n };
    }
    case FieldType.Boolean: {
      if (typeof one === "boolean") return { value: one };
      const s = typeof one === "string" ? one.trim().toLowerCase() : "";
      if (s === "") return {};
      if (TRUE.has(s)) return { value: true };
      if (FALSE.has(s)) return { value: false };
      return { error: "Choose yes or no" };
    }
    case FieldType.Date: {
      if (typeof one !== "string") return { error: "Enter a date" };
      const s = one.trim();
      if (s === "") return {};
      if (!field.withTime) return DATE_ONLY.test(s) && !Number.isNaN(Date.parse(s)) ? { value: s } : { error: "Enter a date as YYYY-MM-DD" };
      // <input type="datetime-local"> sends no seconds and no zone — store the full form
      const t = new Date(s);
      return Number.isNaN(t.getTime()) ? { error: "Enter a date and time" } : { value: t.toISOString() };
    }
    case FieldType.Enum: {
      const options = (field.options as string[]) ?? [];
      if (field.multiple) {
        const list = (Array.isArray(raw) ? raw : [raw]).filter((x) => !(typeof x === "string" && x.trim() === ""));
        if (list.some((x) => typeof x !== "string" || !options.includes(x))) return { error: "Choose from the options" };
        const unique = [...new Set(list as string[])];
        return unique.length === 0 ? {} : { value: options.filter((o) => unique.includes(o)) };
      }
      if (typeof one !== "string") return { error: "Choose one of the options" };
      if (one.trim() === "") return {};
      return options.includes(one) ? { value: one } : { error: "Choose one of the options" };
    }
    default:
      // a form type holds only the five kinds above (definition-validator) — anything else is not read
      return {};
  }
}


export interface PickedSubmission {
  values: Values;
  /** field name → what is wrong with it, in words for the person filling in the form */
  errors: Record<string, string>;
}

/**
 * The visitor's fields out of a request body: read, shaped and checked for presence. Internal fields,
 * unknown keys and everything starting with `_` never get past here.
 */
export function pickSubmission(type: ContentTypeRow, body: Values): PickedSubmission {
  const values: Values = {};
  const errors: Record<string, string> = {};
  for (const field of visitorFields(type)) {
    const { value, error } = read(field, body[field.name]);
    if (error) {
      errors[field.name] = error;
      continue;
    }
    // a required tick box is consent: it has to be ticked, "no" is not an answer
    const missing = value === undefined || (field.type === FieldType.Boolean && value === false);
    if (field.required && missing) {
      errors[field.name] = field.type === FieldType.Boolean ? "This has to be ticked" : "This is required";
      continue;
    }
    if (value !== undefined) values[field.name] = value;
  }
  return { values, errors };
}

/** The first path segment of an issue ("email: must match format …") */
const fieldOfIssue = (issue: string): string => issue.split(":")[0]!.split(".")[0]!.trim();

export class SubmissionRejected extends AppError {
  constructor(public readonly fields: Record<string, string>) {
    super("VALIDATION_ERROR", "Some fields need another look", 422, { fields });
  }
}

/** Submissions the type has taken since the server's midnight — the daily cap is counted here, across instances */
export async function submissionsToday(db: Db, contentTypeId: string): Promise<number> {
  const r = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(entries)
    .where(and(eq(entries.contentTypeId, contentTypeId), sql`${entries.createdAt} >= date_trunc('day', now())`));
  return r[0]?.n ?? 0;
}

/**
 * Store one submission. Throws SubmissionRejected with a message per field when the values do not fit.
 * The entry and the `form.submitted` webhook rows are written in one transaction.
 */
export async function storeSubmission(
  deps: { db: Db; services: Services },
  workspaceId: string,
  type: ContentTypeRow,
  body: Values,
  /** what the audit log names as the writer — the public form by default; the chatbot names its action */
  via = `form:${type.uid}`,
): Promise<{ entryId: string }> {
  const picked = pickSubmission(type, body);
  if (Object.keys(picked.errors).length > 0) throw new SubmissionRejected(picked.errors);

  const ctx: CommandCtx = {
    db: deps.db,
    workspaceId,
    actor: { type: ActorType.System, label: via },
    services: deps.services,
  };
  // The schema is the authority (format, pattern, the enum's options). Its wording is for developers,
  // so each field it flags gets a sentence a visitor can act on.
  try {
    await validateEntryValues(ctx, type, picked.values);
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    const issues = ((e.details as { issues?: string[] } | undefined)?.issues ?? []).map(String);
    const byName = new Map(visitorFields(type).map((f) => [f.name, f]));
    const fields: Record<string, string> = {};
    for (const issue of issues) {
      const field = byName.get(fieldOfIssue(issue));
      if (!field || fields[field.name]) continue;
      fields[field.name] = FORMAT_HINT[String(field.format ?? "")] ?? NOT_AS_EXPECTED;
    }
    throw new SubmissionRejected(Object.keys(fields).length > 0 ? fields : { _form: "The submission could not be read" });
  }

  const entryId = await deps.db.transaction(async (tx) => {
    const inTx = { ...ctx, db: tx as unknown as Db };
    const created = await entryCreate.run({ typeUid: type.uid, values: picked.values }, inTx);
    await enqueueFormSubmitted(inTx.db, { workspaceId, typeUid: type.uid, entryId: created.entry.id });
    return created.entry.id;
  });
  deps.services.events.emit(WEBHOOKS_PENDING);
  return { entryId };
}
