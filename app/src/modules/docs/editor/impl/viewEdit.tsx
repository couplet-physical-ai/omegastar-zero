// The live kit's `edit` (views/kit.tsx `ViewEdit`): editing behaviour the shared views take from the live editor,
// so static paint ships none of it. Views ask for editing UI through `richAsk`; the rich overlay answers.
import type { KeyboardEvent, MouseEvent } from "react";
import type { RichAskKind, ViewEdit } from "../views/kit";
import { rememberHeight } from "../views/reserve";
import { EmbedHandle, Image, viewer } from "./features/media/edit";

export type { RichAskKind };
export interface RichAsk {
  kind: RichAskKind;
  el: HTMLElement;
  getPos?: () => number | undefined;
}

const askers = new Set<(a: RichAsk) => boolean>();
/** Views ask for editing UI; the editor that owns the element answers (true = handled). */
export const richAsk = {
  listen(fn: (a: RichAsk) => boolean): () => void {
    askers.add(fn);
    return () => void askers.delete(fn);
  },
  emit(a: RichAsk): boolean {
    for (const fn of askers) if (fn(a)) return true;
    return false;
  },
};

const keepSelection = (e: MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};
const press = (onClick: (e: MouseEvent<HTMLElement>) => void) => ({ onMouseDownCapture: keepSelection, onClick });

/** Enter opens the expand and goes into its body; ArrowDown goes into an open one, past a closed one. */
function expandKey(e: KeyboardEvent<HTMLInputElement>, open: boolean, setOpen: (open: boolean) => void, getPos: (() => number | undefined) | undefined) {
  if (e.key !== "Enter" && e.key !== "ArrowDown") return;
  e.preventDefault();
  const into = e.key === "Enter" || open;
  if (into) setOpen(true);
  if (getPos) richAsk.emit({ kind: into ? "expandBody" : "expandAfter", el: e.currentTarget, getPos });
}

export const liveEdit: ViewEdit = {
  ask: (kind, getPos, editable) => (editable && getPos ? press((e) => void richAsk.emit({ kind, el: e.currentTarget, getPos })) : undefined),
  press: (fn) => press(() => fn()),
  expandKey,
  expandTitle: (update) => ({ placeholder: "Click to add a title", onChange: (e) => update({ title: e.target.value }) }),
  remember: (key, on) => (el) => {
    if (on && el) rememberHeight(key, el.offsetHeight);
  },
  viewer,
  Image,
  EmbedHandle,
};
