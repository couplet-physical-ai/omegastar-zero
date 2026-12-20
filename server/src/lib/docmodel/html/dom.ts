// HTML → the reader's arena. parse5 builds an HTML5 tree with implied end tags, adoption-agency handling, table-text
// relocation and raw text. This code bounds the tree, then copies it into the arena iteratively.
// It removes scripts, styles, svg, form controls and comments, and caps the reader's nesting depth.
import { defaultTreeAdapter, html, parse as parseDocument } from "parse5";
import type { DefaultTreeAdapterMap, DefaultTreeAdapterTypes, TreeAdapter } from "parse5";
import { MAX_HTML_ELEMENTS } from "../limits.ts";
import { SchemaError, SchemaErrorCode } from "../model.ts";
import { Dom, ROOT } from "./arena.ts";
import type { DNode } from "./arena.ts";
import * as tags from "./tags.ts";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

/** Most open elements; deeper elements are unwrapped (their content lands in the deepest one kept). */
export const MAX_OPEN = 160;
/** Input past this is cut. */
const MAX_INPUT = 64 << 20;

/** `html.floor_char_boundary(max)`: the longest prefix of at most `max` UTF-8 bytes that ends on a char boundary. */
function cutUtf8(input: string, max: number): string {
  if (input.length * 3 <= max) return input;
  let bytes = 0;
  let i = 0;
  while (i < input.length) {
    const c = input.codePointAt(i) as number;
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (bytes + n > max) return input.slice(0, i);
    bytes += n;
    i += c >= 0x10000 ? 2 : 1;
  }
  return input;
}

/**
 * Parses `input` into the arena; element 0 is a synthetic root.
 * HTML that needs more than `MAX_HTML_ELEMENTS` elements is refused with `too_large`.
 */
export function parse(input: string): Dom {
  let cut = cutUtf8(input, MAX_INPUT);
  if (cut.charCodeAt(0) === 0xfeff) cut = cut.slice(1);
  return Dom.fromNodes(copy(build(cut)));
}

/** The refusal of HTML past `MAX_HTML_ELEMENTS`, in the shape of the other size limits. */
function tooManyElements(): SchemaError {
  const e = new SchemaError(SchemaErrorCode.TooLarge, "", `the HTML needs more than ${MAX_HTML_ELEMENTS} elements`);
  e.limit = MAX_HTML_ELEMENTS;
  return e;
}

/**
 * Returns parse5's top-level nodes for `input`.
 * The adapter drops comments and forces standards mode, regardless of the doctype.
 * Its tree-building quirk is that `<table>` closes an open `<p>`.
 * Past `MAX_HTML_ELEMENTS` it refuses the input.
 * HTML5 formatting-element reconstruction can create more elements than input tags.
 * The open-element stack is otherwise unbounded.
 */
function build(input: string): readonly ChildNode[] {
  let created = 0;
  const adapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    getDocumentMode: () => html.DOCUMENT_MODE.NO_QUIRKS,
    createElement(tagName, namespaceURI, attrs) {
      created += 1;
      if (created > MAX_HTML_ELEMENTS) throw tooManyElements();
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
    appendChild(parent, node) {
      if (!defaultTreeAdapter.isCommentNode(node)) defaultTreeAdapter.appendChild(parent, node);
    },
  };
  return parseDocument(input, { treeAdapter: adapter }).childNodes;
}

/** One parse5 child list being copied: the arena element its nodes go to and that element's depth. */
interface Frame {
  readonly nodes: readonly ChildNode[];
  at: number;
  readonly parent: number;
  readonly depth: number;
}

/**
 * Copies parse5's tree into the arena. It omits dropped elements and comments.
 * Deep or excess elements are unwrapped.
 * Bare `html`, `head` and `body` elements are unwrapped too. Attributed ones stay because the reader reads their style.
 */
function copy(top: readonly ChildNode[]): DNode[] {
  const out = new Arena();
  const stack: Frame[] = [{ nodes: top, at: 0, parent: ROOT, depth: 0 }];
  for (;;) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;
    const node = frame.nodes[frame.at];
    if (node === undefined) {
      stack.pop();
      continue;
    }
    frame.at += 1;
    if (defaultTreeAdapter.isTextNode(node)) {
      out.text(frame.parent, node.value);
      continue;
    }
    if (!defaultTreeAdapter.isElementNode(node) || dropped(node)) continue;
    const name = node.tagName;
    const isVoid = tags.isVoid(name);
    if (out.full() || (!isVoid && (frame.depth >= MAX_OPEN - 1 || bare(node)))) {
      if (!isVoid) stack.push({ nodes: node.childNodes, at: 0, parent: frame.parent, depth: frame.depth });
      continue;
    }
    const attrs: [string, string][] = node.attrs.map((a) => [a.name, a.value]);
    const id = out.element(frame.parent, name, attrs);
    if (!isVoid) stack.push({ nodes: node.childNodes, at: 0, parent: id, depth: frame.depth + 1 });
  }
  return out.finish();
}

/** Elements a document never shows, with their subtrees: scripts, styles, embedded objects, svg/math, form
 * controls, templates, and the void elements that carry nothing. */
function dropped(el: Element): boolean {
  return tags.isDropped(el.tagName) || tags.isIgnoredVoid(el.tagName);
}

/** The page's `html`, `head` or `body` without attributes (parse5 implies them): only its content counts. */
function bare(el: Element): boolean {
  return el.attrs.length === 0 && (el.tagName === "html" || el.tagName === "head" || el.tagName === "body");
}

/** The arena being filled; adjacent text (split by a dropped element or comment) becomes one node. */
class Arena {
  private readonly nodes: DNode[] = [{ kind: "Element", name: "#root", attrs: [], children: [] }];
  /** The text node still growing (only the newest text node can grow) and its pieces, joined at the end. */
  private growing: { id: number; parts: string[] } | undefined = undefined;

  full(): boolean {
    return this.nodes.length >= MAX_HTML_ELEMENTS;
  }

  element(parent: number, name: string, attrs: [string, string][]): number {
    return this.append(parent, { kind: "Element", name, attrs, children: [] });
  }

  text(parent: number, text: string): void {
    if (text.length === 0) return;
    const p = this.nodes[parent];
    const last = p !== undefined && p.kind === "Element" ? p.children[p.children.length - 1] : undefined;
    if (last !== undefined && this.nodes[last]?.kind === "Text") {
      if (this.growing === undefined || this.growing.id !== last) {
        this.settle();
        this.growing = { id: last, parts: [(this.nodes[last] as { text: string }).text] };
      }
      this.growing.parts.push(text);
      return;
    }
    this.settle();
    const id = this.append(parent, { kind: "Text", text });
    this.growing = { id, parts: [text] };
  }

  finish(): DNode[] {
    this.settle();
    return this.nodes;
  }

  private append(parent: number, node: DNode): number {
    const id = this.nodes.length;
    this.nodes.push(node);
    const p = this.nodes[parent];
    if (p !== undefined && p.kind === "Element") p.children.push(id);
    return id;
  }

  /** Joins the pieces of the growing text node into it. */
  private settle(): void {
    const g = this.growing;
    if (g === undefined) return;
    this.growing = undefined;
    if (g.parts.length > 1) (this.nodes[g.id] as { text: string }).text = g.parts.join("");
  }
}
