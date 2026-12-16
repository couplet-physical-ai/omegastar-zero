// What the selection looks like, for aria-pressed states: one cheap selector, re-rendering only on a change.
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import type { ColorToken, TextAlign } from "../../../../schema/types";
import { canIndent, currentAlign } from "./actions";

export type BlockKind = "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "quote" | "codeBlock" | "other";
export const MARKS = ["bold", "italic", "underline", "strike", "code", "subscript", "superscript", "link"] as const;
export type MarkName = (typeof MARKS)[number];

export interface FormatState {
  marks: Record<MarkName, boolean>;
  bullets: boolean;
  numbers: boolean;
  tasks: boolean;
  block: BlockKind;
  align: TextAlign;
  color: ColorToken | null;
  highlight: ColorToken | null;
  canUndo: boolean;
  canRedo: boolean;
  canIndent: boolean;
  canOutdent: boolean;
  /** Inside code (code block, math, diagram source): text styles do not apply. */
  inCode: boolean;
}

const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);

/** The innermost list around the selection (a numbered list inside bullets is "numbered"). */
export function innerList(editor: Editor): string | null {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d -= 1) if (LIST_TYPES.has($from.node(d).type.name)) return $from.node(d).type.name;
  return null;
}

export function blockKind(editor: Editor): BlockKind {
  const { $from } = editor.state.selection;
  const parent = $from.parent;
  if (parent.type.name === "heading") return `h${parent.attrs.level as number}` as BlockKind;
  if (parent.type.name === "codeBlock") return "codeBlock";
  if (parent.type.name !== "paragraph") return "other";
  for (let d = $from.depth - 1; d > 0; d -= 1) {
    const name = $from.node(d).type.name;
    if (name === "blockquote") return "quote";
    if (name !== "listItem" && name !== "taskItem") break;
  }
  return "p";
}

function stacks(editor: Editor): { undo: boolean; redo: boolean } {
  const um = (yUndoPluginKey.getState(editor.state) as { undoManager?: { undoStack: unknown[]; redoStack: unknown[] } } | undefined)?.undoManager;
  return { undo: !!um && um.undoStack.length > 0, redo: !!um && um.redoStack.length > 0 };
}

const markColor = (editor: Editor, name: string) => (editor.getAttributes(name).color as ColorToken | undefined) ?? null;

export function readFormat(editor: Editor): FormatState {
  const marks = Object.fromEntries(MARKS.map((m) => [m, editor.isActive(m)])) as Record<MarkName, boolean>;
  const h = stacks(editor);
  const list = innerList(editor);
  return {
    marks,
    bullets: list === "bulletList",
    numbers: list === "orderedList",
    tasks: list === "taskList",
    block: blockKind(editor),
    align: currentAlign(editor),
    color: markColor(editor, "textColor"),
    highlight: markColor(editor, "highlight"),
    canUndo: h.undo,
    canRedo: h.redo,
    canIndent: canIndent(editor, 1),
    canOutdent: canIndent(editor, -1),
    inCode: !!editor.state.selection.$from.parent.type.spec.code,
  };
}

function sameFormat(a: FormatState | null, b: FormatState | null): boolean {
  if (!a || !b) return a === b;
  for (const k of Object.keys(a) as (keyof FormatState)[]) if (k !== "marks" && a[k] !== b[k]) return false;
  return MARKS.every((m) => a.marks[m] === b.marks[m]);
}

export function useFormat(editor: Editor): FormatState {
  return useEditorState({ editor, selector: ({ editor: e }) => readFormat(e), equalityFn: sameFormat });
}
