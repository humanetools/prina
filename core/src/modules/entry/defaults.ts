/**
 * Defaults of a definition — the value a field starts with when a new entry (or a block in it) is created
 * without one. Only an absent key is filled: an explicit null means "left empty on purpose" and stays.
 * Existing entries are never touched — a default added later does not rewrite what is stored.
 */
import { FieldType } from "@prina/shared";
import type { ContentTypeDefinition, FieldDef } from "@prina/shared";

type ResolveComponent = (uid: string) => ContentTypeDefinition | undefined;
const MAX_DEPTH = 12;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const defaultOf = (field: FieldDef): unknown => (field.type === FieldType.Enum ? (field as { default?: string }).default : undefined);

export function applyDefaults(definition: ContentTypeDefinition, values: Record<string, unknown>, resolveComponent: ResolveComponent, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values };
  for (const field of definition.fields) {
    const value = out[field.name];
    if (value === undefined) {
      const d = defaultOf(field);
      if (d !== undefined) out[field.name] = d;
      continue;
    }
    if (depth >= MAX_DEPTH) continue;
    if (field.type === FieldType.Component) {
      const def = resolveComponent((field as { component: string }).component);
      if (!def) continue;
      if (Array.isArray(value)) out[field.name] = value.map((item) => (isObject(item) ? applyDefaults(def, item, resolveComponent, depth + 1) : item));
      else if (isObject(value)) out[field.name] = applyDefaults(def, value, resolveComponent, depth + 1);
    } else if (field.type === FieldType.DynamicZone && Array.isArray(value)) {
      out[field.name] = value.map((block) => {
        if (!isObject(block) || typeof block.__component !== "string") return block;
        const def = resolveComponent(block.__component);
        return def ? applyDefaults(def, block, resolveComponent, depth + 1) : block;
      });
    }
  }
  return out;
}
