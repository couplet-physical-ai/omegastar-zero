// The tree's keyboard (WAI-ARIA tree pattern): arrows walk and open, Home/End, Enter opens, F2 renames, Shift+F10 or
// the ContextMenu key opens the row menu, Alt+Shift+↑/↓ moves the page, and typing jumps to a title.

import type { KeyboardEvent } from "react";
import type { Row } from "../../../data/tree";

export interface KeyTarget {
  rows: readonly Row[];
  /** The focused row's index. */
  at: number;
  canEdit: boolean;
  go(i: number): void;
  expand(id: string): void;
  collapse(id: string): void;
  parent(id: string): number;
  open(id: string): void;
  rename(id: string): void;
  menu(id: string): void;
  shift(id: string, dir: -1 | 1): void;
  find(ch: string): void;
}

type Act = (k: KeyTarget, r: Row) => void;

const right: Act = (k, r) => (!r.hasChildren ? undefined : r.expanded ? k.go(k.at + 1) : k.expand(r.node.id));
const left: Act = (k, r) => (r.expanded ? k.collapse(r.node.id) : k.go(k.parent(r.node.id)));
const edit = (fn: Act): Act => (k, r) => k.canEdit && fn(k, r);

const ACTS: Record<string, Act> = {
  ArrowDown: (k) => k.go(k.at + 1),
  ArrowUp: (k) => k.go(k.at - 1),
  Home: (k) => k.go(0),
  End: (k) => k.go(k.rows.length - 1),
  ArrowRight: right,
  ArrowLeft: left,
  Enter: (k, r) => k.open(r.node.id),
  F2: edit((k, r) => k.rename(r.node.id)),
  ContextMenu: (k, r) => k.menu(r.node.id),
  MoveUp: edit((k, r) => k.shift(r.node.id, -1)),
  MoveDown: edit((k, r) => k.shift(r.node.id, 1)),
};

/** The key as the tree names it (Shift+F10 is the menu key; Alt+Shift+arrows move). */
function nameOf(e: KeyboardEvent): string | null {
  const mods = e.metaKey || e.ctrlKey;
  if (e.key === "F10" && e.shiftKey && !mods) return "ContextMenu";
  if (e.altKey && e.shiftKey && !mods && (e.key === "ArrowUp" || e.key === "ArrowDown")) return e.key === "ArrowUp" ? "MoveUp" : "MoveDown";
  if (mods || e.altKey || (e.shiftKey && e.key !== "ContextMenu")) return null;
  return e.key;
}

const isTyping = (e: KeyboardEvent) => e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey;

/** Handle a key on the focused row; true when the tree used it. */
export function treeKey(e: KeyboardEvent, k: KeyTarget): boolean {
  const row = k.rows[k.at];
  if (!row || e.nativeEvent.isComposing) return false;
  const name = nameOf(e);
  const act = name ? ACTS[name] : undefined;
  if (act) act(k, row);
  else if (isTyping(e)) k.find(e.key);
  else return false;
  return true;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
