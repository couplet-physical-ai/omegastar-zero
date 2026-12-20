// Random pages plant unread inline elements in textblocks.
// Whole-page JSON, Markdown, rendered Markdown, and HTML writes preserve them byte-for-byte in Yjs.
// A write that cannot preserve them is refused without changes.
import type * as Y from "yjs";
import {
  type Doc,
  HtmlOpts,
  type Json,
  MarkdownOpts,
  type Node,
  WriteSource,
  checkUnreadInline,
  fromHtmlOnto,
  fromMarkdownOnto,
  readFull,
  renderPage,
  toMarkdownWith,
  validate,
  writeYChecked,
} from "../../index.ts";
import * as json from "../../json.ts";
import { UNREAD, attempt, page, state, unread } from "./page.ts";

const STEPS = 3;
const WORDS = ["alpha", "beta", "gamma", "delta", "plan", "note", "x", "*", "_", "<", "&", "[", "`", "é"];
const MARKER = "<!-- os-unknown -->";
const SPAN = '<span class="os-unknown">Content this version cannot show</span>';
const U64 = (1n << 64n) - 1n;

/** xorshift64 over a `u64` seed (wrapping shifts as in Rust). */
export class Rng {
  private s: bigint;

  constructor(seed: bigint) {
    this.s = BigInt.asUintN(64, seed) | 1n;
  }

  private next(): bigint {
    this.s ^= (this.s << 13n) & U64;
    this.s ^= this.s >> 7n;
    this.s ^= (this.s << 17n) & U64;
    return this.s;
  }

  below(n: number): number {
    return Number(this.next() % BigInt(Math.max(n, 1)));
  }

  chance(percent: number): boolean {
    return this.below(100) < percent;
  }

  word(): string {
    return WORDS[this.below(WORDS.length)] as string;
  }
}

/** Builds pages: block ids `g<n>` padded, entityLink labels `@Name<n>` (unique, so a text edit names one atom). */
export class Gen {
  constructor(
    public rng: Rng,
    public n: number,
  ) {}

  id(): string {
    this.n += 1;
    return `g${String(this.n).padStart(9, "0")}`;
  }

  doc(): Json {
    const count = 2 + this.rng.below(5);
    const blocks: Json[] = [];
    for (let i = 0; i < count; i++) blocks.push(this.block());
    return { type: "doc", content: blocks };
  }

  block(): Json {
    switch (this.rng.below(7)) {
      case 0: {
        const blockId = this.id();
        return { type: "heading", attrs: { blockId, level: 2 }, content: this.inline() };
      }
      case 1:
        return this.list();
      case 2: {
        const blockId = this.id();
        return { type: "blockquote", attrs: { blockId }, content: [this.para()] };
      }
      case 3: {
        const blockId = this.id();
        return { type: "codeBlock", attrs: { blockId }, content: this.inline() };
      }
      case 4:
        return this.table();
      default:
        return this.para();
    }
  }

  para(): Json {
    const blockId = this.id();
    return { type: "paragraph", attrs: { blockId }, content: this.inline() };
  }

  list(): Json {
    const items: Json[] = [];
    const n = this.rng.below(3);
    for (let i = 0; i <= n; i++) {
      const blockId = this.id();
      items.push({ type: "listItem", attrs: { blockId }, content: [this.para()] });
    }
    const blockId = this.id();
    return { type: "bulletList", attrs: { blockId }, content: items };
  }

  table(): Json {
    const cell = (g: Gen): Json => ({ type: "tableCell", content: [g.para()] });
    const rows: Json[] = [];
    for (let i = 0; i < 2; i++) {
      const a = cell(this);
      const b = cell(this);
      rows.push({ type: "tableRow", content: [a, b] });
    }
    const blockId = this.id();
    return { type: "table", attrs: { blockId }, content: rows };
  }

  /** Text runs with an unread element planted between some of them. */
  inline(): Json[] {
    const out: Json[] = [];
    const n = this.rng.below(3);
    for (let k = 0; k <= n; k++) {
      if ((k > 0 || this.rng.chance(20)) && this.rng.chance(45)) out.push(this.unread());
      out.push(this.run());
    }
    if (this.rng.chance(20)) out.push(this.unread());
    return out;
  }

  run(): Json {
    const words: string[] = [];
    const n = this.rng.below(4);
    for (let i = 0; i <= n; i++) words.push(this.rng.word());
    const text = ` ${words.join(" ")} `;
    if (this.rng.chance(20)) return { type: "text", text, marks: [{ type: "bold" }] };
    return { type: "text", text };
  }

