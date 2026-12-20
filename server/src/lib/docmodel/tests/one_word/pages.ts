// Merge tests and Yjs review generate deep-spine pages; docs-qa supplies other shapes.
// Each page gets one token at a random point in one text run. The agent then writes it back in each format.
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  type Json,
  type JsonObject,
  MarkdownOpts,
  UnreadInline,
  WriteSource,
  fromHtmlOnto,
  fromMarkdownOnto,
  nodeFromJson,
  readY,
  repair,
  toHtml,
  toMarkdownWith,
  validate,
  writeY,
  writeYChecked,
} from "../../index.ts";
import * as json from "../../json.ts";
import { fromUtf8, utf16ToByte, utf8 } from "../../rs.ts";
import * as docgen from "../docgen/mod.ts";
import { Rng } from "../docgen/mod.ts";
import * as generate from "../yjs_review/generate.ts";
import * as qa from "./qa.ts";

/** The word the agent changes (ids are lowercase, so it occurs nowhere else) and what it writes instead. */
export const TOKEN = "QzTok";
export const EDITED = "QzHit";
export const FORMATS = ["markdown", "html", "json"] as const;
export const SOURCES = ["docgen", "yjs_review", "docs-qa"] as const;

/** A Rust `Result<T, String>`. */
export type Res<T> = { ok: true; value: T } | { ok: false; err: string };
export const ok = <T>(value: T): Res<T> => ({ ok: true, value });
export const fail = <T>(err: string): Res<T> => ({ ok: false, err });

/** `e.to_string()` of a thrown error. */
export function msg(e: unknown): string {
  return e instanceof Error ? e.toString().replace(/^Error: /, "") : String(e);
}

/** Rust `str::replace`: every non-overlapping `from`, literally. */
export function replaceAll(s: string, from: string, to: string): string {
  return s.split(from).join(to);
}

/** Rust `str::replacen(from, to, 1)`, literally. */
export function replaceFirst(s: string, from: string, to: string): string {
  const at = s.indexOf(from);
  return at < 0 ? s : s.slice(0, at) + to + s.slice(at + from.length);
}

/** Start offsets of the non-overlapping matches of `pat` (Rust `match_indices`). */
export function matchIndices(s: string, pat: string): number[] {
  const out: number[] = [];
  for (let at = s.indexOf(pat); at >= 0; at = s.indexOf(pat, at + pat.length)) out.push(at);
  return out;
}

/** The page for `seed`: source `seed % 3`, repaired, with the token planted. */
export function page(seed: bigint): Res<Doc> {
  let v: Json;
  switch (seed % 3n) {
    case 0n:
      v = docgen.doc(seed).toJson();
      break;
    case 1n:
      v = new generate.Gen(seed, "b").doc();
      break;
    default:
      v = qa.doc(seed);
  }
  let node;
  try {
    node = nodeFromJson(v);
  } catch (e) {
    return fail(msg(e));
  }
  return plant(repair(node).toJson(), new Rng(seed ^ 0x0e0e_0e0en));
}

/** `Value::pointer_mut` on a path of `/content/<i>` steps: the object at the path. */
function pointer(v: Json, path: string): JsonObject | undefined {
  let at: Json | undefined = v;
  for (const step of path.split("/").slice(1)) {
    if (at === undefined) return undefined;
    if (Array.isArray(at)) at = at[Number(step)];
    else if (json.isObject(at)) at = json.get(at, step);
    else return undefined;
  }
  return json.asObject(at);
}

