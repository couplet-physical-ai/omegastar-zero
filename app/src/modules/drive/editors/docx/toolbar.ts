// The OMZ toolbar actions for a .docx, built from the selection Folio reports. Each action drives Folio's own
// commands on its editor view, so the document changes exactly as Folio's own toolbar would change it.
import type { DocxEditorRef } from "@stll/folio-react";
import { getCachedNumberingMap } from "@stll/folio-core/docx/numberingParser";
import {
  type SelectionState,
  applyStyle,
  createStyleResolver,
  insertTableInView,
  setAlignment,
  toggleBold,
  toggleBulletList,
  toggleItalic,
  toggleNumberedList,
  toggleUnderline,
} from "@stll/folio-core/prosemirror";
import { executeEditorCommand } from "@stll/folio-core/prosemirror/executeEditorCommand";
import type { Command } from "prosemirror-state";

import type { ToolbarAction } from "../shared/types";

export const STYLES = [
  { id: "Normal", label: "Normal text" },
  { id: "Title", label: "Title" },
  { id: "Heading1", label: "Heading 1" },
  { id: "Heading2", label: "Heading 2" },
  { id: "Heading3", label: "Heading 3" },
] as const;

export const ALIGNMENTS = [
  { id: "left", label: "Left" },
  { id: "center", label: "Center" },
  { id: "right", label: "Right" },
  { id: "both", label: "Justify" },
] as const;

export const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
/** A phone's zoom choices: the fitted page, or larger with the page scrolling inside its pane. */
export const PHONE_ZOOMS = [1, 1.5] as const;

export type Markup = "all-markup" | "final";

export interface ToolbarState {
  selection: SelectionState | null;
  canUndo: boolean;
  canRedo: boolean;
  zoom: number;
  markup: Markup;
  /** New edits are recorded as tracked changes (Folio's suggesting mode). */
  tracking: boolean;
  /** The comments are on screen; open threads in the document. */
  comments: { shown: boolean; openThreads: number };
  readOnly: boolean;
  compact: boolean;
}

export interface ToolbarHandlers {
  setZoom(zoom: number | "fit"): void;
  setMarkup(markup: Markup): void;
  setTracking(on: boolean): void;
  toggleComments(): void;
  pickImage(): void;
  changed(): void;
}

/** Runs one of Folio's commands on the body's editor view; false when there is no view or it refused. */
export function run(ref: DocxEditorRef | null, command: Command): boolean {
  const view = ref?.getEditor()?.getView();
  if (!view) return false;
  view.focus();
  return executeEditorCommand(view, command);
}

/** Applies a paragraph style with what the document's own style definitions say it looks like, as Folio's picker does. */
export function applyParagraphStyle(ref: DocxEditorRef | null, styleId: string): boolean {
  const document = ref?.getDocument();
  const styles = document?.package.styles;
  if (!styles) return run(ref, applyStyle(styleId));
  const resolver = createStyleResolver(styles);
  const resolved = resolver.resolveParagraphStyle(styleId);
  const name = resolver.getStyle(styleId)?.name;
  return run(
    ref,
    applyStyle(styleId, {
      ...(resolved.paragraphFormatting ? { paragraphFormatting: resolved.paragraphFormatting } : {}),
      ...(resolved.runFormatting ? { runFormatting: resolved.runFormatting } : {}),
      ...(name ? { styleName: name } : {}),
      numbering: document.package.numbering ? getCachedNumberingMap(document.package.numbering) : null,
    }),
  );
}

/** A style's name as the document defines it ("List Paragraph"), else its id. */
export function styleName(ref: DocxEditorRef | null, styleId: string): string {
  const styles = ref?.getDocument()?.package.styles;
  return (styles ? createStyleResolver(styles).getStyle(styleId)?.name : undefined) ?? styleId;
}

export function insertTable(ref: DocxEditorRef | null, rows: number, columns: number): boolean {
  const view = ref?.getEditor()?.getView();
  if (!view) return false;
  view.focus();
  return insertTableInView(view, rows, columns);
}

