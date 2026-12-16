// Formatting actions shared by the toolbar, the bubble and the keyboard: colours, alignment, indent, lists, links.
import { linkAllowed } from "../../../../schema/url";
import type { Editor } from "@tiptap/core";
import type { ColorToken, TextAlign } from "../../../../schema/types";
import type { DocServices } from "../../../types";
import { pageRefOf } from "./links/url";

export const COLORS: ColorToken[] = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

export const COLOR_NAMES: Record<ColorToken, string> = {
  gray: "Gray", red: "Red", orange: "Orange", yellow: "Yellow", green: "Green", teal: "Teal", blue: "Blue", purple: "Purple", pink: "Pink",
};

export function setTextColor(editor: Editor, color: ColorToken | null): boolean {
  const chain = editor.chain().focus();
  return color ? chain.setTextColor(color).run() : chain.unsetTextColor().run();
}

export function setHighlight(editor: Editor, color: ColorToken | null): boolean {
  const chain = editor.chain().focus();
  return color ? chain.setHighlight(color).run() : chain.unsetHighlight().run();
}

/** Mod-Shift-H: highlighted text loses its highlight; anything else takes the last colour used. */
export function toggleHighlight(editor: Editor, last: ColorToken): boolean {
  return setHighlight(editor, editor.isActive("highlight") ? null : last);
}

/** Left is the default (stored as null), so docs stay canonical. */
export function align(editor: Editor, value: TextAlign): boolean {
  if (!editor.isEditable) return false;
  editor.chain().focus().setTextAlign(value === "left" ? null : value).run();
  return true;
}

export function currentAlign(editor: Editor): TextAlign {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    const value = $from.node(d).attrs.textAlign as TextAlign | null | undefined;
    if (value !== undefined) return value ?? "left";
  }
  return "left";
}

const LIST_ITEMS = ["listItem", "taskItem"] as const;

/** In a list: sink/lift the item; elsewhere: the block's indent. */
export function indent(editor: Editor, dir: 1 | -1): boolean {
  for (const item of LIST_ITEMS) {
    if (!editor.isActive(item)) continue;
    const chain = editor.chain().focus();
    return dir > 0 ? chain.sinkListItem(item).run() : chain.liftListItem(item).run();
  }
  const chain = editor.chain().focus();
  return dir > 0 ? chain.indentBlock().run() : chain.outdentBlock().run();
}

export function canIndent(editor: Editor, dir: 1 | -1): boolean {
  const can = editor.can();
  for (const item of LIST_ITEMS) if (editor.isActive(item)) return dir > 0 ? can.sinkListItem(item) : can.liftListItem(item);
  return dir > 0 ? can.indentBlock() : can.outdentBlock();
}

/** Clear formatting: every text style in the selection goes; links stay (Confluence keeps them too). */
export function clearFormatting(editor: Editor): boolean {
  return editor
    .chain()
    .focus()
    .command(({ tr, state }) => {
      const { from, to, empty } = state.selection;
      const types = Object.values(state.schema.marks).filter((t) => t.name !== "link");
      if (empty) tr.setStoredMarks((state.storedMarks ?? state.selection.$from.marks()).filter((m) => m.type.name === "link"));
      else for (const t of types) tr.removeMark(from, to, t);
      return true;
    })
    .run();
}

/** Opens a link the app's way: Docs pages through `openPage`, everything else through `openLink`. */
export function openHref(services: DocServices, href: string, newTab = false): void {
  if (!linkAllowed(href)) return;
  const ref = pageRefOf(href);
  if (ref) services.openPage(ref.pageId, ref.anchor ?? undefined, newTab ? { newTab } : undefined);
  else services.openLink(href);
}
