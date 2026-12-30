/**
 * For widgets that keep their own copy of a value (the rich-text editor, the JSON area): tells a value that
 * came from outside — another language version, a moved section, a re-read after saving — from the widget's own
 * edit coming back. `epoch` goes up on an outside change; the widget starts over from `value` then.
 * Without it the widget went on showing the old text, and the next keystroke saved it over the new (88-IMPL).
 */
import { useRef } from "react";

/** Same content? Key order does not count (the database returns its own), nor does null against absent */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => sameValue(x[k], y[k]));
}

export function useOutsideChange(value: unknown): { epoch: number; own(next: unknown): void } {
  const held = useRef(value);
  const epoch = useRef(0);
  if (value !== held.current) {
    if (!sameValue(value, held.current)) epoch.current += 1;
    held.current = value;
  }
  return { epoch: epoch.current, own: (next) => { held.current = next; } };
}
