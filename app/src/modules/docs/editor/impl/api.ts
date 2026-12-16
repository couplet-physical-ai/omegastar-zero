// DocEditorApi over a Tiptap editor: outline, block lookup, selection, comment anchors, insert.
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { commentSelection } from "./comments";
import { kitReady, loadKit } from "./paste/lazy";
import { cleanJson, insertClean, textOnly, type Cleaned } from "./paste/insert";
import { pendingUploads } from "./features/media/state";
import type { DocEditorApi, InsertOptions, OutlineItem, SelectionInfo } from "../types";

export function outlineOf(doc: PMNode): OutlineItem[] {
  const out: OutlineItem[] = [];
  doc.descendants((node) => {
    if (node.type.name === "heading") {
      if (node.attrs.blockId) out.push({ id: node.attrs.blockId as string, level: node.attrs.level as number, text: node.textContent });
      return false;
    }
    return !node.isTextblock && !node.isAtom;
  });
  return out;
}

export function findBlock(doc: PMNode, id: string): { pos: number; node: PMNode } | null {
  let hit: { pos: number; node: PMNode } | null = null;
  doc.descendants((node, pos) => {
    if (hit) return false;
    if (node.attrs.blockId === id) {
      hit = { pos, node };
      return false;
    }
    return !node.isTextblock;
  });
  return hit;
}

export function blockIdAt(doc: PMNode, pos: number): string | null {
  const $p = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  const after = $p.nodeAfter;
  if (after?.attrs.blockId && $p.depth === 0) return after.attrs.blockId as string;
  for (let d = $p.depth; d > 0; d -= 1) {
    const id = $p.node(d).attrs.blockId;
    if (typeof id === "string") return id;
  }
  return null;
}

export function selectionInfo(editor: Editor): SelectionInfo {
  const { state } = editor;
  const { from, to, empty } = state.selection;
  const ids = new Set<string>();
  state.doc.nodesBetween(from, Math.max(to, from + 1), (node, pos) => {
    if (typeof node.attrs.blockId === "string" && pos + node.nodeSize > from) ids.add(node.attrs.blockId);
    return !node.isTextblock;
  });
  return { text: state.doc.textBetween(from, to, "\n", " "), empty, blockIds: [...ids], from, to };
}

const FLASH_MS = 1200;

function scrollToBlock(editor: Editor, id: string, opts: { flash?: boolean } = {}): boolean {
  const hit = findBlock(editor.state.doc, id);
  if (!hit) return false;
  const el = editor.view.nodeDOM(hit.pos);
  const target = el instanceof HTMLElement ? el : null;
  target?.scrollIntoView({ block: "start", behavior: "auto" });
  if (target && opts.flash) {
    target.classList.add("os-flash");
    setTimeout(() => target.classList.remove("os-flash"), FLASH_MS);
  }
  const inside = Math.min(hit.pos + 1, editor.state.doc.content.size);
  if (editor.isEditable && hit.node.isTextblock) editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, inside)));
  return true;
}

/** start/end positions, the quote clipped to the server's caps, and the start's blockId + offset (types.ts). */
function commentAnchor(editor: Editor): NonNullable<ReturnType<typeof commentSelection>>["anchor"] | null {
  return commentSelection(editor.view)?.anchor ?? null;
}

/** The host's JSON or text, cleaned like a paste (insert.ts); unparsable JSON is refused. */
function parsed(editor: Editor, content: string | object, format: InsertOptions["format"]): Cleaned {
  const value: unknown = typeof content !== "string" ? content : format === "json" ? JSON.parse(content) : { type: "text", text: content };
  return cleanJson(editor.schema, Array.isArray(value) ? value : [value]);
}

const insertValue = (editor: Editor, c: Cleaned, at: InsertOptions["at"]) => insertClean(editor, c, { at: at === "end" ? "end" : undefined, ui: "api" });

type Kit = NonNullable<ReturnType<typeof kitReady>>;

/** Markdown takes the paste path: parsed, cleaned to the schema, and if an insert still fails its text goes in. */
function insertMarkdown(editor: Editor, kit: Kit, md: string, at: InsertOptions["at"]): boolean {
  const html = kit.markdownToSafeHtml(md);
  return insertValue(editor, kit.cleanForInsert(html), at) || insertValue(editor, textOnly(html), at);
}

function insertContent(editor: Editor, content: string | object, opts: InsertOptions = {}): boolean {
  const format = opts.format ?? "markdown";
  if (typeof content === "string" && format === "markdown") {
    const kit = kitReady();
    if (kit) return insertMarkdown(editor, kit, content, opts.at);
    void loadKit().then((k) => !editor.isDestroyed && insertMarkdown(editor, k, content, opts.at));
    return true;
  }
  try {
    return insertValue(editor, parsed(editor, content, format), opts.at);
  } catch {
    return false;
  }
}

/** The room's parts come from the live editor (multiplayer.ts); without a room they do nothing. */
type Hooks = Pick<DocEditorApi, "openFind" | "openShortcuts"> & Partial<Pick<DocEditorApi, "jumpTo" | "follow" | "setCommenting">>;

export function makeApi(editor: Editor, hooks: Hooks): DocEditorApi {
  return {
    getOutline: () => outlineOf(editor.state.doc),
    scrollToBlock: (id, opts) => scrollToBlock(editor, id, opts),
    addInlineCommentAnchor: () => commentAnchor(editor),
    insertContent: (c, o) => insertContent(editor, c, o),
    getSelection: () => selectionInfo(editor),
    focus: () => void editor.commands.focus(),
    blockIdAt: (pos) => blockIdAt(editor.state.doc, pos ?? editor.state.selection.from),
    openFind: hooks.openFind,
    openShortcuts: hooks.openShortcuts,
    jumpTo: hooks.jumpTo ?? (() => false),
    follow: hooks.follow ?? (() => {}),
    setCommenting: hooks.setCommenting ?? (() => {}),
    pendingUploads: () => pendingUploads(editor.state),
    wordCount: () => ({ words: editor.storage.characterCount?.words?.() ?? 0, characters: editor.storage.characterCount?.characters?.() ?? 0 }),
  };
}
