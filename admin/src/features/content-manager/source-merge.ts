/**
 * "Use English value" (87-IMPL) — only what changed in the source goes into this language's value. A page part or a
 * section holds many values under one field: the ones the source did not touch keep this language's own words,
 * paths and pictures. A merge of three: the source before (`was`), the source now (`now`) and this version (`mine`).
 */
import { FieldType, type ComponentDef, type FieldDef } from "../../api/types";
import { sameValue } from "./source-compare";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const none = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** The parts of this version cannot be told apart from each other — only the whole source value can be put in */
export class CannotMerge extends Error {}

export function mergeSourceChange(field: FieldDef, was: unknown, now: unknown, mine: unknown, components: ComponentDef[]): unknown {
  if (none(now) || none(mine) || sameValue(mine, was)) return now;
  const inner = (uid: unknown) => components.find((c) => c.uid === uid)?.definition.fields;
  if (field.type === FieldType.DynamicZone || (field.type === FieldType.Component && (Array.isArray(now) || Array.isArray(mine)))) {
    return mergeBlocks(asBlocks(was), asBlocks(now), asBlocks(mine), (b) => inner(field.type === FieldType.DynamicZone ? b.__component : field.component), components);
  }
  if (field.type === FieldType.Component && isObj(now) && isObj(mine)) {
    return mergeFields(inner(field.component), isObj(was) ? was : {}, now, mine, components);
  }
  if (Array.isArray(now) && Array.isArray(mine)) return mergeList(Array.isArray(was) ? was : [], now, mine);
  return now;
}

const asBlocks = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : isObj(v) ? [v] : []);

function mergeFields(fields: FieldDef[] | undefined, was: Obj, now: Obj, mine: Obj, components: ComponentDef[]): Obj {
  // a component that is gone from the schema: nothing says how to read its values
  if (!fields) throw new CannotMerge();
  const out: Obj = { ...mine };
  for (const f of fields) {
    if (!sameValue(was[f.name], now[f.name])) out[f.name] = mergeSourceChange(f, was[f.name], now[f.name], mine[f.name], components) ?? null;
  }
  return out;
}

/** Which block of `to` each block of `from` is: the same `_id`, or — without ids — the same place among the same kinds */
function partners(from: Obj[], to: Obj[]): Map<Obj, Obj> {
  const out = new Map<Obj, Obj>();
  const left = new Set(to);
  for (const b of from) {
    const p = b._id ? to.find((x) => left.has(x) && x._id === b._id && x.__component === b.__component) : undefined;
    if (p) { out.set(b, p); left.delete(p); }
  }
  const restFrom = from.filter((b) => !out.has(b)), restTo = to.filter((b) => left.has(b));
  if (restFrom.length === 0 || restTo.length === 0) return out;
  // both sides know their blocks by id: what is left over is really another block
  if (restFrom.every((b) => b._id) && restTo.every((b) => b._id) && out.size > 0) return out;
  if (restFrom.length !== restTo.length || restFrom.some((b, i) => b.__component !== restTo[i]!.__component)) throw new CannotMerge();
  restFrom.forEach((b, i) => out.set(b, restTo[i]!));
  return out;
}

function mergeBlocks(was: Obj[], now: Obj[], mine: Obj[], fieldsOf: (b: Obj) => FieldDef[] | undefined, components: ComponentDef[]): Obj[] {
  const mineOf = partners(was, mine);
  // the source against itself: a block without a partner was added or removed, which is a change like any other
  const wasOf = new Map<Obj, Obj>();
  const free = new Set(was);
  const take = (y: Obj, x: Obj | undefined) => { if (x) { wasOf.set(y, x); free.delete(x); } };
  for (const y of now) if (y._id) take(y, was.find((x) => free.has(x) && x._id === y._id));
  for (const y of now) if (!wasOf.has(y)) take(y, was.find((x) => free.has(x) && sameValue(x, y)));
  now.forEach((y, i) => { const x = was[i]; if (!wasOf.has(y) && x && free.has(x) && !(x._id && y._id) && x.__component === y.__component) take(y, x); });

  const out: Obj[] = [];
  for (const y of now) {
    const x = wasOf.get(y);
    if (!x) { out.push(y); continue; }
    const m = mineOf.get(x);
    // this language left the block out on purpose — a change inside it does not bring it back
    if (!m) continue;
    out.push(sameValue(x, y) ? m : { ...mergeFields(fieldsOf(y), x, y, m, components), ...(m._id ? { _id: m._id } : {}) });
  }
  // blocks only this language has stay where they stood: after the block they followed
  const known = new Set(mineOf.values());
  mine.forEach((m, i) => {
    if (known.has(m)) return;
    const before = mine.slice(0, i).reverse().map((b) => out.findIndex((o) => o === b || (!!b._id && o._id === b._id))).find((at) => at >= 0);
    out.splice(before === undefined ? 0 : before + 1, 0, m);
  });
  return out;
}

/** Pictures, links, classifications: what left the source leaves, what joined joins, the rest is this version's */
function mergeList(was: unknown[], now: unknown[], mine: unknown[]): unknown[] {
  const key = (v: unknown) => (isObj(v) && typeof v.id === "string" ? v.id : JSON.stringify(v));
  const before = new Map(was.map((v) => [key(v), v])), after = new Set(now.map(key)), own = new Map(mine.map((v) => [key(v), v]));
  const kept = now.flatMap((v) => {
    const k = key(v);
    if (!before.has(k)) return [own.get(k) ?? v]; // joined
    if (!own.has(k)) return []; // this version had taken it out
    return [sameValue(before.get(k), v) ? own.get(k) : v];
  });
  return [...kept, ...mine.filter((v) => !after.has(key(v)) && !before.has(key(v)))];
}

/** What "Use … value" would put into the field; `whole` = it replaces everything, this language's own values included */
export function sourceValueFor(field: FieldDef, was: unknown, now: unknown, mine: unknown, components: ComponentDef[]): { value: unknown; whole: boolean } {
  const holdsMany = field.type === FieldType.Component || field.type === FieldType.DynamicZone;
  try {
    return { value: mergeSourceChange(field, was, now, mine, components), whole: false };
  } catch (e) {
    if (!(e instanceof CannotMerge)) throw e;
    return { value: now, whole: holdsMany };
  }
}
