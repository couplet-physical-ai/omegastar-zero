// The page limits (`MAX_NODES`, `MAX_TEXT`) as one budget spent in read order. `writeY` resumes each container's
// read from the state the page read reached there, so it stops at the same element as `readY`.
import * as json from "../json.ts";
import type { JsonObject } from "../json.ts";
import { Node } from "../model.ts";
import { normalizeNode } from "../repair.ts";
import { utf8Len } from "../rs.ts";
import { schema } from "../schema.ts";
import { MAX_NODES, MAX_TEXT } from "../limits.ts";
import { unreadableReason } from "./damage.ts";

/**
 * Nodes and text bytes read so far, the node limit (the root aside), and whether the read stopped there.
 * A Rust `Copy` value: `clone()` it wherever Rust copies it, since `take` changes it in place.
 */
export class Budget {
  constructor(
    /** Nodes taken so far (crate-private in Rust). */
    public nodes: number,
    /** Text bytes taken so far (crate-private in Rust). */
    public text: number,
    /** The node limit (crate-private in Rust). */
    public limit: number,
    public cut: boolean,
  ) {}

  static page(limit: number): Budget {
    return new Budget(0, 0, limit, false);
  }

  /** A budget nothing fits in: a read from it keeps every child as it is. */
  static spent(): Budget {
    return new Budget(0, 0, 0, true);
  }

  /** A copy (Rust copies the value). */
  clone(): Budget {
    return new Budget(this.nodes, this.text, this.limit, this.cut);
  }

  /** Takes `nodes` nodes and `text` bytes when they fit; otherwise the read stops here for good. */
  take(nodes: number, text: number): boolean {
    const n = this.nodes + nodes;
    const t = this.text + text;
    this.cut = this.cut || n > this.limit || t > MAX_TEXT;
    if (!this.cut) {
      this.nodes = n;
      this.text = t;
    }
    return !this.cut;
  }

  used(): number {
    return this.nodes;
  }
}

/**
 * Reads with lower node limits until the read repairs to at most `MAX_NODES` nodes (`read` returns its result,
 * that size and the nodes it took). Only fillers for damaged content need a second pass.
 */
export function settle<R>(read: (start: Budget) => [R, number, number]): R {
  let limit = MAX_NODES - 1;
  let round = 0;
  for (;;) {
    const [out, readSize, used] = read(Budget.page(limit));
    const lower = lowerLimit(used, readSize, round);
    if (lower === undefined) return out;
    limit = lower;
    round += 1;
  }
}

/**
 * Scale the limit down by how far read size `nodes` overshot.
 * After a few rounds, halve `used`; the result stays below `used`.
 */
function lowerLimit(used: number, nodes: number, round: number): number | undefined {
  if (nodes <= MAX_NODES || used === 0) return undefined;
  const lower = round < 8 ? Math.floor((used * MAX_NODES) / nodes) : Math.floor(used / 2);
  return Math.min(lower, used - 1);
}

/** How many nodes `nodes` hold, descendants included. */
export function size(nodes: readonly Node[]): number {
  const stack: Node[] = [...nodes];
  let n = 0;
  for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
    n += 1;
    for (const c of x.content) stack.push(c);
  }
  return n;
}

/** What an element sits in (Rust `flag!` enum). */
export type Inside = "Code" | "Prose";
export const Inside = {
  Code: "Code",
  Prose: "Prose",
  /** `From<bool>`: `true` is `Code`. */
  from(b: boolean): Inside {
    return b ? "Code" : "Prose";
  },
} as const;

/**
 * Text an element adds by itself: a hard break in code reads as "\n", an inline atom missing a required attr
 * as its text (`repair`'s fallback).
 */
export function ownText(kind: string, attrs: JsonObject, inCode: Inside, depth: number): number {
  if (kind === "hardBreak") return inCode === Inside.Code ? 1 : 0;
  const inline = schema().node(kind)?.[1].inline === true;
  if (!inline || unreadableReason(kind, attrs) === undefined) return 0;
  const atom = Node.element(kind, json.clone(attrs), []);
  let bytes = 0;
  for (const n of normalizeNode(atom, depth)) if (n.text !== undefined) bytes += utf8Len(n.text);
  return bytes;
}

/**
 * A block cut through is left out whole if it is a textblock, since textblocks are never shown partially.
 * Containers are also omitted when the read would need fillers.
 */
export function cutShort(kind: string, content: Iterable<Node>): boolean {
  const s = schema();
  const found = s.node(kind);
  if (found === undefined) return true;
  const spec = found[1];
  if (spec.code || spec.inlineContent(s)) return true;
  const expr = spec.content;
  if (expr === undefined) return false;
  const types: number[] = [];
  for (const c of content) {
    const t = s.node(c.type);
    if (t !== undefined) types.push(t[0]);
  }
  return !expr.matches(types);
}
