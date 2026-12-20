// The parsed page: an arena of elements and text (element 0 is a synthetic root) and a read-only element view.
export const ROOT = 0;

/** One arena node: an element (name, attrs in source order, child ids) or a text run. */
export type DNode =
  | { kind: "Element"; name: string; attrs: [string, string][]; children: number[] }
  | { kind: "Text"; text: string };

const NO_CHILDREN: readonly number[] = Object.freeze([]);

/** `split_ascii_whitespace`: U+0020, U+0009, U+000A, U+000C, U+000D separate. */
function splitAsciiWhitespace(s: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
    if (ws) {
      if (start >= 0) {
        out.push(s.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  if (start >= 0) out.push(s.slice(start));
  return out;
}

/** A view of one element. */
export class El {
  readonly id: number;
  readonly name: string;
  private readonly attrs: readonly [string, string][];

  constructor(id: number, name: string, attrs: readonly [string, string][]) {
    this.id = id;
    this.name = name;
    this.attrs = attrs;
  }

  attr(key: string): string | undefined {
    for (const [k, v] of this.attrs) if (k === key) return v;
    return undefined;
  }

  classes(): string[] {
    return splitAsciiWhitespace(this.attr("class") ?? "");
  }

  hasClass(cls: string): boolean {
    return this.classes().includes(cls);
  }
}

export class Dom {
  private readonly nodes: DNode[];

  private constructor(nodes: DNode[]) {
    this.nodes = nodes;
  }

  static fromNodes(nodes: DNode[]): Dom {
    return new Dom(nodes);
  }

  el(id: number): El | undefined {
    const n = this.nodes[id];
    return n !== undefined && n.kind === "Element" ? new El(id, n.name, n.attrs) : undefined;
  }

  text(id: number): string | undefined {
    const n = this.nodes[id];
    return n !== undefined && n.kind === "Text" ? n.text : undefined;
  }

  children(id: number): readonly number[] {
    const n = this.nodes[id];
    return n !== undefined && n.kind === "Element" ? n.children : NO_CHILDREN;
  }

  /** Child elements in order. */
  childEls(id: number): El[] {
    const out: El[] = [];
    for (const c of this.children(id)) {
      const e = this.el(c);
      if (e !== undefined) out.push(e);
    }
    return out;
  }
}
