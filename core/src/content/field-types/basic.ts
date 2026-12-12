/** Primitive value field types: text / number / boolean / date / enum / json (T1.2) */
import { z } from "zod";
import { FieldType } from "@prina/shared";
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

export const textField: FieldTypeHandler<TextFieldDef> = {
  type: FieldType.Text,
  defSchema: z.object({
    ...baseDefShape,
    type: z.literal(FieldType.Text),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().positive().optional(),
    pattern: z.string().optional(),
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
    /** the value a new entry or block starts with when none is given — one of the options */
    default: z.string().min(1).optional(),
    /** 57-IMPL: what the entry is about — same subject, same type, both current = a contradiction. Core only stores it. */
    role: z.enum(["subject"]).optional(),
  }).superRefine((def, ctx) => {
    if (def.default !== undefined && !def.options.includes(def.default)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "The default must be one of the options" });
    }
  }),
  toJsonSchema: (def) => ({ type: "string", enum: def.options, ...(def.default !== undefined ? { default: def.default } : {}) }),
};

export const jsonField: FieldTypeHandler<JsonFieldDef> = {
  type: FieldType.Json,
  defSchema: z.object({ ...baseDefShape, type: z.literal(FieldType.Json) }),
  /** Arbitrary JSON — no schema constraints */
  toJsonSchema: () => ({}),
};
