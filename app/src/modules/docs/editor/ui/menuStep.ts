// Menu rows and keyboard stepping without the list component (the editor's key handlers need only these).
import type { ReactNode } from "react";

export interface MenuEntry {
  key: string;
  label: ReactNode;
  /** Plain text of the row (announcements, tests); the row's accessible name is its visible content. */
  text?: string;
  icon?: ReactNode;
  hint?: ReactNode;
  /** Second line under the label (a description, a page's space). */
  detail?: ReactNode;
  group?: string;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
}

/** Next enabled index in direction `dir` (wraps). */
export function step(items: MenuEntry[], from: number, dir: 1 | -1): number {
  if (!items.length) return 0;
  for (let k = 1; k <= items.length; k += 1) {
    const i = (from + dir * k + items.length * k) % items.length;
    if (!items[i]!.disabled) return i;
  }
  return from;
}
