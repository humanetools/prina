import { z } from "zod";

/** Field API key: lowercase-start snake/camel allowed, JSONB key & GraphQL compatible */
export const fieldNameSchema = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,63}$/, "Field name must start with a lowercase letter and contain only letters, digits or _");

/** Common properties for all field definitions (kept in sync with BaseFieldDef) */
export const baseDefShape = {
  name: fieldNameSchema,
  label: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  required: z.boolean().optional(),
  localized: z.boolean().optional(),
  completenessWeight: z.number().positive().max(100).optional(),
  /** When the field joined an existing definition — set by the server on update (56-IMPL), never by callers */
  addedAt: z.string().max(40).optional(),
  /** Filled by an integration — the admin shows it read-only; the API writes it as any field */
  managed: z.boolean().optional(),
  managedBy: z.string().min(1).max(60).optional(),
  /** In the entry's search text or not — text-like fields default in, JSON out */
  searchable: z.boolean().optional(),
  /** Form types only: filled in by the people handling submissions, never by the visitor (76-IMPL) */
  internal: z.boolean().optional(),
};
