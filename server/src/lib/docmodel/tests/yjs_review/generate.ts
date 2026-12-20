// Seeded generator of valid documents: every container nested in every container the schema allows (lists,
// task/decision lists, blockquotes, panels, expands, tables, 2-3 columns), sometimes down to the depth limit.
import type { Json, JsonObject } from "../../json.ts";

export const UUID = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
const WORDS = ["alpha", "beta", "gamma", "délta", "日本", "x😀y", "omega", "Ship", "it", "now", "a b", "zz"] as const;
const CONTAINERS = [
  "bulletList",
  "orderedList",
  "taskList",
  "blockquote",
  "panel",
  "expand",
  "table",
  "decisionList",
  "bulletList",
] as const;
const LEAVES = [
  "paragraph",
  "heading",
  "codeBlock",
  "horizontalRule",
  "image",
  "file",
  "embed",
  "linkCard",
  "toc",
  "childPages",
  "include",
  "mathBlock",
  "diagram",
] as const;

const U64 = (x: bigint): bigint => BigInt.asUintN(64, x);

/** xorshift64*: deterministic, so a failing seed is a regression test. */
export class Rng {
  /** The state (Rust tuple field 0). */
  state: bigint;

  constructor(seed: bigint) {
    this.state = U64(seed * 0x9e37_79b9_7f4a_7c15n) | 1n;
  }

  next(): bigint {
    let x = this.state;
    x ^= U64(x << 13n);
    x ^= x >> 7n;
    x ^= U64(x << 17n);
    this.state = x;
    return U64(x * 0x2545_f491_4f6c_dd1dn);
  }

  below(n: number): number {
    if (n === 0) return 0;
    return Number(this.next() % BigInt(n));
  }

  chance(percent: number): boolean {
    return this.next() % 100n < BigInt(percent);
  }

  pick<T>(xs: readonly T[]): T {
    return xs[this.below(xs.length)] as T;
  }
}

export class Gen {
  rng: Rng;
  private ids = 0;
  private readonly tag: string;
  /** Nesting below the top level, unless a deep spine is drawn. */
  budget = 5;

  constructor(seed: bigint, tag: string) {
    this.rng = new Rng(seed);
    this.tag = tag;
  }

  id(): string {
    this.ids += 1;
    return `${this.tag}${String(this.ids).padStart(7, "0")}x`;
  }

  /** A whole document; one in ten holds a spine of containers down to the depth limit. */
  doc(): Json {
    const n = 1 + this.rng.below(5);
    const blocks: Json[] = [];
    for (let i = 0; i < n; i++) blocks.push(this.top());
    if (this.rng.chance(10)) {
      const at = this.rng.below(blocks.length + 1);
      const bottom = 40 + this.rng.below(7);
      const spine = this.spine(2, bottom);
      blocks.splice(at, 0, spine);
    }
    return { type: "doc", content: blocks };
  }

  private top(): Json {
    return this.rng.chance(12) ? this.columns(2) : this.block(2);
  }

  /** One block at `depth` (doc = 1): a container while nesting budget remains, else a leaf block. */
  block(depth: number): JsonObject {
    if (depth < 2 + this.budget && depth < 44 && this.rng.chance(45)) {
      const kind = this.rng.pick(CONTAINERS);
      return this.container(kind, depth);
    }
    const kind = this.rng.pick(LEAVES);
    return this.leaf(kind, depth);
  }

  /** Nested containers from `depth` down to `bottom`, then a paragraph. */
  private spine(depth: number, bottom: number): JsonObject {
    if (depth >= bottom) return this.para(depth);
    const kind = this.rng.pick(["blockquote", "panel", "expand", "bulletList", "taskList"] as const);
    const inner = this.spine(depth + (kind.endsWith("List") ? 2 : 1), bottom);
    switch (kind) {
      case "bulletList":
      case "taskList": {
        const item = kind === "bulletList" ? "listItem" : "taskItem";
        const p = this.para(depth + 2);
        const li: JsonObject = { type: item, attrs: { blockId: this.id() }, content: [p, inner] };
        return { type: kind, attrs: { blockId: this.id() }, content: [li] };
      }
      default:
        return { type: kind, attrs: { blockId: this.id() }, content: [inner] };
    }
  }

  private blocks(depth: number, max: number): Json[] {
    const n = this.rng.below(max);
    const out: Json[] = [];
    for (let i = 0; i <= n; i++) out.push(this.block(depth));
    return out;
  }

  private times<T>(n: number, f: () => T): T[] {
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(f());
    return out;
  }

  private container(kind: string, depth: number): JsonObject {
    const id = this.id();
    let content: Json[];
    switch (kind) {
      case "bulletList":
      case "orderedList":
        content = this.times(this.rng.below(3) + 1, () => this.item("listItem", depth + 1));
        break;
      case "taskList":
        content = this.times(this.rng.below(2) + 1, () => this.item("taskItem", depth + 1));
        break;
      case "decisionList":
        content = this.times(this.rng.below(2) + 1, () => this.decision(depth + 1));
        break;
      case "table":
        content = this.times(this.rng.below(3) + 1, () => this.row(depth + 1));
        break;
      default:
        content = this.blocks(depth + 1, 3);
    }
    const attrs: JsonObject = { blockId: id };
    if (kind === "panel") attrs.kind = this.rng.pick(["info", "warning", "tip"] as const);
    if (kind === "orderedList" && this.rng.chance(30)) attrs.start = 3;
    return { type: kind, attrs, content };
  }

