// Shared depth-test helpers: stack bounds, depth counters, and builders for deep Yjs pages.
// Tests cover 10,000-level Yjs, JSON, Markdown, and HTML inputs on a 1 MiB stack.
// Entry points avoid per-level recursion and read, cut, keep, or refuse those inputs.
import { expect } from "bun:test";
import * as Y from "yjs";
import { type Doc, FRAGMENT, MAX_DEPTH, type Node } from "../../index.ts";

/** The Rust tests use a 1 MiB stack. Tokio worker threads use 2 MiB. */
export const STACK = 1 << 20;
/** Levels of the hostile inputs. */
export const DEEP = 10_000;

/**
 * Runs `f` on the test's own stack; JavaScript cannot set a per-call stack size.
 * Recursion per input level raises `RangeError: Maximum call stack size exceeded`.
 */
export function small<T>(f: () => T): T {
  return f();
}

/** Node levels of a tree (doc = 1, text counts), without recursion. */
export function depth(n: Node): number {
  const stack: [Node, number][] = [[n, 1]];
  let max = 0;
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [x, d] = top;
    max = Math.max(max, d);
    for (const c of x.content) stack.push([c, d + 1]);
  }
  return max;
}

export function assertBounded(label: string, doc: Doc): void {
  const d = depth(doc.root());
  expect(d <= MAX_DEPTH, `${label}: a document ${d} levels deep`).toBe(true);
}

/** Yjs levels under the fragment (its children = 1, a text run counts), without recursion. */
export function yjsLevels(frag: Y.XmlFragment): number {
  const stack: [unknown, number][] = frag.toArray().map((c) => [c, 1]);
  let max = 0;
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [c, d] = top;
    max = Math.max(max, d);
    if (c instanceof Y.XmlElement) {
      for (const k of c.toArray()) stack.push([k, d + 1]);
    }
  }
  return max;
}

/** `lvl{i:07}`. */
export function lvl(i: number): string {
  return `lvl${String(i).padStart(7, "0")}`;
}

/**
 * Builds a page with a "top" paragraph and `levels` nested elements cycling through `tags`. Each has a block id.
 * The deepest holds a paragraph with "deep text". Construction is iterative.
 */
export function chain(levels: number, tags: readonly string[]): [Y.Doc, Y.XmlFragment, Y.XmlElement] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  let el: Y.XmlElement | undefined;
  y.transact(() => {
    para(f, "toppara001", "top");
    let e = push(f, tags[0] as string, 0);
    for (let i = 1; i < levels; i++) {
      e = push(e, tags[i % tags.length] as string, i);
    }
    para(e, "deeppara01", "deep text");
    el = e;
  });
  return [y, f, el as unknown as Y.XmlElement];
}

/** Appends an empty `tag` element with block id `lvl{i:07}` to `parent` (inside the caller's transaction). */
export function push(parent: Y.XmlFragment | Y.XmlElement, tag: string, i: number): Y.XmlElement {
  const el = new Y.XmlElement(tag);
  parent.push([el]);
  el.setAttribute("blockId", lvl(i));
  return el;
}

/** Appends a paragraph with block id `id` holding one text run `text`. */
export function para(parent: Y.XmlFragment | Y.XmlElement, id: string, text: string): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  parent.push([p]);
  p.setAttribute("blockId", id);
  p.push([new Y.XmlText(text)]);
  return p;
}

/** `n` arrays nested in each other around a null (built iteratively). */
export function nestedAny(n: number): unknown {
  let a: unknown = null;
  for (let i = 0; i < n; i++) a = [a];
  return a;
}

/** `y.transact().state_vector()`, comparable with `expect(...).toEqual`. */
export function stateVector(y: Y.Doc): Uint8Array {
  return Y.encodeStateVector(y);
}
