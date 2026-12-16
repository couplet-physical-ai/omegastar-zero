// What the toolbar offers, as data: block types, lists, alignment, more text styles and inserts. Menus, the
// overflow menu and the buttons all read these, so labels, icons and shortcuts stay in one place.
import type { Editor } from "@tiptap/core";
import {
  AlignCenter, AlignJustify, AlignLeft, AlignRight, AppWindow, AtSign, Box, CalendarDays, Columns2, FileInput, Files, FileText,
  GitFork, Image, Info, Link, List, ListCollapse, ListOrdered, ListTodo, ListTree, Minus, Paperclip, PanelTop, Radical,
  RemoveFormatting, Sigma, Smile, SquareCode, Subscript, Superscript, Table, Tag, Workflow, type LucideIcon,
} from "lucide-react";
import type { TextAlign } from "../../../../../schema/types";
import { keyLabel } from "../../../../ui/keys";
import { shortcut } from "../../../../ui/shortcuts";
import { hasCommand, runCommand, type OsCommand } from "../../commands";
import { align, clearFormatting } from "../actions";
import type { FormatStorage } from "../extension";
import type { BlockKind, FormatState } from "../state";

export const hintOf = (shortcutId?: string): string | undefined => {
  const keys = shortcutId ? shortcut(shortcutId)?.keys[0] : undefined;
  return keys ? keyLabel(keys) : undefined;
};

export interface BlockSpec {
  id: Exclude<BlockKind, "other">;
  label: string;
  shortcut: string;
  run(editor: Editor): boolean;
}

/** Leave a quote first when turning its text into something else (Confluence does the same). */
function unquoted(editor: Editor) {
  const chain = editor.chain().focus();
  return editor.isActive("blockquote") ? chain.lift("blockquote") : chain;
}

const heading = (level: 1 | 2 | 3 | 4 | 5 | 6): BlockSpec => ({
  id: `h${level}`,
  label: `Heading ${level}`,
  shortcut: `h${level}`,
  run: (e) => unquoted(e).setHeading({ level }).run(),
});

export const BLOCKS: BlockSpec[] = [
  { id: "p", label: "Normal text", shortcut: "p", run: (e) => unquoted(e).setParagraph().run() },
  heading(1), heading(2), heading(3), heading(4), heading(5), heading(6),
  { id: "quote", label: "Quote", shortcut: "quote", run: (e) => e.chain().focus().setParagraph().toggleBlockquote().run() },
  { id: "codeBlock", label: "Code block", shortcut: "codeBlock", run: (e) => unquoted(e).toggleCodeBlock().run() },
];

export const blockLabel = (kind: BlockKind): string => BLOCKS.find((b) => b.id === kind)?.label ?? "Text style";

export interface ToggleSpec {
  id: string;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  active(f: FormatState): boolean;
  run(editor: Editor): boolean;
}

export const LISTS: ToggleSpec[] = [
  { id: "bullets", label: "Bulleted list", icon: List, shortcut: "bullets", active: (f) => f.bullets, run: (e) => e.chain().focus().toggleBulletList().run() },
  { id: "numbers", label: "Numbered list", icon: ListOrdered, shortcut: "numbers", active: (f) => f.numbers, run: (e) => e.chain().focus().toggleOrderedList().run() },
  { id: "tasks", label: "Task list", icon: ListTodo, shortcut: "tasks", active: (f) => f.tasks, run: (e) => e.chain().focus().toggleTaskList().run() },
];

export const MORE_MARKS: ToggleSpec[] = [
  { id: "subscript", label: "Subscript", icon: Subscript, active: (f) => f.marks.subscript, run: (e) => e.chain().focus().toggleSubscript().run() },
  { id: "superscript", label: "Superscript", icon: Superscript, active: (f) => f.marks.superscript, run: (e) => e.chain().focus().toggleSuperscript().run() },
  { id: "clear", label: "Clear formatting", icon: RemoveFormatting, shortcut: "clearFormat", active: () => false, run: clearFormatting },
];

const alignSpec = (value: TextAlign, label: string, icon: LucideIcon, id?: string): ToggleSpec => ({
  id: `align-${value}`,
  label,
  icon,
  shortcut: id,
  active: (f) => f.align === value,
  run: (e) => align(e, value),
});

