// Node-level pieces of `repair`: required attrs, embeds, unwrapping, code text, marks.
import * as json from "../json.ts";
import type { JsonObject } from "../json.ts";
import { Node } from "../model.ts";
import type { Mark } from "../model.ts";
import { fixup, mergeTextOwned } from "../norm.ts";
import { schema } from "../schema.ts";
import type { NodeSpec, Schema } from "../schema.ts";
import { inlineText } from "../text.ts";
import { embedProvider } from "../urls.ts";
import { cleanAttrs, cleanAttrsNoted } from "./clean.ts";
import type { Found } from "./tally.ts";

/** A child that fits nowhere: block containers give up their children, textblocks their text. */
export function unwrapOrText(n: Node, s: Schema): Node[] {
  const found = s.node(n.type);
  if (found === undefined) return [];
  const [, spec] = found;
  if (spec.inline || n.content.length === 0) return [];
  if (spec.inlineContent(s)) {
    const text = n.plainText();
    return text === "" ? [] : [Node.text(text, [])];
  }
  return n.content;
}

/** Inside code blocks hard breaks become newlines and inline atoms disappear. */
export function codeText(kids: Node[]): Node[] {
  const out: Node[] = [];
  for (const k of kids) {
    if (k.type === "text") out.push(Node.text(k.text ?? "", []));
    else if (k.type === "hardBreak") out.push(Node.text("\n", []));
  }
  return out;
}

export function stripMarks(s: Schema, pspec: NodeSpec, kids: Node[]): Node[] {
  const allowed = pspec.marks;
  if (allowed === undefined) return kids;
  for (const k of kids) {
    if (k.marks.length > 0 && !allAllowed(s, allowed, k.marks)) {
      k.marks = k.marks.filter((m) => {
        const found = s.mark(m.type);
        return found !== undefined && allowed.includes(found[0]);
      });
    }
  }
  return mergeTextOwned(kids);
}

function allAllowed(s: Schema, allowed: readonly number[], marks: readonly Mark[]): boolean {
  for (const m of marks) {
    const found = s.mark(m.type);
    if (found === undefined || !allowed.includes(found[0])) return false;
  }
  return true;
}

export function defaultAttrs(spec: NodeSpec): JsonObject {
  const out: JsonObject = {};
  for (const a of spec.attrs) json.set(out, a.name, json.clone(a.default));
  return out;
}

/**
 * An embed on an allow-listed host stays an embed (its attr changes noted in `found`); any other http(s) URL
 * becomes a link card; else it is dropped.
 */
export function embedOrCard(n: Node, found: Found): Node[] {
  const s = schema();
  const raw = n.attrStr("url") ?? "";
  const embed = s.node("embed");
  if (embedProvider(raw) !== undefined && embed !== undefined) {
    n.attrs = cleanAttrsNoted(embed[1].attrs, n.attrs, found);
    n.content = [];
    fixup(n);
    return [n];
  }
  const card = s.node("linkCard");
  if (card === undefined) return [];
  const given: JsonObject = {};
  json.set(given, "url", raw);
  const id = json.get(n.attrs, "blockId");
  if (id !== undefined) json.set(given, "blockId", id);
  const attrs = cleanAttrs(card[1].attrs, given);
  const url = json.get(attrs, "url");
  if (url === undefined || url === null) return [];
  return [new Node("linkCard", attrs)];
}

/**
 * A node `validate` would refuse for a missing required attr: inline atoms become their text, blocks are dropped.
 * Readers compare repaired old content with repaired new content, so such a node left in Yjs is not rewritten.
 */
export function requiredFallback(spec: NodeSpec, n: Node): Node[] {
  if (!spec.inline) return [];
  const text = inlineText(n);
  return text === "" ? [] : [Node.text(text, n.marks)];
}
