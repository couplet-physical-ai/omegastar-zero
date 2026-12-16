// The one door for outside content (paste, drop, the host's insertContent): only a sealed value from a cleaner
// goes in. Cleaners: clean.ts (foreign HTML, via kit.cleanForInsert), cleanJson and textOnly here. chokepoint.test.
import type { Editor } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { linkAllowed } from "../../../schema/url";
import { htmlAsText } from "./lazy";

export type Json = { type: string; text?: string; attrs?: Record<string, unknown>; marks?: Json[]; content?: Json[] };
declare const sealed: unique symbol;
export type Cleaned = { readonly html?: string; readonly json?: Json[]; readonly [sealed]: true };

const minted = new WeakSet<object>();

/** Only cleaners call this (chokepoint.test.ts lists the callers). */
export function seal(value: { html: string } | { json: Json[] }): Cleaned {
  const c = Object.freeze({ ...value }) as unknown as Cleaned;
  minted.add(c);
  return c;
}

/** Text only: the reader text of HTML, never a tag (the last resort that never loses the paste). */
export const textOnly = (html: string): Cleaned => seal({ html: htmlAsText(html) });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const textOf = (v: unknown): string => (isObj(v) ? (typeof v.text === "string" ? v.text : Array.isArray(v.content) ? v.content.map(textOf).join(" ") : "") : "");

function cleanMarks(schema: Schema, marks: unknown): Json[] | undefined {
  if (!Array.isArray(marks)) return undefined;
  const ok = marks.filter((m): m is Json => isObj(m) && typeof m.type === "string" && Object.hasOwn(schema.marks, m.type));
  return ok.filter((m) => m.type !== "link" || linkAllowed(m.attrs?.href)).map((m) => (isObj(m.attrs) ? { type: m.type, attrs: m.attrs } : { type: m.type }));
}

/** Attrs pass the schema guard when the node is made (attrGuard.ts); a blockId from outside never comes in. */
function cleanAttrs(attrs: unknown): Record<string, unknown> | undefined {
  if (!isObj(attrs)) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(attrs)) if (k !== "blockId") out[k] = attrs[k];
  return out;
}

function cleanNode(schema: Schema, n: unknown): Json | null {
  if (!isObj(n) || typeof n.type !== "string") return null;
  if (!Object.hasOwn(schema.nodes, n.type)) return textOf(n) ? { type: "text", text: textOf(n) } : null;
  if (n.type === "text") return typeof n.text === "string" && n.text ? { type: "text", text: n.text, marks: cleanMarks(schema, n.marks) } : null;
  const content = Array.isArray(n.content) ? n.content.map((c) => cleanNode(schema, c)).filter((c): c is Json => c !== null) : undefined;
  return { type: n.type, attrs: cleanAttrs(n.attrs), marks: cleanMarks(schema, n.marks), content };
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Outside JSON: known types and marks only, allowed links only, no blockIds; anything the schema still refuses
 * goes in as its text. */
export function cleanJson(schema: Schema, nodes: unknown[]): Cleaned {
  const json = nodes.map((n) => cleanNode(schema, n)).filter((n): n is Json => n !== null);
  try {
    json.forEach((j) => schema.nodeFromJSON(j).check());
    return seal({ json });
  } catch {
    return seal({ html: nodes.map(textOf).filter(Boolean).map((t) => `<p>${escape(t)}</p>`).join("") });
  }
}

export interface Where {
  at?: number | "end";
  ui: "paste" | "drop" | "api";
}

/** A host insert at the cursor never takes focus (the person may be typing elsewhere); "end" moves there. */
function chainFor(editor: Editor, where: Where) {
  if (where.at === "end") return editor.chain().focus("end");
  return where.ui === "paste" ? editor.chain().focus() : editor.chain();
}

/** Inserts a sealed value once; anything else is refused (false, nothing written). */
export function insertClean(editor: Editor, c: Cleaned, where: Where): boolean {
  if (!minted.delete(c)) return false;
  const value = c.json ?? c.html ?? "";
  const opts = { parseOptions: { preserveWhitespace: false }, errorOnInvalidContent: false } as const;
  const chain = chainFor(editor, where);
  const run = typeof where.at === "number" ? chain.insertContentAt(where.at, value as never, opts) : chain.insertContent(value as never, opts);
  return run.setMeta("paste", where.ui !== "drop").setMeta("uiEvent", where.ui === "api" ? "paste" : where.ui).run();
}
