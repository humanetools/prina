/**
 * Validation problems in words a person editing content can act on (88-IMPL).
 *
 * Ajv reports every way a value failed to match: each field also allows null ("must be null"), and a block
 * in a dynamic zone is tried against every component the zone allows — one item missing from a list came out
 * as dozens of "must NOT have additional properties" lines about components the block is not. Here the
 * branches that were never meant are dropped, and what is left is said once per place.
 */
import type { ErrorObject } from "ajv";
import type { ContentTypeDefinition, FieldDef } from "@prina/shared";
import { FieldType } from "@prina/shared";

export interface FieldProblem {
  /** `sections[0].cards` — the notation the entry screen and `completeness.missing` use */
  path: string;
  /** the top-level field it sits in */
  field: string;
  message: string;
}

const segments = (pointer: string): string[] =>
  pointer.split("/").slice(1).map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

const at = (value: unknown, path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), value);

/** ["sections","0","cards"] → `sections[0].cards` */
export const pathText = (path: string[]): string =>
  path.reduce((out, k) => (/^\d+$/.test(k) ? `${out}[${k}]` : out ? `${out}.${k}` : k), "");

const TYPE_WORDS: Record<string, string> = {
  string: "text", number: "a number", integer: "a whole number", boolean: "true or false", array: "a list", object: "a group of fields",
};
const FORMAT_WORDS: Record<string, string> = {
  email: "is not an e-mail address (name@example.com)",
  date: "is not a date (YYYY-MM-DD)",
  "date-time": "is not a date and time",
  uuid: "does not point at an existing item",
};
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

function sentence(e: ErrorObject, value: unknown): string {
  const p = e.params as Record<string, unknown>;
  const limit = Number(p.limit);
  const count = Array.isArray(value) ? value.length : 0;
  switch (e.keyword) {
    case "minItems": return `needs at least ${plural(limit, "item")} — it has ${count}`;
    case "maxItems": return limit === 0 ? "takes no items here" : `takes at most ${plural(limit, "item")} — it has ${count}`;
    case "minLength": return `needs at least ${plural(limit, "character")}`;
    case "maxLength": return `is too long — at most ${plural(limit, "character")}${typeof value === "string" ? `, it has ${[...value].length}` : ""}`;
    case "minimum": return `must be ${limit} or more`;
    case "maximum": return `must be ${limit} or less`;
    case "enum": return `must be one of: ${(p.allowedValues as unknown[]).map(String).join(", ")}`;
    case "format": return FORMAT_WORDS[String(p.format)] ?? `is not a valid ${String(p.format)}`;
    case "pattern":
      if (String(p.pattern) === "^https?://[^\\s]+$") return "is not a web address — it starts with http:// or https:// and has no spaces";
      if (String(p.pattern).startsWith("^\\+?[0-9][0-9 ()")) return "is not a phone number";
      return `is not in the form this field asks for (${String(p.pattern)})`;
    case "type": return `must be ${[p.type].flat().map((t) => TYPE_WORDS[String(t)] ?? String(t)).join(" or ")}`;
    case "additionalProperties": return "is not a field of this type";
    case "required": return `is missing '${String(p.missingProperty)}'`;
    case "uniqueItems": return "has the same item twice";
    default: return e.message ?? "is not valid";
  }
}

/** Ajv errors (allErrors) of one validated value → one problem per place, the actionable ones only */
export function explainSchemaErrors(errors: ErrorObject[] | null | undefined, values: unknown): FieldProblem[] {
  const all = errors ?? [];
  // A block names its component; the zone's branches for other components do not concern it
  const wrong = all
    .filter((e) => e.keyword === "const" && e.instancePath.endsWith("/__component"))
    .map((e) => ({
      at: e.instancePath.slice(0, -"/__component".length),
      branch: e.schemaPath.slice(0, e.schemaPath.lastIndexOf("/properties/__component")),
    }));
  const inWrongBranch = (e: ErrorObject) =>
    wrong.some((w) => e.schemaPath.startsWith(`${w.branch}/`) && (e.instancePath === w.at || e.instancePath.startsWith(`${w.at}/`)));

  const byPlace = new Map<string, { rank: number; problem: FieldProblem }>();
  const add = (path: string[], message: string, rank: number) => {
    const text = pathText(path) || "(root)";
    const had = byPlace.get(text);
    if (!had || rank < had.rank) byPlace.set(text, { rank, problem: { path: text, field: path[0] ?? "(root)", message } });
  };
  const wrappers: string[][] = [];
  for (const e of all) {
    if (inWrongBranch(e)) continue;
    const path = segments(e.instancePath);
    if (e.keyword === "anyOf" || e.keyword === "oneOf") {
      wrappers.push(path);
      continue;
    }
    // every field may be empty — that branch is never what went wrong
    if (e.keyword === "type" && (e.params as { type?: unknown }).type === "null") continue;
    if (e.keyword === "additionalProperties") path.push(String((e.params as { additionalProperty: string }).additionalProperty));
    // a value of the right kind that breaks a rule says more than "or it could have been an object"
    add(path, sentence(e, at(values, segments(e.instancePath))), e.keyword === "type" ? 1 : 0);
  }
  // a wrapper speaks only when nothing in it did: the block's component is not allowed here
  for (const path of wrappers) {
    const text = pathText(path) || "(root)";
    if ([...byPlace.keys()].some((k) => k === text || k.startsWith(`${text}.`) || k.startsWith(`${text}[`))) continue;
    const value = at(values, path);
    const uid = value && typeof value === "object" ? (value as { __component?: unknown }).__component : undefined;
    add(path, uid ? `'${String(uid)}' cannot be used here` : "is not a value this field takes", 2);
  }
  return [...byPlace.values()].map((v) => v.problem);
}

/** `sections[0].cards` → "Sections 1 (Card list) › Cards" — the names the editor sees on the screen */
export function labelOfPath(
  path: string,
  definition: ContentTypeDefinition,
  values: unknown,
  components: Map<string, { name?: string; definition: ContentTypeDefinition }>,
): string {
  const keys = path.replace(/\[(\d+)\]/g, ".$1").split(".");
  const out: string[] = [];
  let def: ContentTypeDefinition | undefined = definition;
  let field: FieldDef | undefined;
  let value: unknown = values;
  for (const key of keys) {
    value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    if (/^\d+$/.test(key) && field) {
      const uid: string | undefined = field.type === FieldType.DynamicZone ? String((value as { __component?: unknown } | undefined)?.__component) : undefined;
      const comp = uid ? components.get(uid) : undefined;
      out[out.length - 1] += ` ${Number(key) + 1}${comp?.name ? ` (${comp.name})` : ""}`;
      if (comp) def = comp.definition;
      continue;
    }
    field = def?.fields.find((f) => f.name === key) as FieldDef | undefined;
    out.push(field?.label || key);
    def = field?.type === FieldType.Component ? components.get(field.component)?.definition : undefined;
  }
  return out.join(" › ");
}