  unread(): Json {
    this.n += 1;
    switch (this.rng.below(3)) {
      case 0:
        return {
          type: UNREAD[0],
          attrs: { flavor: `f${this.n}` },
          content: [{ type: "text", text: "hidden inner" }],
        };
      case 1:
        return { type: UNREAD[1], attrs: { id: `p${this.n}`, label: `@Name${this.n}` } };
      default:
        return { type: UNREAD[2], attrs: { note: `d${this.n}` } };
    }
  }
}

/** One whole-page write: the next document, the body as sent, and the lossy text it removed (if any). */
interface Write {
  next: Doc;
  body: string;
  format: number;
  removed: string | undefined;
}

function sourceOf(w: Write): WriteSource {
  switch (w.format) {
    case 0:
      return WriteSource.Json;
    case 3:
      return WriteSource.Html(w.body);
    default:
      return WriteSource.Markdown(w.body);
  }
}

/** `{:?}` of a `Vec<Seen>` for messages. */
function debug(v: unknown): string {
  return JSON.stringify(v);
}

/** One random page and `STEPS` random writes; an error message when a write broke the rule. */
export function run(seed: bigint): string | undefined {
  const g = new Gen(new Rng(seed), 0);
  const doc = g.doc();
  const [y, f] = page(doc, g.rng.chance(50));
  const planted = unread(y, f);
  for (let step = 0; step < STEPS; step++) {
    const w = write(f, g.rng);
    const tag = `seed ${seed} step ${step} format ${w.format}`;
    const s0 = state(y);
    const refused = save(y, f, w);
    if (refused !== undefined && refused.startsWith("DISAGREE")) return `${tag}: ${refused}`;
    if (refused !== undefined) {
      if (!state(y).eq(s0)) return `${tag}: refused but the page changed`;
    } else if (!Bun.deepEquals(unread(y, f), planted, true)) {
      return `${tag}: an unread element changed\nbefore ${debug(planted)}\nafter ${debug(unread(y, f))}\nbody:\n${w.body}`;
    }
    if (w.removed !== undefined && refused === undefined && stillEdited(f, w, w.removed)) {
      return `${tag}: removing \`${w.removed}\` from a kept, edited block was not refused\n${w.body}`;
    }
  }
  return undefined;
}

/** The server's write (`writeYChecked`; the check alone must agree): the error's `Display` when refused. */
function save(y: Y.Doc, f: Y.XmlFragment, w: Write): string | undefined {
  let out: string | undefined;
  y.transact(() => {
    const alone = attempt(() => checkUnreadInline(f, w.next, sourceOf(w)))?.toString();
    const done = attempt(() => {
      writeYChecked(f, w.next, sourceOf(w));
    })?.toString();
    if (alone !== done) {
      out = `DISAGREE: check ${debug(alone ?? null)} vs write_y_checked ${debug(done ?? null)}`;
      return;
    }
    out = done;
  });
  return out;
}

/**
 * After an accepted write that removed `text`: the page still shows the atom while `next` kept its block (same id
 * and type) edited. A retyped or dropped block is the holder rule's (kept, reduced), not a refusal.
 */
function stillEdited(f: Y.XmlFragment, w: Write, text: string): boolean {
  const after = readFull(f);
  const held = blockWith(after.doc.root(), text);
  if (held === undefined) return false;
  const n = findId(w.next.root(), held.blockId() ?? "");
  return n !== undefined && n.type === held.type && !plain(n).includes(text);
}

