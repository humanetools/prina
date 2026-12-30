/**
 * A list that opens under a field, drawn above the page instead of inside the card the field sits in — a card
 * that clips its corners would clip the list too. It takes the width of its anchor, opens upwards when there is
 * more room there, and follows the anchor while anything scrolls. Events still bubble to the React parent.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type RefObject } from "react";
import { createPortal } from "react-dom";

const GAP = 4, EDGE = 8;
/** enough for a few rows — below that the other side is worth it */
const ENOUGH = 200;

/** Where the panel goes, from the anchor's place in a window `height` tall; `wanted` = the panel's own full height */
export function placeUnder(anchor: { top: number; bottom: number }, height: number, wanted: number): { up: boolean; maxHeight: number } {
  const below = height - anchor.bottom - GAP - EDGE, above = anchor.top - GAP - EDGE;
  const up = below < Math.min(wanted, ENOUGH) && above > below;
  return { up, maxHeight: Math.max(0, up ? above : below) };
}

/** The part of the window an element can show in, given the boxes around it that scroll */
function shownWithin(el: HTMLElement): { top: number; bottom: number } {
  let top = 0, bottom = window.innerHeight;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(p).overflowY)) continue;
    const r = p.getBoundingClientRect();
    top = Math.max(top, r.top);
    bottom = Math.min(bottom, r.bottom);
  }
  return { top, bottom };
}

type Props = HTMLAttributes<HTMLDivElement> & {
  anchor: RefObject<HTMLElement>;
  panel?: RefObject<HTMLDivElement>;
  /** px; the panel scrolls inside past it */
  maxHeight: number;
};

export function Floating({ anchor, panel, maxHeight, style, children, ...rest }: Props) {
  const own = useRef<HTMLDivElement>(null);
  const ref = panel ?? own;
  const [at, setAt] = useState<CSSProperties>({ visibility: "hidden", top: 0, left: 0 });

  useLayoutEffect(() => {
    const el = anchor.current;
    if (!el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      const seen = shownWithin(el);
      const { up, maxHeight: room } = placeUnder(r, window.innerHeight, Math.min(maxHeight, ref.current?.scrollHeight ?? maxHeight));
      setAt({
        left: r.left, width: r.width, maxHeight: Math.min(maxHeight, room),
        ...(up ? { bottom: window.innerHeight - r.top + GAP } : { top: r.bottom + GAP }),
        // scrolled out of its box, the field takes its list along
        ...(r.bottom < seen.top || r.top > seen.bottom ? { visibility: "hidden" } : {}),
      });
    };
    place();
    const onScroll = (e: Event) => { if (e.target !== ref.current) place(); };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    // the field moves when something above it grows, and the list grows when its rows arrive
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    watch?.observe(el);
    if (ref.current) watch?.observe(ref.current);
    watch?.observe(document.body);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
      watch?.disconnect();
    };
  }, [anchor, ref, maxHeight]);

  return createPortal(<div {...rest} ref={ref} style={{ ...style, position: "fixed", ...at }}>{children}</div>, document.body);
}
