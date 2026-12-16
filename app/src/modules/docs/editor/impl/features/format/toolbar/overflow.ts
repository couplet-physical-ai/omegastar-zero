// Toolbar overflow: groups are measured once, then whole groups move into the "More" menu (lowest priority first)
// whenever the slot is narrower than the row. Never a horizontal scrollbar.
import { useLayoutEffect, useMemo, useState, type RefObject } from "react";

export type GroupId = "history" | "block" | "marks" | "color" | "lists" | "align" | "link" | "insert";
export const GROUPS: GroupId[] = ["history", "block", "marks", "color", "lists", "align", "link", "insert"];
/** First to move into "More" when space runs out. */
export const DROP_ORDER: GroupId[] = ["align", "history", "color", "lists", "link", "marks", "block", "insert"];
const MORE_W = 40;

export function hiddenGroups(widths: Partial<Record<GroupId, number>> | null, avail: number): Set<GroupId> {
  const hidden = new Set<GroupId>();
  if (!widths) return hidden;
  let total = GROUPS.reduce((s, g) => s + (widths[g] ?? 0), 0);
  if (total <= avail) return hidden;
  for (const g of DROP_ORDER) {
    if (total + MORE_W <= avail) break;
    hidden.add(g);
    total -= widths[g] ?? 0;
  }
  return hidden;
}

function contentWidth(el: HTMLElement): number {
  const cs = getComputedStyle(el);
  return el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
}

/** The groups that do not fit in `row` (all of them are rendered once first, to measure). */
export function useOverflow(row: RefObject<HTMLElement | null>, reserveWidth = 0): { hidden: Set<GroupId>; measuring: boolean } {
  const [widths, setWidths] = useState<Partial<Record<GroupId, number>> | null>(null);
  const [avail, setAvail] = useState(Number.POSITIVE_INFINITY);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- measures after every render on purpose
  useLayoutEffect(() => {
    const el = row.current;
    if (widths || !el) return;
    const w: Partial<Record<GroupId, number>> = {};
    el.querySelectorAll<HTMLElement>("[data-group]").forEach((g) => (w[g.dataset.group as GroupId] = g.getBoundingClientRect().width));
    // oxlint-disable-next-line react/set-state-in-effect -- stores widths measured after layout
    setWidths(w);
  });
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const measure = () => setAvail(contentWidth(el) || Number.POSITIVE_INFINITY);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [row]);
  const hidden = useMemo(() => hiddenGroups(widths, avail - reserveWidth), [widths, avail, reserveWidth]);
  return { hidden, measuring: widths === null };
}
