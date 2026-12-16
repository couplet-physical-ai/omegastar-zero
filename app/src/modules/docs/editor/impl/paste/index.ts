// The general paste pipeline (runs after feature paste handlers: tables, media, links have higher priority).
// Rich HTML is cleaned to the schema; markdown-looking text is parsed; other multi-line text keeps its lines;
// VS Code copies become a code block in that language; our own clipboard (PM slices) loses only non-text nodes.
// Everything goes in through insert.ts (sealed, cleaned values) or ProseMirror's parse after transformPastedHTML.
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { linkifySegments, SINGLE_URL } from "./linkify";
import { looksLikeMarkdown } from "./detect";
import { htmlAsText, kitReady, loadKit, ownHtml } from "./lazy";
import { cleanJson, insertClean, textOnly, type Json } from "./insert";
import { urlAllowed } from "../../../schema/url";

const PASTE = { ui: "paste" } as const;

const OURS = /data-pm-slice/;
const STRUCTURE = "p, li, h1, h2, h3, h4, h5, h6, strong, b, em, i, a, table, ul, ol, blockquote";

/** Code editors and terminals copy styled plain text: monospace/pre styling and no structural element. */
function isStyledPlainText(html: string): boolean {
  if (!/white-space\s*:\s*pre|font-family\s*:[^;"]*(mono|consolas|menlo|courier)/i.test(html)) return false;
  // DOMParser documents are inert (no scripts, no loads): only the element structure is read.
  return new DOMParser().parseFromString(html, "text/html").body.querySelector(STRUCTURE) === null;
}

function linkedLine(line: string): Json[] {
  return linkifySegments(line).map((s) =>
    s.kind === "url" && urlAllowed(s.href, ["http", "https"])
      ? { type: "text", text: s.text, marks: [{ type: "link", attrs: { href: s.href } }] }
      : { type: "text", text: s.text },
  );
}

/** Plain text → one paragraph per non-empty line (as Notion and Google Docs do); blank lines only separate. */
export function textToParagraphs(text: string): Json[] {
  return text
    .split(/\r\n?|\n/)
    .filter((line) => line.trim())
    .map((line) => ({ type: "paragraph", content: linkedLine(line) }));
}

function vscodeLanguage(data: DataTransfer): string | null {
  const raw = data.getData("vscode-editor-data");
  if (!raw) return null;
  try {
    const mode = (JSON.parse(raw) as { mode?: string }).mode ?? "";
    return mode && mode !== "plaintext" ? mode.toLowerCase() : "";
  } catch {
    return null;
  }
}

function insertCode(editor: Editor, text: string, language: string): boolean {
  const node = { type: "codeBlock", attrs: { language: language || null }, content: text ? [{ type: "text", text: text.replace(/\r\n?/g, "\n") }] : [] };
  return insertClean(editor, cleanJson(editor.schema, [node]), PASTE);
}

type Kit = NonNullable<ReturnType<typeof kitReady>>;

/** No content check (insert.ts), as in ProseMirror's own paste; if an insert still fails, the text goes in. */
function insertHtml(editor: Editor, kit: Kit, html: string, trim?: (s: string) => string): boolean {
  return insertClean(editor, kit.cleanForInsert(html, trim), PASTE) || insertClean(editor, textOnly(html), PASTE);
}

/** The kit loads on focus, so it is nearly always ready; otherwise insert where the caret is once it arrives. */
function withKit(editor: Editor, fn: (kit: Kit) => boolean): boolean {
  const kit = kitReady();
  if (kit) return fn(kit);
  void loadKit().then((k) => !editor.isDestroyed && fn(k));
  return true;
}

const insertMarkdown = (editor: Editor, text: string) => withKit(editor, (k) => insertHtml(editor, k, k.markdownToSafeHtml(text)));

/** Foreign HTML pasted before the kit arrived: take it over and clean it once the kit is here. */
function earlyHtml(editor: Editor, event: ClipboardEvent): boolean {
  const html = event.clipboardData?.getData("text/html") ?? "";
  if (kitReady() || !html || OURS.test(html)) return false;
  event.preventDefault();
  return withKit(editor, (k) => insertHtml(editor, k, html));
}

function insertJson(editor: Editor, content: Json[]): boolean {
  const inline = content.length === 1 && content[0]!.type === "paragraph";
  return insertClean(editor, cleanJson(editor.schema, inline ? (content[0]!.content ?? []) : content), PASTE);
}

type Clipboard = Pick<DataTransfer, "getData" | "types">;
type TextPlan = { kind: "markdown" | "lines"; text: string };

/** What to do with a clipboard; null = let ProseMirror (and transformPastedHTML) handle it. */
export function pastePlan(data: Clipboard): { kind: "code"; text: string; language: string } | TextPlan | null {
  const html = data.getData("text/html");
  const text = data.getData("text/plain");
  if (html && OURS.test(html)) return null;
  if (data.types.includes("Files") && !text) return null;
  const language = codeLanguage(data, text);
  if (language !== null) return { kind: "code", text, language };
  return textPlan(html, text);
}

/** The language of a multi-line VS Code copy ("" when plain text); null when it is not one. */
function codeLanguage(data: Clipboard, text: string): string | null {
  if (!text.includes("\n") || !data.types.includes("vscode-editor-data")) return null;
  return vscodeLanguage(data as DataTransfer);
}

/** Text that is not one URL: markdown, or lines to keep, unless rich HTML (not styled plain text) should win. */
function textPlan(html: string, text: string): TextPlan | null {
  if (!text || SINGLE_URL.test(text)) return null;
  if (html && !isStyledPlainText(html)) return null;
  if (looksLikeMarkdown(text)) return { kind: "markdown", text };
  return text.includes("\n") ? { kind: "lines", text } : null;
}

/** Foreign HTML dropped before the kit arrived: same as paste, it waits for the kit (no silent formatting loss). */
function earlyDrop(editor: Editor, view: EditorView, event: DragEvent, moved: boolean): boolean {
  const html = event.dataTransfer?.getData("text/html") ?? "";
  if (moved || kitReady() || !html || OURS.test(html) || !editor.isEditable) return false;
  const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!at) return false;
  event.preventDefault();
  void loadKit().then((k) => {
    if (editor.isDestroyed) return;
    const where = { at: Math.min(at.pos, editor.state.doc.content.size), ui: "drop" } as const;
    return insertClean(editor, k.cleanForInsert(html), where) || insertClean(editor, textOnly(html), where);
  });
  return true;
}

function handlePaste(editor: Editor, view: EditorView, event: ClipboardEvent): boolean {
  const data = event.clipboardData;
  if (!data || !editor.isEditable || view.state.selection.$from.parent.type.spec.code) return false;
  const plan = pastePlan(data);
  if (!plan) return earlyHtml(editor, event);
  event.preventDefault();
  if (plan.kind === "code") return insertCode(editor, plan.text, plan.language);
  if (plan.kind === "markdown") return insertMarkdown(editor, plan.text);
  return insertJson(editor, textToParagraphs(plan.text));
}

export const Paste = Extension.create({
  name: "osPaste",
  priority: 50,
  onFocus() {
    void loadKit();
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey("osPaste"),
        props: {
          transformPastedHTML: (html) => (OURS.test(html) ? ownHtml(html) : (kitReady()?.cleanPastedHtml(html) ?? htmlAsText(html))),
          handlePaste: (view, event) => handlePaste(editor, view, event),
          handleDrop: (view, event, _slice, moved) => earlyDrop(editor, view, event, moved),
        },
      }),
    ];
  },
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
