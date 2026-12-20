// Stand-ins are known nodes inserted where render reads encounter markers.
// Repair treats them as content, so an unknown-only table cell needs no filler paragraph.
// Swap restores markers after repair.
import { Node } from "../model.ts";
import { CUT, UNKNOWN, UNKNOWN_INLINE } from "./marker.ts";

const BLOCK = "b";
const CUT_TAG = "c";
const INLINE = "i";

/** Whether a read was cut by the budget (Rust `flag!` enum). */
export type ReadKind = "Cut" | "Whole";
export const ReadKind = {
  Cut: "Cut",
  Whole: "Whole",
  /** `From<bool>`: `true` is `Cut`. */
  from(b: boolean): ReadKind {
    return b ? "Cut" : "Whole";
  },
} as const;

/** Markers placed so far, and whether the cut's is one of them. */
class Tally {
  markers = 0;
  cut = false;
}

/** The tokens of one render read. */
export class Standins {
  private constructor(private readonly token: string) {}

  /** A random token per read, so no page content can pass for a stand-in. */
  static fresh(): Standins {
    const simple = crypto.randomUUID().replaceAll("-", "");
    return new Standins(`\u{e000}os-render:${simple}:`);
  }

  /** A paragraph holding one tagged math atom: valid wherever a block is, also first in a list item. */
  block(cut: ReadKind): Node {
    const atom = this.atom(cut === ReadKind.Cut ? CUT_TAG : BLOCK);
    return Node.element("paragraph", {}, [atom]);
  }

  /** A tagged math atom, for an unknown element inside a textblock. */
  inline(): Node {
    return this.atom(INLINE);
  }

  private atom(tag: string): Node {
    return Node.element("math", { latex: `${this.token}${tag}` }, []);
  }

  /** The tag of a stand-in atom. */
  private tag(n: Node): string | undefined {
    if (n.type !== "math") return undefined;
    const latex = n.attrStr("latex");
    if (latex === undefined || !latex.startsWith(this.token)) return undefined;
    const rest = Array.from(latex.slice(this.token.length));
    return rest.length === 1 ? rest[0] : undefined;
  }

  /** The tag of a block stand-in (a paragraph holding only a block-tagged atom). */
  private blockTag(n: Node): string | undefined {
    const atom = n.content[0];
    if (n.type !== "paragraph" || n.content.length !== 1 || atom === undefined) return undefined;
    const t = this.tag(atom);
    return t !== INLINE ? t : undefined;
  }

  isStandin(n: Node): boolean {
    return this.tag(n) !== undefined || this.blockTag(n) !== undefined;
  }

  /**
   * Replaces every stand-in in `root` by its marker; returns the tree and how many markers it holds. A `cut` read
   * whose stand-in found no place (it stood where repair could not keep it) ends the page with the marker. `root`
   * is consumed (edited in place).
   */
  swap(root: Node, cut: ReadKind): [Node, number] {
    const tally = new Tally();
    this.swapKids(root, tally);
    if (cut === ReadKind.Cut && !tally.cut) {
      root.content.push(Node.element(CUT, {}, []));
      tally.markers += 1;
    }
    return [root, tally.markers];
  }

  private swapKids(n: Node, tally: Tally): void {
    const out: Node[] = [];
    for (const k of n.content) {
      const s = this.swapOne(k, tally);
      if (s !== undefined) out.push(s);
    }
    n.content = out;
  }

  /** One node becomes a marker, keeps its children swapped, or is omitted when repair cannot keep its block tag. */
  private swapOne(n: Node, tally: Tally): Node | undefined {
    const bt = this.blockTag(n);
    let kind: string;
    if (bt === CUT_TAG) {
      kind = CUT;
    } else if (bt !== undefined) {
      kind = UNKNOWN;
    } else {
      const t = this.tag(n);
      if (t === INLINE) {
        kind = UNKNOWN_INLINE;
      } else if (t !== undefined) {
        return undefined;
      } else {
        this.swapKids(n, tally);
        return n;
      }
    }
    tally.markers += 1;
    tally.cut ||= kind === CUT;
    return Node.element(kind, {}, []);
  }
}