function blockWith(n: Node, text: string): Node | undefined {
  if (n.content.some((c) => c.isText()) && plain(n).includes(text)) return n;
  for (const c of n.content) {
    const hit = blockWith(c, text);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function findId(n: Node, id: string): Node | undefined {
  if (n.blockId() === id) return n;
  for (const c of n.content) {
    const hit = findId(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function plain(n: Node): string {
  return n.content
    .map((c) => c.text)
    .filter((t): t is string => t !== undefined)
    .join("");
}

function ids(): MarkdownOpts {
  return { ...MarkdownOpts.default(), blockIds: true };
}

/** A random edit of a fresh read, in a random format. */
function write(f: Y.XmlFragment, rng: Rng): Write {
  const read = readFull(f);
  const format = rng.below(4);
  let body: string;
  switch (format) {
    case 0:
      body = json.stringify(read.doc.toJson());
      break;
    case 1:
      body = toMarkdownWith(read.doc, ids());
      break;
    case 2:
      body = renderPage(f).markdown(ids());
      break;
    default:
      body = renderPage(f).html(HtmlOpts.default());
  }
  const [edited, removed] = editBody(body, format, rng);
  let next: Doc;
  switch (format) {
    case 0:
      next = jsonDoc(edited) ?? read.doc;
      break;
    case 3:
      next = fromHtmlOnto(read.doc, edited);
      break;
    default:
      next = fromMarkdownOnto(read.doc, edited);
  }
  return { next, body: edited, format, removed };
}

/** `serde_json::from_str::<Value>(body).ok().and_then(|v| validate(v).ok())`. */
function jsonDoc(body: string): Doc | undefined {
  let v: Json;
  try {
    v = json.parse(body);
  } catch {
    return undefined;
  }
  try {
    return validate(v);
  } catch {
    return undefined;
  }
}

/** Word edits, a removed placeholder (`@Name<n>` or a marker), an end-positioned word, or no change. */
function editBody(body: string, format: number, rng: Rng): [string, string | undefined] {
  let out = body;
  let removed: string | undefined;
  const n = rng.below(3);
  for (let i = 0; i <= n; i++) {
    switch (rng.below(5)) {
      case 0:
      case 1:
        out = wordEdit(out, rng);
        break;
      case 2: {
        const [s, r] = removeLossy(out, rng);
        out = s;
        removed = r ?? removed;
        break;
      }
      case 3:
        out = removeMarker(out, format, rng);
        break;
      default:
        out = moveWord(out, rng);
    }
  }
  return [out, removed];
}

/** Start offsets of the non-overlapping matches of `pat` (Rust `match_indices`). */
function matchIndices(s: string, pat: string): number[] {
  const out: number[] = [];
  for (let at = s.indexOf(pat); at >= 0; at = s.indexOf(pat, at + pat.length)) out.push(at);
  return out;
}

function wordEdit(s: string, rng: Rng): string {
  const w = ["alpha", "beta", "gamma", "delta", "plan", "note"][rng.below(6)] as string;
  const hits = matchIndices(s, w);
  const at = hits[rng.below(Math.max(hits.length, 1))];
  if (at === undefined) return s;
  const to = rng.chance(50) ? w.toUpperCase() : `${w} new`;
  return `${s.slice(0, at)}${to}${s.slice(at + w.length)}`;
}

function moveWord(s: string, rng: Rng): string {
  const w = ["alpha", "beta", "gamma", "delta"][rng.below(4)] as string;
  const at = s.indexOf(` ${w} `);
  if (at < 0) return s;
  const rest = `${s.slice(0, at)}${s.slice(at + w.length + 1)}`;
  const tail = rest.slice(at);
  const e = tail.search(/[\n"]/u);
  const end = e < 0 ? rest.length : at + e;
  return `${rest.slice(0, end)} ${w}${rest.slice(end)}`;
}

/** Removes one `@Name<n>` (the text of an entityLink without a kind); returns the body and the text. */
function removeLossy(s: string, rng: Rng): [string, string | undefined] {
  const hits = matchIndices(s, "@Name");
  const at = hits[rng.below(Math.max(hits.length, 1))];
  if (at === undefined) return [s, undefined];
  let len = 5;
  while (at + len < s.length && /[0-9]/.test(s[at + len] as string)) len++;
  const text = s.slice(at, at + len);
  const out = s.slice(0, at) + s.slice(at + len);
  return [out, out.includes(text) ? undefined : text];
}

function removeMarker(s: string, format: number, rng: Rng): string {
  const marker = format === 3 ? SPAN : MARKER;
  const hits = matchIndices(s, marker);
  const at = hits[rng.below(Math.max(hits.length, 1))];
  if (at === undefined) return s;
  return s.slice(0, at) + s.slice(at + marker.length);
}

/** A debug printer for one seed (`DD_SEED=…`); no assertion. */
export function debugSeed(): void {
  const seed = BigInt(process.env.DD_SEED ?? "0");
  const g = new Gen(new Rng(seed), 0);
  const doc = g.doc();
  console.error(`DOC ${JSON.stringify(json.sorted(doc), null, 2)}`);
  const [y, f] = page(doc, g.rng.chance(50));
  const w = write(f, g.rng);
  const read = readFull(f);
  console.error(`READ ${JSON.stringify(json.sorted(read.doc.toJson()), null, 2)}`);
  console.error(`BODY ${w.body}\nREMOVED ${w.removed === undefined ? "None" : `Some(${JSON.stringify(w.removed)})`}`);
  console.error(`NEXT ${JSON.stringify(json.sorted(w.next.toJson()), null, 2)}`);
  console.error(`SAVE ${save(y, f, w) ?? "None"}`);
  const after = readFull(f);
  console.error(`AFTER ${JSON.stringify(json.sorted(after.doc.toJson()), null, 2)}`);
}
