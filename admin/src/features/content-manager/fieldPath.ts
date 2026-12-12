/**
 * Where a field sits in the entry, as the server names it in `completeness.missing` (`hero.title`,
 * `sections[0].cards[1].title`) — so the editor can mark the very field a required value is missing from.
 */
import { createContext } from "react";

/** The path of the field (or list item) the rows inside belong to — "" at the top of the form */
export const FieldPathContext = createContext<string>("");

/**
 * Required fields found empty at the last save (or failed publish): path → reason. null = nothing checked yet,
 * so a new or untouched entry is not covered in red before anyone tried to save it.
 */
export const MissingFieldsContext = createContext<ReadonlyMap<string, string> | null>(null);

export const childPath = (base: string, name: string): string => (base ? `${base}.${name}` : name);
export const itemPath = (base: string, index: number): string => `${base}[${index}]`;

/** How many marked fields sit at `prefix` or inside it — a collapsed block shows the count */
export function missingInside(missing: ReadonlyMap<string, string> | null, prefix: string): number {
  if (!missing) return 0;
  let n = 0;
  for (const path of missing.keys()) {
    if (path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`)) n++;
  }
  return n;
}
