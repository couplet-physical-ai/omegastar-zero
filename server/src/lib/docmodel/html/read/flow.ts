// Collects blocks and the inline run between them; runs become textblocks with browser-like whitespace rules.
import { Node } from "../../model.ts";
import type { Mark } from "../../model.ts";
import { isAsciiWhitespace } from "../../rs.ts";

export type Item = { kind: "Text"; text: string; marks: Mark[]; keep: boolean } | { kind: "Node"; node: Node };

/** Whether whitespace is kept as written or folds like a browser's. */
export type Whitespace = "Keep" | "Collapse";
export const Whitespace = {
  Keep: "Keep",
  Collapse: "Collapse",
  /** `From<bool>`: `true` is `Keep`. */
  from(b: boolean): Whitespace {
    return b ? "Keep" : "Collapse";
  },
} as const;

export class Flow {
  /** The textblock an inline run is wrapped in. */
  private readonly template: Node;
  /** The flow belongs to a real `<p>`/`<hN>`: it yields at least one textblock, whitespace-only runs included. */
  private readonly explicit: boolean;
  blocks: Node[];
  private run: Item[];

  private constructor(template: Node, explicit: boolean) {
    this.template = template;
    this.explicit = explicit;
    this.blocks = [];
    this.run = [];
  }

  static container(): Flow {
    return new Flow(Node.element("paragraph", {}, []), false);
  }

  static textblock(template: Node): Flow {
    return new Flow(template, true);
  }

  /** Adds text; collapsible whitespace (`keep == Collapse`) folds like a browser's. */
  text(raw: string, marks: readonly Mark[], keep: Whitespace): void {
    if (keep === "Keep") {
      this.run.push({ kind: "Text", text: raw, marks: marks.map((m) => m.clone()), keep: true });
      return;
    }
    let text = collapse(raw);
    if (text.startsWith(" ") && this.atLineStart()) text = text.slice(1);
    if (text.length > 0) {
      this.run.push({ kind: "Text", text, marks: marks.map((m) => m.clone()), keep: false });
    }
  }

  inline(node: Node): void {
    this.run.push({ kind: "Node", node });
  }

  block(node: Node): void {
    this.flush();
    this.blocks.push(node);
  }

  extend(nodes: Node[]): void {
    this.flush();
    for (const n of nodes) this.blocks.push(n);
  }

  /** Ends the inline run: it becomes one textblock unless it is empty (or blank outside a real textblock). */
  flush(): void {
    const run = this.run;
    this.run = [];
    trimEnd(run);
    const last = run[run.length - 1];
    if (last !== undefined && last.kind === "Node" && last.node.type === "hardBreak") run.pop();
    if (run.length === 0 || (!this.explicit && isBlank(run))) return;
    const block = this.template.clone();
    const content: Node[] = [];
    for (const item of run) {
      const n = intoNode(item);
      if (n !== undefined) content.push(n);
    }
    block.content = content;
    this.blocks.push(block);
  }

  finish(): Node[] {
    this.flush();
    if (this.explicit && this.blocks.length === 0) this.blocks.push(this.template);
    return this.blocks;
  }

  private atLineStart(): boolean {
    const last = this.run[this.run.length - 1];
    if (last === undefined) return true;
    if (last.kind === "Node") return last.node.type === "hardBreak";
    return last.text.length > 0 && isAsciiWhitespace(last.text.charCodeAt(last.text.length - 1));
  }
}

function intoNode(item: Item): Node | undefined {
  if (item.kind === "Node") return item.node;
  return item.text.length > 0 ? Node.text(item.text, item.marks) : undefined;
}

/** Runs of HTML whitespace (space, tab, LF, CR, FF) become one space; NBSP and other spaces stay. */
export function collapse(raw: string): string {
  const out: string[] = [];
  let space = false;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (isAsciiWhitespace(raw.charCodeAt(i))) {
      if (!space) {
        if (i > start) out.push(raw.slice(start, i));
        space = true;
      }
      continue;
    }
    if (space) {
      out.push(" ");
      space = false;
      start = i;
    }
  }
  if (space) out.push(" ");
  else if (start < raw.length) out.push(raw.slice(start));
  return out.join("");
}

function trimEnd(run: Item[]): void {
  for (;;) {
    const last = run[run.length - 1];
    if (last === undefined || last.kind !== "Text" || last.keep) return;
    let end = last.text.length;
    while (end > 0 && isAsciiWhitespace(last.text.charCodeAt(end - 1))) end--;
    last.text = last.text.slice(0, end);
    if (last.text.length > 0) return;
    run.pop();
  }
}

function isBlank(run: readonly Item[]): boolean {
  for (const i of run) {
    if (i.kind !== "Text") return false;
    for (let k = 0; k < i.text.length; k++) if (!isAsciiWhitespace(i.text.charCodeAt(k))) return false;
  }
  return true;
}