export const ALIGNS: ToggleSpec[] = [
  alignSpec("left", "Align left", AlignLeft, "alignLeft"),
  alignSpec("center", "Align center", AlignCenter, "alignCenter"),
  alignSpec("right", "Align right", AlignRight, "alignRight"),
  alignSpec("justify", "Justify", AlignJustify, "alignJustify"),
];

export const alignIcon = (value: TextAlign): LucideIcon => ALIGNS.find((a) => a.id === `align-${value}`)?.icon ?? AlignLeft;

export interface InsertSpec {
  id: string;
  label: string;
  icon: LucideIcon;
  group: "Blocks" | "Inline" | "Media";
  command?: OsCommand;
  shortcut?: string;
  /** Built in (or the fallback when `command` is not registered). */
  run?(editor: Editor, storage: FormatStorage): boolean;
}

export const INSERTS: InsertSpec[] = [
  { id: "table", label: "Table", icon: Table, group: "Blocks", command: "osInsertTable" },
  { id: "panel", label: "Panel", icon: Info, group: "Blocks", command: "osInsertPanel" },
  { id: "expand", label: "Expand", icon: ListCollapse, group: "Blocks", command: "osInsertExpand" },
  { id: "columns", label: "Columns", icon: Columns2, group: "Blocks", command: "osInsertColumns" },
  { id: "codeBlock", label: "Code block", icon: SquareCode, group: "Blocks", command: "osInsertCodeBlock", shortcut: "codeBlock", run: (e) => e.chain().focus().toggleCodeBlock().run() },
  { id: "decision", label: "Decision", icon: GitFork, group: "Blocks", command: "osInsertDecision" },
  { id: "divider", label: "Divider", icon: Minus, group: "Blocks", run: (e) => e.chain().focus().setHorizontalRule().run() },
  { id: "toc", label: "Table of contents", icon: ListTree, group: "Blocks", command: "osInsertToc" },
  { id: "childPages", label: "Child pages", icon: Files, group: "Blocks", command: "osInsertChildPages" },
  { id: "include", label: "Include a page", icon: FileInput, group: "Blocks", command: "osInsertInclude" },
  { id: "mathBlock", label: "Math block", icon: Sigma, group: "Blocks", command: "osInsertMathBlock" },
  { id: "diagram", label: "Diagram", icon: Workflow, group: "Blocks", command: "osInsertDiagram" },
  { id: "mention", label: "Mention", icon: AtSign, group: "Inline", command: "osInsertMention", shortcut: "mention" },
  { id: "pageLink", label: "Page link", icon: FileText, group: "Inline", command: "osInsertPageLink", shortcut: "pageLink" },
  { id: "link", label: "Link", icon: Link, group: "Inline", shortcut: "link", run: (_e, s) => s.openLink?.() ?? false },
  { id: "entityLink", label: "Record", icon: Box, group: "Inline", command: "osInsertEntityLink" },
  { id: "date", label: "Date", icon: CalendarDays, group: "Inline", command: "osInsertDate", shortcut: "date" },
  { id: "status", label: "Status", icon: Tag, group: "Inline", command: "osInsertStatus" },
  { id: "emoji", label: "Emoji", icon: Smile, group: "Inline", command: "osInsertEmoji", shortcut: "emoji" },
  { id: "inlineMath", label: "Inline math", icon: Radical, group: "Inline", command: "osInsertInlineMath" },
  { id: "image", label: "Image", icon: Image, group: "Media", command: "osInsertImage" },
  { id: "file", label: "File", icon: Paperclip, group: "Media", command: "osInsertFile" },
  { id: "embed", label: "Embed", icon: AppWindow, group: "Media", command: "osInsertEmbed" },
  { id: "linkCard", label: "Link card", icon: PanelTop, group: "Media", command: "osInsertLinkCard" },
];

/** Inserts available in this editor (a command another feature has not registered yet is hidden). */
export function availableInserts(editor: Editor): InsertSpec[] {
  return INSERTS.filter((i) => (i.command && hasCommand(editor, i.command)) || i.run);
}

export function runInsert(editor: Editor, storage: FormatStorage, spec: InsertSpec): boolean {
  if (spec.command && hasCommand(editor, spec.command)) {
    editor.commands.focus();
    return runCommand(editor, spec.command);
  }
  return spec.run?.(editor, storage) ?? false;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
