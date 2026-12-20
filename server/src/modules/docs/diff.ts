/**
 * Comparing two documents: top-level blocks matched by block id (docmodel `diff`), plus a word diff of each
 * changed block's text, and the stored-JSON reading both sides go through.
 */

import { diffArrays } from "diff";

import {
  ChangeKind,
  DeError,
  Doc,
  Node,
  diff as blockDiff,
  type BlockChange as FoundChange,
  type Json,
  nodeFromJson,
  nodeToJson,
  repair,
  SchemaError,
  toText,
  validate,
} from "../../lib/docmodel/index.ts";

/** Larger texts are not diffed word by word: each side becomes one run. */
export const MAX_TOKENS = 2000;

/** One top-level block that differs. */
export interface BlockChange {
  /** added | removed | changed | moved */
  kind: string;
  block_id: string;
  /** The block in the older side (ProseMirror node) */
  before: Json | null;
  /** The block in the newer side (ProseMirror node) */
  after: Json | null;
  /** Changed blocks only: word runs `["=" | "+" | "-", text]` */
  text: [string, string][] | null;
}

/** A stored `content_json` as a document: validated, else repaired, else empty (a stored value is never refused). */
export function storedDoc(json: Json): Doc {
  try {
    return validate(json);
  } catch (e) {
    if (!(e instanceof SchemaError)) throw e;
    let node: Node;
    try {
      node = nodeFromJson(json);
    } catch (bad) {
      if (!(bad instanceof DeError)) throw bad;
      return Doc.empty();
    }
    // `repair` consumes the node: this one is a fresh copy nobody else holds.
    return repair(node);
  }
}

/** The blocks that differ from `before` to `after`, in reading order of `after`. */
export function changes(before: Doc, after: Doc): BlockChange[] {
  return blockDiff(before, after).map(change);
}

function change(found: FoundChange): BlockChange {
  const text =
    found.change === ChangeKind.Changed ? words(textOf(found.before), textOf(found.after)) : null;
  return {
    kind: kindName(found.change),
    block_id: found.blockId ?? "",
    before: found.before === null ? null : nodeJson(found.before),
    after: found.after === null ? null : nodeJson(found.after),
    text,
  };
}

function kindName(kind: ChangeKind): string {
  switch (kind) {
    case "added":
      return "added";
    case "removed":
      return "removed";
    case "changed":
      return "changed";
    case "moved":
      return "moved";
  }
}

// `serde_json::to_value(node)`: a `Value`, so every object's keys come out sorted (`attrs`, `content`, ..., `type`).
function nodeJson(node: Node): Json {
  return nodeToJson(node);
}

function textOf(block: Node | null): string {
  if (block === null) return "";
  return toText(repair(Node.element("doc", {}, [block.clone()])));
}

/** A run: its kind (`=`, `-`, `+`) and its token. */
export type Run = [string, string];

/**
 * Above this edit count, word diffing stops because Myers' cost grows with the number of edits.
 * At 500 edits on 2,000 tokens per side, diffing takes about 70 ms.
 * Longer texts past `MAX_TOKENS` also show as one removal and one addition.
 */
export const MAX_EDITS = 500;

/**
 * The runs turning `a` into `b`: `=` kept, `-` removed, `+` added.
 * Runs of one kind are merged, and the runs of each side join back into its text.
 */
export function words(a: string, b: string): [string, string][] {
  const [x, y] = [tokens(a), tokens(b)];
  const small = x.length <= MAX_TOKENS && y.length <= MAX_TOKENS;
  const parts = small ? diffArrays(x, y, { maxEditLength: MAX_EDITS }) : undefined;
  if (parts === undefined) {
    const sides: [string, string][] = [
      ["-", a],
      ["+", b],
    ];
    return sides.filter(([, text]) => text.length > 0);
  }
  // diffArrays already joins neighbouring tokens of one kind into a part.
  return parts.map((part): [string, string] => [kindOf(part), part.value.join("")]);
}

/** Words and the whitespace between them. */
export function tokens(s: string): string[] {
  return s.match(/\s+|\S+/gu) ?? [];
}

/** A minimal edit script, one run per token (Myers, `diff`'s `diffArrays`). */
export function script(x: string[], y: string[]): Run[] {
  return diffArrays(x, y).flatMap((part) => part.value.map((token): Run => [kindOf(part), token]));
}

function kindOf(part: { added: boolean; removed: boolean }): string {
  return part.added ? "+" : part.removed ? "-" : "=";
}
