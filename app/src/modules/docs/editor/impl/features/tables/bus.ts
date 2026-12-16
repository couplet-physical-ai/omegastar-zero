// Per-editor signals from table commands to the table overlay (open the size picker, focus the table toolbar).
import type { Editor } from "@tiptap/core";
import type { Anchor } from "../../../ui/Popover";

export interface PickerRequest {
  /** Where the picker opens: the caller's button, or the caret when null. */
  anchor: Anchor | null;
  /** Insert with a header row by default (the picker's checkbox starts here). */
  header: boolean;
}

interface Bus {
  picker: PickerRequest | null;
  /** Bumped when the toolbar should take focus (Mod-Alt-T). */
  focusBar: number;
  /** The last refused table edit (limits.ts): its message, numbered so the same one twice still shows. */
  refused: { text: string; n: number } | null;
  /** Bumped on every change (the overlay's subscription key). */
  version: number;
  subs: Set<() => void>;
}

const buses = new WeakMap<Editor, Bus>();

export function busOf(editor: Editor): Bus {
  let b = buses.get(editor);
  if (!b) {
    b = { picker: null, focusBar: 0, refused: null, version: 0, subs: new Set() };
    buses.set(editor, b);
  }
  return b;
}

const emit = (b: Bus) => {
  b.version += 1;
  b.subs.forEach((fn) => fn());
};

export function openPicker(editor: Editor, req: PickerRequest): void {
  const b = busOf(editor);
  b.picker = req;
  emit(b);
}

export function closePicker(editor: Editor): void {
  const b = busOf(editor);
  if (!b.picker) return;
  b.picker = null;
  emit(b);
}

export function focusTableBar(editor: Editor): void {
  const b = busOf(editor);
  b.focusBar += 1;
  emit(b);
}

export function sayRefused(editor: Editor, text: string): void {
  const b = busOf(editor);
  b.refused = { text, n: (b.refused?.n ?? 0) + 1 };
  emit(b);
}

export function subscribeBus(editor: Editor, fn: () => void): () => void {
  const b = busOf(editor);
  b.subs.add(fn);
  return () => b.subs.delete(fn);
}