/** The actions for the OMZ toolbar. Viewers get the view actions only. */
export function toolbarActions(ref: DocxEditorRef | null, state: ToolbarState, on: ToolbarHandlers): ToolbarAction[] {
  const { selection, readOnly, compact } = state;
  const format = selection?.textFormatting;
  const list = selection?.listState.type ?? "none";
  const jc = selection?.paragraphFormatting.alignment ?? "left";
  const alignment = jc === "start" ? "left" : jc === "end" ? "right" : jc === "distribute" ? "both" : jc;
  const style = selection?.styleId ?? "Normal";
  const act = (command: Command) => () => {
    if (run(ref, command)) on.changed();
  };
  const actions: ToolbarAction[] = [];
  if (!readOnly) {
    actions.push(
      { id: "undo", label: "Undo", group: "history", disabled: !state.canUndo, run: () => ref?.undo() && on.changed() },
      { id: "redo", label: "Redo", group: "history", disabled: !state.canRedo, run: () => ref?.redo() && on.changed() },
      {
        id: "style",
        label: "Paragraph style",
        group: "paragraph",
        menu: [
          // The paragraph's own style when it is not one of the usual ones, so the menu always names it.
          ...(STYLES.some((entry) => entry.id === style)
            ? []
            : [{ id: `style-${style}`, label: styleName(ref, style), active: true, run: () => applyParagraphStyle(ref, style) && on.changed() }]),
          ...STYLES.map((entry) => ({
            id: `style-${entry.id}`,
            label: entry.label,
            active: entry.id === style,
            run: () => applyParagraphStyle(ref, entry.id) && on.changed(),
          })),
        ],
      },
      { id: "bold", label: "Bold", group: "text", active: Boolean(format?.bold), run: act(toggleBold) },
      { id: "italic", label: "Italic", group: "text", active: Boolean(format?.italic), run: act(toggleItalic) },
      {
        id: "underline",
        label: "Underline",
        group: "text",
        active: Boolean(format?.underline && format.underline.style !== "none"),
        run: act(toggleUnderline),
      },
      { id: "bullets", label: "Bulleted list", icon: "list", group: "list", active: list === "bullet", run: act(toggleBulletList) },
      { id: "numbers", label: "Numbered list", group: "list", active: list === "numbered", secondary: true, run: act(toggleNumberedList) },
      {
        id: "align",
        label: "Align",
        group: "list",
        secondary: true,
        menu: ALIGNMENTS.map((entry) => ({
          id: `align-${entry.id}`,
          label: entry.label,
          active: entry.id === alignment,
          run: act(setAlignment(entry.id)),
        })),
      },
      { id: "table", label: "Insert table", icon: "grid", group: "insert", secondary: true, run: () => insertTable(ref, 3, 3) && on.changed() },
      { id: "image", label: "Insert image", group: "insert", secondary: true, run: on.pickImage },
    );
  }
  actions.push(
    {
      id: "comments",
      label: state.comments.openThreads > 0 ? `Comments (${state.comments.openThreads})` : "Comments",
      icon: "chat",
      group: "review",
      secondary: true,
      // The frame's Comments button opens these: a .docx keeps its comments inside the file.
      role: "comments",
      active: state.comments.shown,
      disabled: state.comments.openThreads === 0 && !state.comments.shown,
      run: on.toggleComments,
    },
    {
      id: "markup",
      label: "Show changes",
      group: "review",
      secondary: true,
      active: state.markup === "all-markup",
      run: () => on.setMarkup(state.markup === "all-markup" ? "final" : "all-markup"),
    },
  );
  if (!readOnly) {
    actions.push({
      id: "track",
      label: "Track changes",
      group: "review",
      secondary: true,
      active: state.tracking,
      run: () => on.setTracking(!state.tracking),
    });
  }
  if (compact) {
    const fitted = !PHONE_ZOOMS.some((zoom) => Math.abs(state.zoom - zoom) < 0.005);
    actions.push({
      id: "zoom",
      label: "Zoom",
      group: "view",
      secondary: true,
      menu: [
        { id: "zoom-fit", label: "Fit width", active: fitted, run: () => on.setZoom("fit") },
        ...PHONE_ZOOMS.map((zoom) => ({
          id: `zoom-${zoom}`,
          label: `${zoom * 100}%`,
          active: Math.abs(state.zoom - zoom) < 0.005,
          run: () => on.setZoom(zoom),
        })),
      ],
    });
  } else {
    actions.push({
      id: "zoom",
      label: "Zoom",
      group: "view",
      secondary: true,
      menu: [
        { id: "zoom-fit", label: "Fit width", run: () => on.setZoom("fit") },
        // The zoom as it is when it is none of the steps (fitted, or pinched).
        ...(ZOOMS.some((zoom) => Math.abs(state.zoom - zoom) < 0.005)
          ? []
          : [{ id: "zoom-now", label: `${Math.round(state.zoom * 100)}%`, active: true, run: () => on.setZoom(state.zoom) }]),
        ...ZOOMS.map((zoom) => ({
          id: `zoom-${zoom}`,
          label: `${zoom * 100}%`,
          active: Math.abs(state.zoom - zoom) < 0.005,
          run: () => on.setZoom(zoom),
        })),
      ],
    });
  }
  return actions;
}
