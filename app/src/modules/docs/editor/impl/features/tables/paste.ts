// Table paste: spreadsheet HTML or TSV/CSV becomes a table, or fills (and grows) the table around the caret.
// Returns false for anything else, so the general paste pipeline and media paste handle it.
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { handlePaste as pasteIntoCells, isInTable } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";
import { caretInCell, insertBlock } from "./model";

type ClipboardModule = typeof import("./clipboard");

let parser: ClipboardModule | null = null;
let loading: Promise<ClipboardModule> | null = null;

/** Loads the clipboard parser (its own chunk; started on the editor's first focus). */
export function loadClipboard(): Promise<ClipboardModule> {
  loading ??= import("./clipboard").then((m) => (parser = m));
  return loading;
}

const inCode = (view: EditorView) => !!view.state.selection.$from.parent.type.spec.code;

/** Cheap pre-check so ordinary pastes never touch the parser. */
const maybeTable = (html: string, text: string) =>
  html ? (/<table[\s>]/i.test(html) && !/data-pm-slice/.test(html)) || text.includes("\t") : /[\t,]/.test(text);

function pasteInline(view: EditorView, cell: PMNode): boolean {
  view.dispatch(view.state.tr.replaceSelection(new Slice(cell.content, 1, 1)).setMeta("paste", true).setMeta("uiEvent", "paste").scrollIntoView());
  return true;
}

function pasteNewTable(view: EditorView, table: PMNode): boolean {
  const tr = view.state.tr;
  const pos = insertBlock(tr, table);
  if (pos >= 0) caretInCell(tr, pos, Infinity, Infinity, true);
  view.dispatch(tr.setMeta("paste", true).setMeta("uiEvent", "paste").scrollIntoView());
  return true;
}

/** The table a clipboard would paste as, or null (also null until the parser chunk has loaded). */
export function tableFromClipboard(view: EditorView, data: DataTransfer): PMNode | null {
  const html = data.getData("text/html");
  const text = data.getData("text/plain");
  if (!parser || !maybeTable(html, text)) return null;
  return parser.clipboardTable({ html, text, inTable: isInTable(view.state) }, view.state.schema);
}

export function handleTablePaste(view: EditorView, event: ClipboardEvent): boolean {
  if (!event.clipboardData || !view.editable || inCode(view)) return false;
  const table = tableFromClipboard(view, event.clipboardData);
  if (!table) return false;
  if (parser!.singleCell(table)) return pasteInline(view, table.firstChild!.firstChild!);
  if (isInTable(view.state)) return pasteIntoCells(view, event, new Slice(Fragment.from(table), 0, 0));
  return pasteNewTable(view, table);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
