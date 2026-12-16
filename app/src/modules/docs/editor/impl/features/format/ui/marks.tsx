// The text-style buttons shared by the toolbar and the bubble (label, icon, shortcut id, toggle).
import type { Editor } from "@tiptap/core";
import { Bold, Code, Italic, Strikethrough, Underline, type LucideIcon } from "lucide-react";
import type { MarkName } from "../state";
import { tipProps } from "./tips";

export interface MarkSpec {
  id: MarkName;
  label: string;
  icon: LucideIcon;
  shortcut: string;
  run(editor: Editor): boolean;
}

export const MARK_BUTTONS: MarkSpec[] = [
  { id: "bold", label: "Bold", icon: Bold, shortcut: "bold", run: (e) => e.chain().focus().toggleBold().run() },
  { id: "italic", label: "Italic", icon: Italic, shortcut: "italic", run: (e) => e.chain().focus().toggleItalic().run() },
  { id: "underline", label: "Underline", icon: Underline, shortcut: "underline", run: (e) => e.chain().focus().toggleUnderline().run() },
  { id: "strike", label: "Strikethrough", icon: Strikethrough, shortcut: "strike", run: (e) => e.chain().focus().toggleStrike().run() },
  { id: "code", label: "Inline code", icon: Code, shortcut: "code", run: (e) => e.chain().focus().toggleCode().run() },
];

export interface MarkButtonProps {
  editor: Editor;
  spec: MarkSpec;
  pressed: boolean;
  disabled?: boolean;
  tabIndex?: number;
}

export function MarkButton({ editor, spec, pressed, disabled, tabIndex }: MarkButtonProps) {
  const Icon = spec.icon;
  return (
    <button
      type="button"
      className="os-ib"
      data-tb-item=""
      aria-pressed={pressed}
      disabled={disabled}
      tabIndex={tabIndex}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => spec.run(editor)}
      {...tipProps(spec.label, spec.shortcut)}
    >
      <Icon size={16} strokeWidth={2} aria-hidden="true" />
    </button>
  );
}