  private item(kind: string, depth: number): JsonObject {
    const content: Json[] = [this.para(depth + 1)];
    if (this.rng.chance(50)) content.push(...this.blocks(depth + 1, 2));
    const attrs: JsonObject = { blockId: this.id() };
    if (kind === "taskItem") attrs.checked = this.rng.chance(50);
    return { type: kind, attrs, content };
  }

  private decision(depth: number): JsonObject {
    const state = this.rng.pick(["decided", "undecided"] as const);
    const attrs: JsonObject = { blockId: this.id(), state };
    return { type: "decisionItem", attrs, content: this.inline(depth + 1) };
  }

  private row(depth: number): JsonObject {
    const cells = this.times(this.rng.below(3) + 1, (): Json => {
      const kind = this.rng.chance(25) ? "tableHeader" : "tableCell";
      const attrs: JsonObject = {};
      if (this.rng.chance(20)) attrs.background = "green";
      return { type: kind, attrs, content: this.blocks(depth + 2, 2) };
    });
    return { type: "tableRow", content: cells };
  }

  /** `columns` (top level only, like the schema's `layout` group) with 2-3 columns of nested blocks. */
  columns(depth: number): JsonObject {
    const cols = this.times(2 + this.rng.below(2), (): Json => ({ type: "column", content: this.blocks(depth + 2, 3) }));
    return { type: "columns", attrs: { blockId: this.id() }, content: cols };
  }

  para(depth: number): JsonObject {
    const attrs: JsonObject = { blockId: this.id() };
    return { type: "paragraph", attrs, content: this.inline(depth + 1) };
  }

  private leaf(kind: string, depth: number): JsonObject {
    const id = this.id();
    switch (kind) {
      case "paragraph":
        return this.para(depth);
      case "heading": {
        const level = 1 + this.rng.below(6);
        return { type: "heading", attrs: { blockId: id, level }, content: this.inline(depth + 1) };
      }
      case "codeBlock":
      case "mathBlock":
      case "diagram": {
        const text: Json[] = this.rng.chance(70) ? [{ type: "text", text: this.words(3) }] : [];
        return { type: kind, attrs: { blockId: id }, content: text };
      }
      default:
        return { type: kind, attrs: this.leafAttrs(kind, id) };
    }
  }

  private leafAttrs(kind: string, id: string): JsonObject {
    let a: JsonObject;
    switch (kind) {
      case "image":
        a = { src: "https://example.com/a.png", alt: this.words(1), width: 320 };
        break;
      case "file":
        a = { blobId: UUID, name: "spec.pdf", size: this.size() };
        break;
      case "embed":
        a = { url: "https://www.youtube.com/watch?v=x", provider: "youtube" };
        break;
      case "linkCard":
        a = { url: "https://example.com/" };
        break;
      case "toc":
        a = { maxLevel: 4 };
        break;
      case "childPages":
        a = { depth: 2 };
        break;
      case "include":
        a = { pageId: UUID };
        break;
      default:
        a = {};
    }
    a.blockId = id;
    return a;
  }

  /** File sizes up to the largest safe integer (finding 6: never a `BigInt` in Yjs). */
  private size(): number {
    if (this.rng.chance(30)) return 9_007_199_254_740_991;
    return Number(this.rng.next() % 100_000n);
  }

  words(max: number): string {
    const n = 1 + this.rng.below(max);
    return this.times(n, () => this.rng.pick(WORDS)).join(" ");
  }

  /** Inline content at `depth`: marked text runs and every inline atom (atoms carry no marks). */
  inline(_depth: number): Json[] {
    const out: JsonObject[] = [];
    const n = this.rng.below(5);
    for (let i = 0; i < n; i++) {
      const v = this.rng.chance(70) ? this.text() : this.atom();
      const last = out[out.length - 1];
      const joins = last !== undefined && last.type === "text" && v.type === "text";
      if (joins) out.push({ type: "hardBreak" });
      out.push(v);
    }
    return out;
  }

  private text(): JsonObject {
    const text = this.words(3);
    let mark: Json;
    switch (this.rng.below(7)) {
      case 0:
        mark = [{ type: "bold" }];
        break;
      case 1:
        mark = [{ type: "italic" }];
        break;
      case 2:
        mark = [{ type: "code" }];
        break;
      case 3:
        mark = [{ type: "link", attrs: { href: "https://example.com/x" } }];
        break;
      case 4:
        mark = [{ type: "bold" }, { type: "italic" }];
        break;
      default:
        mark = [];
    }
    return { type: "text", text, marks: mark };
  }

  private atom(): JsonObject {
    switch (this.rng.below(8)) {
      case 0:
        return { type: "hardBreak" };
      case 1:
        return { type: "mention", attrs: { email: "ana@example.com", label: "Ana" } };
      case 2:
        return { type: "date", attrs: { date: "2026-11-13" } };
      case 3:
        return { type: "status", attrs: { text: "ok", tone: "success" } };
      case 4:
        return { type: "emoji", attrs: { char: "🚀", name: "rocket" } };
      case 5:
        return { type: "math", attrs: { latex: "x^2" } };
      case 6:
        return { type: "pageLink", attrs: { pageId: UUID } };
      default:
        return { type: "entityLink", attrs: { kind: "po", id: "17", label: "PO 17" } };
    }
  }
}