/** `v` with the token inserted at a random character boundary of a random text run (or as a new last paragraph). */
export function plant(v: JsonObject, r: Rng): Res<Doc> {
  const runs: string[] = [];
  textRuns(v, "", runs);
  const at = runs.length > 0 ? r.pick(runs) : undefined;
  const holder = at === undefined ? undefined : pointer(v, at);
  const t = holder === undefined ? undefined : json.get(holder, "text");
  if (holder !== undefined && t !== undefined) {
    const s = json.asStr(t) ?? "";
    const cuts: number[] = [];
    for (let i = 0; i < s.length; ) {
      cuts.push(i);
      i += (s.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
    }
    cuts.push(s.length);
    const cut = r.pick(cuts);
    json.set(holder, "text", `${s.slice(0, cut)}${TOKEN}${s.slice(cut)}`);
  } else {
    pushParagraph(v);
  }
  try {
    return ok(validate(v));
  } catch (e) {
    return fail(`the planted page does not validate: ${msg(e)}`);
  }
}

function pushParagraph(v: JsonObject): void {
  const p: Json = { type: "paragraph", content: [{ type: "text", text: TOKEN }] };
  json.asArray(json.get(v, "content"))?.push(p);
}

function textRuns(v: Json, at: string, out: string[]): void {
  const o = json.asObject(v);
  if (o === undefined) return;
  if (json.get(o, "type") === "text") out.push(at);
  const content = json.asArray(json.get(o, "content")) ?? [];
  content.forEach((c, i) => textRuns(c, `${at}/content/${i}`, out));
}

/**
 * Creates a fresh Yjs page. Yjs counts UTF-16 units; yrs pages used `OffsetKind::Utf16` or `OffsetKind::Bytes`.
 * This write path gives Yjs no test index, so both modes build the same page.
 * `check.shot` converts its sticky indices as in the Bytes run.
 */
export function ydoc(utf16: boolean): [Y.Doc, Y.XmlFragment] {
  void utf16;
  const y = new Y.Doc();
  return [y, y.getXmlFragment(FRAGMENT)];
}

/** A Yjs page holding `d`, as stored, and the page as read back. */
export function load(d: Doc, utf16: boolean): [Y.Doc, Y.XmlFragment, Doc] {
  const [y, f] = ydoc(utf16);
  y.transact(() => writeY(f, d));
  const read = readY(f);
  return [y, f, read];
}

/** `d` with the token replaced: the page the edit must produce. */
export function edited(d: Doc): Res<Doc> {
  const text = json.stringify(d.toJson());
  let v: Json;
  try {
    v = json.parse(replaceFirst(text, TOKEN, EDITED));
  } catch (e) {
    return fail(msg(e));
  }
  try {
    return ok(validate(v));
  } catch (e) {
    return fail(msg(e));
  }
}

/** The page as the agent reads it in `format` (markdown with block ids, default HTML, JSON). */
export function source(read: Doc, format: number): string {
  switch (format) {
    case 0:
      return toMarkdownWith(read, { ...MarkdownOpts.default(), blockIds: true });
    case 1:
      return toHtml(read, HtmlOpts.default());
    default:
      return json.stringify(read.toJson());
  }
}

/** `Debug` of an `UnreadInline` (`UnreadInline { blocks: [...] }`), for messages. */
export function debugRefusal(e: UnreadInline): string {
  return `UnreadInline ${JSON.stringify(e.toJSON())}`;
}

/**
 * The agent's whole-page write: read in `format`, replace the token when `edit` (everywhere: HTML repeats a task's
 * text in its checkbox label and a diagram's source), write the text back.
 */
export function writeBack(y: Y.Doc, f: Y.XmlFragment, format: number, edit: boolean): Res<undefined> {
  const read = readY(f);
  let text = source(read, format);
  const hits = matchIndices(text, TOKEN);
  const count = hits.length;
  if (count === 0 || (count > 1 && format !== 1)) {
    const at = hits.map((i) => around(text, i));
    return fail(`the token occurs ${count} times in the ${FORMATS[format]}\n${at.join("\n")}`);
  }
  if (edit) text = replaceAll(text, TOKEN, EDITED);
  let next: Doc;
  let src: WriteSource;
  switch (format) {
    case 0:
      next = fromMarkdownOnto(read, text);
      src = WriteSource.Markdown(text);
      break;
    case 1:
      next = fromHtmlOnto(read, text);
      src = WriteSource.Html(text);
      break;
    default: {
      const d = jsonDoc(text);
      if (!d.ok) return d;
      next = d.value;
      src = WriteSource.Json;
    }
  }
  try {
    y.transact(() => {
      writeYChecked(f, next, src);
    });
  } catch (e) {
    if (e instanceof UnreadInline) return fail(`refused: ${debugRefusal(e)}`);
    throw e;
  }
  return ok(undefined);
}

/** Up to 100 bytes either side of byte `i` of `s` (`i` is the UTF-16 index of that byte's position). */
function around(s: string, i: number): string {
  const b = utf8(s);
  const at = utf16ToByte(s, i);
  const boundary = (k: number): boolean => k === 0 || k >= b.length || ((b[k] ?? 0) & 0xc0) !== 0x80;
  let lo = Math.max(at - 100, 0);
  while (lo > 0 && !boundary(lo)) lo--;
  let hi = Math.min(at + 100, b.length);
  while (hi < b.length && !boundary(hi)) hi++;
  return fromUtf8(b.subarray(lo, hi));
}

function jsonDoc(text: string): Res<Doc> {
  let v: Json;
  try {
    v = json.parse(text);
  } catch (e) {
    return fail(msg(e));
  }
  try {
    return ok(validate(v));
  } catch (e) {
    return fail(msg(e));
  }
}
