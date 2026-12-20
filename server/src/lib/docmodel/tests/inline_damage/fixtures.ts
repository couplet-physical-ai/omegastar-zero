// Captured Yjs state before a write, the write body, and the resulting server state.
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import {
  type Doc,
  type Json,
  type JsonObject,
  WriteSource,
  fromHtmlOnto,
  fromMarkdownOnto,
  readFull,
  validate,
  writeY,
} from "../../index.ts";
import { cmpStr } from "../../json.ts";
import * as json from "../../json.ts";
import { assert, assertEq, attrString, save, saved, ydoc } from "./page.ts";

interface Step {
  y: Y.Doc;
  f: Y.XmlFragment;
  body: JsonObject;
}

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

function step(raw: string): Step {
  const fx = json.asObject(json.parse(raw)) ?? {};
  const bytes = kindlessLink(new Uint8Array(Buffer.from(json.asStr(json.get(fx, "state_before_v1_b64")) ?? "", "base64")));
  const [y, f] = ydoc(true);
  Y.applyUpdate(y, bytes);
  return { y, f, body: json.asObject(json.get(fx, "put_body")) ?? {} };
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * The saved state contains unread d11 markup: `<mention id="person-ana" label="Ana">`.
 * The label-only mention form is recognized, so the bytes are re-tagged as a kindless `entityLink` labelled `@Ana`.
 * It remains unread and reads as `@Ana`.
 */
function kindlessLink(bytes: Uint8Array): Uint8Array {
  const swaps: [Uint8Array, Uint8Array][] = [
    [enc("\x07mention("), enc("\x0aentityLink(")],
    [enc("\x05label\x01w\x03Ana"), enc("\x05label\x01w\x04@Ana")],
  ];
  return swaps.reduce((b, [from, to]) => swap(b, from, to), bytes);
}

/** `b` with the first `from` replaced by `to` (Yjs v1 strings are length-prefixed; item clocks count no bytes). */
function swap(b: Uint8Array, from: Uint8Array, to: Uint8Array): Uint8Array {
  outer: for (let at = 0; at + from.length <= b.length; at++) {
    for (let k = 0; k < from.length; k++) if (b[at + k] !== from[k]) continue outer;
    const out = new Uint8Array(b.length - from.length + to.length);
    out.set(b.subarray(0, at), 0);
    out.set(to, at);
    out.set(b.subarray(at + from.length), at + to.length);
    return out;
  }
  return b.slice();
}

/** The element stored with `qa=<qa>`: its XML string (tag, attrs, content). */
function qa(y: Y.Doc, f: Y.XmlFragment, id: string): string | undefined {
  void y;
  return find(f, id);
}

function find(parent: Y.XmlFragment, id: string): string | undefined {
  for (const c of parent.toArray()) {
    if (!(c instanceof Y.XmlElement)) continue;
    if (attrString(c, "qa") === id) return c.toString();
    const hit = find(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function strict(v: Json, label: string): Doc {
  try {
    return validate(v);
  } catch (e) {
    throw new Error(`${label}${String(e)}`, { cause: e });
  }
}

/** The document the server writes for the PUT body: the JSON content, or markdown onto the current read. */
function nextDoc(s: Step): [Doc, string | undefined] {
  const read = readFull(s.f);
  if (json.get(s.body, "format") === "markdown") {
    const md = json.asStr(json.get(s.body, "content")) ?? "";
    return [fromMarkdownOnto(read.doc, md), md];
  }
  return [strict(json.clone(json.get(s.body, "content") ?? null), "put body: "), undefined];
}

function survives(raw: string, id: string, withCheck: boolean): void {
  const s = step(raw);
  const before = qa(s.y, s.f, id);
  if (before === undefined) throw new Error(`${id} not in the fixture`);
  const [next, md] = nextDoc(s);
  if (withCheck) {
    const source = md === undefined ? WriteSource.Json : WriteSource.Markdown(md);
    saved(save(s.y, s.f, next, source), "refused: ");
  } else {
    s.y.transact(() => writeY(s.f, next));
  }
  assertEq(qa(s.y, s.f, id), before, `${id} was deleted or changed`);
}

const JSON_LOSSY_HERE = fixture("json_lossy_here.json");
const MARKDOWN_MENTION_HERE = fixture("markdown_mention_here.json");

function docs_qa_json_lossy_here_keeps_d10(): void {
  survives(JSON_LOSSY_HERE, "d10", true);
}

function docs_qa_markdown_mention_here_keeps_d11(): void {
  survives(MARKDOWN_MENTION_HERE, "d11", true);
}

function docs_qa_steps_keep_their_elements_with_write_y_alone(): void {
  survives(JSON_LOSSY_HERE, "d10", false);
  survives(MARKDOWN_MENTION_HERE, "d11", false);
}

const elements = (p: Y.XmlFragment): Y.XmlElement[] =>
  p.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);

/** Every element stored with a `qa` attr, as (qa, XML string), sorted. */
function allQa(y: Y.Doc, f: Y.XmlFragment): [string, string][] {
  void y;
  const out: [string, string][] = [];
  const stack = elements(f);
  for (let e = stack.pop(); e !== undefined; e = stack.pop()) {
    const v = attrString(e, "qa");
    if (v !== undefined) out.push([v, e.toString()]);
    stack.push(...elements(e));
  }
  out.sort((a, b) => cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]));
  return out;
}

function docs_qa_every_step_keeps_every_damaged_element(): void {
  const steps: [string, string][] = [
    ["json_lossy_here", JSON_LOSSY_HERE],
    ["markdown_mention_here", MARKDOWN_MENTION_HERE],
    ["json_omega_end", fixture("json_omega_end.json")],
    ["markdown_alpha_one", fixture("markdown_alpha_one.json")],
    ["html_in_quote", fixture("html_in_quote.json")],
    ["html_item_one", fixture("html_item_one.json")],
  ];
  for (const [name, raw] of steps) {
    const s = step(raw);
    const before = allQa(s.y, s.f);
    assert(before.length > 0, `${name}: no qa elements`);
    const read = readFull(s.f);
    const body = json.asStr(json.get(s.body, "content")) ?? "";
    let next: Doc;
    let source: WriteSource;
    switch (json.get(s.body, "format")) {
      case "markdown":
        next = fromMarkdownOnto(read.doc, body);
        source = WriteSource.Markdown(body);
        break;
      case "html":
        next = fromHtmlOnto(read.doc, body);
        source = WriteSource.Html(body);
        break;
      default:
        next = nextDoc(s)[0];
        source = WriteSource.Json;
    }
    saved(save(s.y, s.f, next, source), `${name}: refused: `);
    assertEq(allQa(s.y, s.f), before, `${name}: a damaged element changed`);
  }
}

/** The `#[test]`s of this module, by their Rust names. */
export const TESTS: Record<string, () => void> = {
  docs_qa_json_lossy_here_keeps_d10,
  docs_qa_markdown_mention_here_keeps_d11,
  docs_qa_steps_keep_their_elements_with_write_y_alone,
  docs_qa_every_step_keeps_every_damaged_element,
};
