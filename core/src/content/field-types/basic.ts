/** Primitive value field types: text / number / boolean / date / enum / json (T1.2) */
import { z } from "zod";
import { FieldType, TEXT_FORMATS } from "@prina/shared";
import type {
  TextFieldDef,
  NumberFieldDef,
  BooleanFieldDef,
  DateFieldDef,
  EnumFieldDef,
  JsonFieldDef,
} from "@prina/shared";
import { baseDefShape } from "./base-def.js";
import type { FieldTypeHandler } from "./registry.js";

/**
 * Text formats the JSON Schema vocabulary has no usable word for. `uri` refuses a path in Korean or
 * any other non-ASCII script, which a real address may well have, so a web address is checked by shape:
 * http or https, then anything without whitespace. A phone number is digits with the usual separators.
 */
export const FORMAT_PATTERNS: Record<Exclude<TextFieldDef["format"], "email" | undefined>, string> = {
  url: "^https?://[^\\s]+$",
  tel: "^\\+?[0-9][0-9 ().-]{4,24}$",
};

export const textField: FieldTypeHandler<TextFieldDef> = {
  type: FieldType.Text,
  defSchema: z.object({
    ...baseDefShape,
    type: z.literal(FieldType.Text),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().positive().optional(),
    pattern: z.string().optional(),
    /** what the text has to be — checked on every save (76-IMPL) */
    format: z.enum(TEXT_FORMATS).optional(),
    multiline: z.boolean().optional(),
    unique: z.boolean().optional(),
    /**
     * What the field means to the knowledge surface. Core only stores it.
     * `subject` (57-IMPL): what the entry is about — same subject, same type, both current = a contradiction.
     * `summary` (63-IMPL): the entry in one line — what the table of contents shows next to its title.
     */
    role: z.enum(["subject", "summary"]).optional(),
  }),
  toJsonSchema(def) {
    const s: Record<string, unknown> = { type: "string" };
    if (def.minLength !== undefined) s.minLength = def.minLength;
    if (def.maxLength !== undefined) s.maxLength = def.maxLength;
    if (def.pattern !== undefined) s.pattern = def.pattern;
    // The format's own rule sits beside the field's `pattern`, not in place of it
    if (def.format === "email") s.format = "email";
    else if (def.format !== undefined) s.allOf = [{ pattern: FORMAT_PATTERNS[def.format] }];
    return s;
  },
  extractText: (_def, value) => (typeof value === "string" ? value : ""),
  indexHint: (def) =>
    def.unique ? `values->>'${def.name}' (unique generated column candidate)` : null,
};

export const numberField: FieldTypeHandler<NumberFieldDef> = {
  type: FieldType.Number,
  defSchema: z.object({
    ...baseDefShape,
    type: z.literal(FieldType.Number),
    min: z.number().optional(),
    max: z.number().optional(),
    integer: z.boolean().optional(),
  }),
  toJsonSchema(def) {
    const s: Record<string, unknown> = { type: def.integer ? "integer" : "number" };
    if (def.min !== undefined) s.minimum = def.min;
    if (def.max !== undefined) s.maximum = def.max;
    return s;
  },
};

export const booleanField: FieldTypeHandler<BooleanFieldDef> = {
  type: FieldType.Boolean,
  defSchema: z.object({ ...baseDefShape, type: z.literal(FieldType.Boolean) }),
  toJsonSchema: () => ({ type: "boolean" }),
  /** For boolean, false is also a valid value — only null/undefined count as unfilled */
  isFilled: (_def, value) => value !== null && value !== undefined,
};

export const dateField: FieldTypeHandler<DateFieldDef> = {
  type: FieldType.Date,
  defSchema: z.object({
    ...baseDefShape,
    type: z.literal(FieldType.Date),
    withTime: z.boolean().optional(),
    /** 57-IMPL: the span in which the entry holds. Core only stores it. */
    role: z.enum(["valid_from", "valid_until"]).optional(),
  }),
  toJsonSchema: (def) => ({
    type: "string",
    format: def.withTime ? "date-time" : "date",
  }),
};

export const enumField: FieldTypeHandler<EnumFieldDef> = {
  type: FieldType.Enum,
  defSchema: z.object({
    ...baseDefShape,
    type: z.literal(FieldType.Enum),
    options: z.array(z.string().min(1)).min(1),
    /** several options at once — the value is a list of options (76-IMPL) */
    multiple: z.boolean().optional(),
    /** the value a new entry or block starts with when none is given — one of the options */
    default: z.string().min(1).optional(),
    /** 57-IMPL: what the entry is about — same subject, same type, both current = a contradiction. Core only stores it. */
    role: z.enum(["subject"]).optional(),
  }).superRefine((def, ctx) => {
    if (def.default !== undefined && !def.options.includes(def.default)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "The default must be one of the options" });
    }
    if (def.multiple && def.default !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "A field that takes several options has no default" });
    }
    if (def.multiple && def.role !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["role"], message: "A field that takes several options cannot be the subject" });
    }
  }),
  toJsonSchema: (def) =>
    def.multiple
      ? { type: "array", items: { type: "string", enum: def.options }, uniqueItems: true }
      : { type: "string", enum: def.options, ...(def.default !== undefined ? { default: def.default } : {}) },
  extractText: (def, value) =>
    def.multiple && Array.isArray(value) ? value.filter((v) => typeof v === "string").join(" ") : "",
};

export const jsonField: FieldTypeHandler<JsonFieldDef> = {
  type: FieldType.Json,
  defSchema: z.object({ ...baseDefShape, type: z.literal(FieldType.Json) }),
  /** Arbitrary JSON — no schema constraints */
  toJsonSchema: () => ({}),
};
