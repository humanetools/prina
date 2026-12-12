/**
 * Stable block ids for dynamic-zone blocks (39-IMPL).
 *
 * A block is `{ __component, …fields }` stored by position. Authoring canvases need an identity that
 * survives reordering (overlay selection, inline-edit markers `data-blk`, partial re-render), so every
 * block carries `_id`. Ids are assigned here on save when a client did not send one — REST, MCP and
 * the admin all pass through persistEntryValues, so no writer can store an id-less block.
 * Nested zones (a block's component holding another dynamic zone) are walked too.
 *
 * Ids are unique across the entry: a block that repeats an id already used earlier (a duplicated block
 * copies its original's `_id`, and the blocks nested in it) gets a new one. The first keeps it, so the
 * original block's identity does not move.
 */
import { randomUUID } from "node:crypto";
import { DYNAMIC_ZONE_BLOCK_ID, FieldType } from "@prina/shared";
import type { ContentTypeDefinition, FieldDef } from "@prina/shared";
import type { ComponentMap } from "../../content/relation-paths.js";

const MAX_DEPTH = 8;

function newId(taken: Set<string>): string {
  let id = randomUUID().slice(0, 8);
  while (taken.has(id)) id = randomUUID().slice(0, 8);
  taken.add(id);
  return id;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Every `_id` already in the values — new ids avoid them */
function collectIds(v: unknown, into: Set<string>, depth = 0): Set<string> {
  if (depth > 40) return into;
  if (Array.isArray(v)) for (const x of v) collectIds(x, into, depth + 1);
  else if (isObject(v)) {
    const id = v[DYNAMIC_ZONE_BLOCK_ID];
    if (typeof id === "string" && id) into.add(id);
    for (const x of Object.values(v)) if (typeof x === "object" && x !== null) collectIds(x, into, depth + 1);
  }
  return into;
}

/** Returns a copy of `values` where every dynamic-zone block has a string `_id` unique across the entry */
export function ensureBlockIds(
  definition: ContentTypeDefinition,
  values: Record<string, unknown>,
  componentMap: ComponentMap,
): Record<string, unknown> {
  const taken = collectIds(values, new Set<string>());
  const seen = new Set<string>();
  const walkObject = (
    def: ContentTypeDefinition,
    obj: Record<string, unknown>,
    depth: number,
  ): Record<string, unknown> => {
    if (depth > MAX_DEPTH) return obj;
    let out: Record<string, unknown> | null = null;
    const set = (key: string, v: unknown) => {
      if (!out) out = { ...obj };
      out[key] = v;
    };
    for (const field of def.fields as FieldDef[]) {
      const value = obj[field.name];
      if (value === null || value === undefined) continue;
      if (field.type === FieldType.Component) {
        const comp = componentMap.get(field.component);
        if (!comp) continue;
        if (field.repeatable && Array.isArray(value)) {
          const next = value.map((item) =>
            isObject(item) ? walkObject(comp, item, depth + 1) : item,
          );
          if (next.some((n, i) => n !== value[i])) set(field.name, next);
        } else if (isObject(value)) {
          const next = walkObject(comp, value, depth + 1);
          if (next !== value) set(field.name, next);
        }
      } else if (field.type === FieldType.DynamicZone) {
        if (!Array.isArray(value)) continue;
        let changed = false;
        const next = value.map((block) => {
          if (!isObject(block)) return block;
          let b = block;
          // the block's own id first (document order: a block before the blocks nested in it)
          const own = b[DYNAMIC_ZONE_BLOCK_ID];
          if (typeof own !== "string" || !own || seen.has(own)) {
            b = { ...b, [DYNAMIC_ZONE_BLOCK_ID]: newId(taken) };
            changed = true;
          }
          seen.add(b[DYNAMIC_ZONE_BLOCK_ID] as string);
          const comp = componentMap.get(String(b.__component ?? ""));
          if (comp) {
            const walked = walkObject(comp, b, depth + 1);
            if (walked !== b) {
              b = walked;
              changed = true;
            }
          }
          return b;
        });
        if (changed) set(field.name, next);
      }
    }
    return out ?? obj;
  };
  return walkObject(definition, values, 0);
}
