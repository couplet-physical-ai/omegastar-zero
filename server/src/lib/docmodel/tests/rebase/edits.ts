// Block edits by id on a plain node tree. Apply each side's changes to the base for mine and current, then apply
// them to current for the expected rebase result.
import { type Doc, Node, nodeFromJson, nodeToJson, validate } from "../../index.ts";
import type { Json } from "../../index.ts";
import * as json from "../../json.ts";

export type Op =
  /** A textblock's whole text, or a table's first cell paragraph. */
  | { kind: "Text"; id: string; text: string }
  | { kind: "Attr"; id: string; key: string; value: Json }
  | { kind: "Delete"; id: string }
  /** Into `parent` (`undefined`: the page) after the child `after` (`undefined`: first). */
  | { kind: "Insert"; parent: string | undefined; after: string | undefined; node: Node }
  | { kind: "Move"; id: string; parent: string | undefined; after: string | undefined };

/** `format!("{op:?}")` / `{ops:?}` for messages. */
export function opsDebug(ops: readonly Op[] | Op): string {
  return JSON.stringify(ops, (_k, v: unknown) => (v instanceof Node ? nodeToJson(v) : v));
}

export function pathOf(n: Node, id: string): number[] | undefined {
  for (let i = 0; i < n.content.length; i++) {
    const c = n.content[i] as Node;
    if (c.blockId() === id) return [i];
    const p = pathOf(c, id);
    if (p !== undefined) {
      p.unshift(i);
      return p;
    }
  }
  return undefined;
}

export function atMut(n: Node, path: readonly number[]): Node | undefined {
  let cur: Node | undefined = n;
  for (const i of path) {
    cur = cur.content[i];
    if (cur === undefined) return undefined;
  }
  return cur;
}

function findMut(root: Node, id: string | undefined): Node | undefined {
  if (id === undefined) return root;
  const p = pathOf(root, id);
  return p === undefined ? undefined : atMut(root, p);
}

function remove(root: Node, id: string): Node | undefined {
  const p = pathOf(root, id);
  if (p === undefined) return undefined;
  const last = p.pop();
  if (last === undefined) return undefined;
  const parent = atMut(root, p);
  if (parent === undefined) return undefined;
  return last < parent.content.length ? parent.content.splice(last, 1)[0] : undefined;
}

function insert(root: Node, parent: string | undefined, after: string | undefined, node: Node): boolean {
  const p = findMut(root, parent);
  if (p === undefined) return false;
  let at = 0;
  if (after !== undefined) {
    const i = p.content.findIndex((c) => c.blockId() === after);
    if (i < 0) return false;
    at = i + 1;
  }
  p.content.splice(at, 0, node);
  return true;
}

function firstParagraph(n: Node): Node | undefined {
  if (n.type === "paragraph") return n;
  for (const c of n.content) {
    const hit = firstParagraph(c);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function setText(n: Node, text: string): boolean {
  const target = n.type === "table" ? firstParagraph(n) : n;
  if (target === undefined) return false;
  target.content = [Node.text(text, [])];
  return true;
}

/** Applies `op`; `false` when an id or anchor it names is missing (a generator bug). */
export function apply(root: Node, op: Op): boolean {
  switch (op.kind) {
    case "Text": {
      const n = findMut(root, op.id);
      return n !== undefined && setText(n, op.text);
    }
    case "Attr": {
      const n = findMut(root, op.id);
      if (n === undefined) return false;
      json.set(n.attrs, op.key, json.clone(op.value));
      return true;
    }
    case "Delete":
      return remove(root, op.id) !== undefined;
    case "Insert":
      return insert(root, op.parent, op.after, op.node.clone());
    case "Move": {
      const n = remove(root, op.id);
      return n !== undefined && insert(root, op.parent, op.after, n);
    }
  }
}

/** Applies `ops` in order and validates the result strictly, so invalid generated edits throw. */
export function edited(doc: Doc, ops: readonly Op[]): Doc {
  const root = doc.root().clone();
  for (const op of ops) {
    if (!apply(root, op)) throw new Error(`op does not apply: ${opsDebug(op)}`);
  }
  const v = nodeToJson(root);
  let out: Doc;
  try {
    out = validate(v);
  } catch (e) {
    throw new Error(`edited doc invalid: ${String(e)}`, { cause: e });
  }
  if (!out.root().eq(root)) throw new Error("validate changed the edited doc");
  return out;
}

function fromValue(v: Json): Node {
  try {
    return nodeFromJson(v);
  } catch {
    return Node.default();
  }
}

export function para(id: string, text: string): Node {
  return fromValue({
    type: "paragraph",
    attrs: { blockId: id, textAlign: null, indent: 0 },
    content: [{ type: "text", text }],
  });
}

/** A new child for a parent of `kind`: an item of the list's kind, else a paragraph. */
export function newChild(kind: string, id: string, text: string): Node {
  const wrap = (item: string, attrs: Json): Node => {
    const n = fromValue({ type: item, attrs });
    n.content.push(para(`${id}p`, text));
    return n;
  };
  switch (kind) {
    case "bulletList":
    case "orderedList":
      return wrap("listItem", { blockId: id });
    case "taskList":
      return wrap("taskItem", { blockId: id, checked: false });
    case "decisionList":
      return fromValue({
        type: "decisionItem",
        attrs: { blockId: id, state: "decided" },
        content: [{ type: "text", text }],
      });
    default:
      return para(id, text);
  }
}
