/**
 * Completeness score (T1.7)
 * [decision] On save, cache the score in entries.completeness (for list sorting/filtering);
 * on detail fetch, recompute everything including the missing list (always fresh). Revisit if performance suffers.
 *
 * Required fields are looked for at every depth: a required field of a component counts wherever that
 * component is filled in — in a component field, in each item of a repeatable one, in each block of a
 * dynamic zone. (Until 0.7.15 only the type's own fields were looked at, so a page built from blocks could
 * be published with its blocks' required fields empty.) A component that is not filled in at all asks for
 * nothing: its fields are required *of a component that is there*.
 */
import { FieldType } from "@prina/shared";
import type { CompletenessResult, ContentTypeDefinition, FieldDef } from "@prina/shared";
import type { FieldTypeRegistry } from "../../content/field-types/registry.js";
import { defaultIsFilled } from "../../content/field-types/registry.js";

export type ResolveComponent = (uid: string) => ContentTypeDefinition | undefined;

/** Deeper than any real definition goes — a cyclic component graph stops here */
const MAX_DEPTH = 12;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function computeCompleteness(
  registry: FieldTypeRegistry,
  definition: ContentTypeDefinition,
  values: Record<string, unknown>,
  resolveComponent?: ResolveComponent,
): CompletenessResult {
  let totalWeight = 0;
  let filledWeight = 0;
  const missing: CompletenessResult["missing"] = [];

  const walk = (fields: FieldDef[], obj: Record<string, unknown>, path: string, labels: string, depth: number): void => {
    for (const field of fields) {
      const value = obj[field.name];
      const at = path ? `${path}.${field.name}` : field.name;
      const label = field.label ?? field.name;
      const shown = labels ? `${labels} › ${label}` : label;

      if (field.required) {
        const weight = field.completenessWeight ?? 1;
        totalWeight += weight;
        const handler = registry.get(field.type);
        const filled = handler.isFilled ? handler.isFilled(field as never, value) : defaultIsFilled(value);
        if (filled) filledWeight += weight;
        else {
          const reason = handler.missingReason?.(field as never, value) ?? "Value is empty";
          // the top level keeps its plain label (as before); a nested field says where it is
          missing.push({ field: at, label: path ? shown : field.label, reason });
        }
      }
      if (!resolveComponent || depth >= MAX_DEPTH) continue;

      if (field.type === FieldType.Component) {
        const def = resolveComponent((field as { component: string }).component);
        if (!def) continue;
        if (Array.isArray(value)) {
          value.forEach((item, i) => {
            if (isObject(item)) walk(def.fields, item, `${at}[${i}]`, `${shown} ${i + 1}`, depth + 1);
          });
        } else if (isObject(value)) {
          walk(def.fields, value, at, shown, depth + 1);
        }
      } else if (field.type === FieldType.DynamicZone && Array.isArray(value)) {
        value.forEach((block, i) => {
          if (!isObject(block) || typeof block.__component !== "string") return;
          const def = resolveComponent(block.__component);
          if (def) walk(def.fields, block, `${at}[${i}]`, `${shown} ${i + 1}`, depth + 1);
        });
      }
    }
  };
  walk(definition.fields, values, "", "", 0);

  if (totalWeight === 0) return { score: 100, missing: [] };
  return { score: Math.round((filledWeight / totalWeight) * 100), missing };
}
