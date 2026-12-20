// Rebase inventories document blocks. Containers have id-bearing children; tables and column layouts are leaves.
// It also records fields the generator needs for valid edits.
import type { Doc, JsonObject, Node } from "../../index.ts";
import * as json from "../../json.ts";

export const TEXT: readonly string[] = ["paragraph", "heading", "decisionItem", "codeBlock", "mathBlock", "diagram"];
const FLOW: readonly string[] = ["doc", "blockquote", "panel", "expand", "listItem", "taskItem"];
const LISTS: readonly string[] = ["bulletList", "orderedList", "taskList", "decisionList"];

export class Block {
  constructor(
    /** `""` for the page. */
    public id: string,
    public kind: string,
    public attrs: JsonObject,
    public parent: string | undefined,
    public siblings: number,
    public kids: string[],
    /** Its id and every id below it. */
    public subtree: string[],
    /** Ids inside a leaf (a table's cell paragraphs). */
    public inner: string[],
    public removable: boolean,
    /** A block in flow content (not an item's first paragraph): it may move to another flow parent. */
    public flow: boolean,
    public holdsFlow: boolean,
    public isItem: boolean,
    public listItem: string | undefined,
    /** A paragraph somewhere below (a table's text edit sets the first one). */
    public hasPara: boolean,
  ) {}

  parentKey(): string {
    return this.parent ?? "";
  }

  key(): string | undefined {
    return this.id !== "" ? this.id : undefined;
  }

  clone(): Block {
    return new Block(
      this.id,
      this.kind,
      json.clone(this.attrs),
      this.parent,
      this.siblings,
      [...this.kids],
      [...this.subtree],
      [...this.inner],
      this.removable,
      this.flow,
      this.holdsFlow,
      this.isItem,
      this.listItem,
      this.hasPara,
    );
  }
}

export function isContainer(n: Node): boolean {
  return n.content.length > 0 && n.content.every((c) => c.blockId() !== undefined);
}

function idsBelow(n: Node, out: string[]): void {
  for (const c of n.content) {
    const id = c.blockId();
    if (id !== undefined) out.push(id);
    idsBelow(c, out);
  }
}

export class Inventory {
  blocks: Block[] = [];
  parents: Block[] = [];

  /** `Inventory::new(doc)`; without a document, `Inventory::default()`. */
  constructor(doc?: Doc) {
    if (doc !== undefined) this.add(doc.root(), undefined, 0, 1);
  }

  private add(n: Node, parent: Node | undefined, pos: number, siblings: number): void {
    const b = block(n, parent, pos, siblings);
    const container = parent === undefined || isContainer(n);
    if (container) {
      b.kids = n.content.flatMap((c) => {
        const id = c.blockId();
        return id === undefined ? [] : [id];
      });
    } else {
      idsBelow(n, b.inner);
    }
    idsBelow(n, b.subtree);
    b.subtree.push(b.id);
    if (container) this.parents.push(b.clone());
    if (parent !== undefined) this.blocks.push(b);
    if (container) {
      n.content.forEach((c, i) => this.add(c, n, i, n.content.length));
    }
  }

  get(id: string): Block | undefined {
    return this.blocks.find((b) => b.id === id);
  }
}

function containsPara(n: Node): boolean {
  return n.content.some((c) => c.type === "paragraph" || containsPara(c));
}

function block(n: Node, parent: Node | undefined, pos: number, siblings: number): Block {
  const pkind = parent?.type ?? "";
  const inFlow = FLOW.includes(pkind);
  const itemFirst = (pkind === "listItem" || pkind === "taskItem") && pos === 0;
  const itemKind =
    n.type === "bulletList" || n.type === "orderedList"
      ? "listItem"
      : n.type === "taskList"
        ? "taskItem"
        : n.type === "decisionList"
          ? "decisionItem"
          : undefined;
  return new Block(
    n.blockId() ?? "",
    n.type,
    json.clone(n.attrs),
    parent?.blockId(),
    siblings,
    [],
    [],
    [],
    (inFlow && !itemFirst) || LISTS.includes(pkind),
    inFlow && !itemFirst,
    parent === undefined || FLOW.includes(n.type),
    n.type === "listItem" || n.type === "taskItem",
    itemKind,
    containsPara(n),
  );
}
