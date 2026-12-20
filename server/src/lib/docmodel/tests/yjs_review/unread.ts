// Writes never delete, move, or rewrite unread elements, at any depth.
// Only deleting a block by id can remove an unread element it holds.
import * as Y from "yjs";
import {
  type BlockOp,
  type Doc,
  HtmlOpts,
  MarkdownOpts,
  type PageRead,
  SchemaError,
  applyToDoc,
  fromHtmlOnto,
  fromMarkdownOnto,
  readFull,
  toHtml,
  toMarkdownWith,
  validate,
} from "../../index.ts";
import { Rng } from "./generate.ts";
import { apply, items, itemOf, showOps, start, write } from "./harness.ts";
import { CaseError, attempt, attrString, bytesEq, elements, replaceFirst, showRes, stateVector, tagged } from "./mod.ts";
import { afterWrite } from "./oracle.ts";
import { randomOps } from "./opsgen.ts";

export const EDITS = 4;

/** One injected element: its Yjs item, its content as a string, and the ids of the blocks holding it. */
export class Planted {
  constructor(
    public item: string,
    public text: string,
    public holders: string[],
  ) {}
}

const BLOCK_HOSTS = [
  "blockquote",
  "panel",
  "expand",
  "column",
  "listItem",
  "taskItem",
  "tableCell",
  "tableHeader",
  "bulletList",
  "columns",
];
export const TEXT_HOSTS = ["paragraph", "heading", "decisionItem", "codeBlock", "mathBlock"];

/** A generated page with 1-4 planted unread elements, and its read. */
export class Page {
  constructor(
    public y: Y.Doc,
    public f: Y.XmlFragment,
    public planted: Planted[],
    public read: PageRead,
    public known: Set<string>,
  ) {}

  /** Ids of every block holding a planted element. */
  holders(): Set<string> {
    const out = new Set<string>();
    for (const p of this.planted) for (const h of p.holders) out.add(h);
    return out;
  }
}

export function page(seed: bigint, salt: bigint): Page {
  const [y, f] = start(seed);
  const planted = plant(y, f, new Rng(seed ^ salt));
  const known = new Set(items(f).keys());
  const read = readFull(f);
  try {
    validate(read.doc.toJson());
  } catch (e) {
    if (e instanceof SchemaError) throw new CaseError(`seed ${seed}: read with unread content: ${e}`);
    throw e;
  }
  return new Page(y, f, planted, read, known);
}

export function run(seed: bigint, edit: number): void {
  const pg = page(seed, 0xdeadn);
  const rng = new Rng(seed ^ 0xbeefn);
  const tag = `seed ${seed} edit ${edit}`;
  const ops = randomOps(pg.read.doc, rng);
  let next: Doc;
  switch (edit) {
    case 0:
      tagged(tag, () => opsCase(pg, ops, false));
      return;
    case 1: {
      const r = attempt(() => applyToDoc(pg.read.doc, new Map(), ops));
      next = r.ok ? r.value[0] : pg.read.doc.clone();
      break;
    }
    case 2:
      next = fromMarkdownOnto(pg.read.doc, touch(md(pg.read.doc)));
      break;
    default:
      next = fromHtmlOnto(pg.read.doc, touch(toHtml(pg.read.doc, HtmlOpts.default())));
  }
  write(pg.f, next);
  tagged(tag, () => afterWrite(pg, next, new Set()));
}

export function md(d: Doc): string {
  return toMarkdownWith(d, { ...MarkdownOpts.default(), blockIds: true });
}

/**
 * Runs `ops` through `apply_ops` and the model. A refusal writes nothing, and `unread_content` names a holder;
 * `mustRefuse`: the batch drops, retypes or moves a holder, so a batch the model takes must be refused.
 */
export function opsCase(pg: Page, ops: readonly BlockOp[], mustRefuse: boolean): void {
  const sv = stateVector(pg.y);
  const model = attempt(() => applyToDoc(pg.read.doc, pg.read.aliases, ops));
  const applied = attempt(() => apply(pg.f, ops));
  const unchanged = bytesEq(stateVector(pg.y), sv);
  if (model.ok && applied.ok && mustRefuse) {
    throw new CaseError(`ops ${showOps(ops)} drop, retype or move a holder and were applied`);
  }
  if (model.ok && applied.ok) {
    afterWrite(pg, model.value[0], deletedBy(ops));
    return;
  }
  if (!applied.ok) {
    const v = applied.err.variant;
    if (v.code === "unread_content" && unchanged && pg.holders().has(v.blockId)) {
      checkPlanted(pg, new Set());
      return;
    }
    if ((v.code === "block_not_editable" || !model.ok) && unchanged) return;
  }
  const m = showRes(model, ([d, a]) => `(${JSON.stringify(d.toJson())}, ${JSON.stringify(a)})`);
  const r = showRes(applied, (a) => JSON.stringify(a));
  throw new CaseError(`ops ${showOps(ops)}: model ${m} vs apply_ops ${r}`);
}

function deletedBy(ops: readonly BlockOp[]): Set<string> {
  const out = new Set<string>();
  for (const o of ops) if (o.op === "delete") out.add(o.block_id);
  return out;
}

function touch(src: string): string {
  const w = ["alpha", "beta", "gamma", "omega"].find((x) => src.includes(x));
  return w === undefined ? src : replaceFirst(src, w, "edited");
}

/** Puts 1-4 unread elements under random hosts (block containers or textblocks) at random child positions. */
function plant(y: Y.Doc, f: Y.XmlFragment, rng: Rng): Planted[] {
  const hosts: [Y.XmlElement, string[]][] = [];
  collectHosts(f, [], hosts);
  const out: Planted[] = [];
  y.transact(() => {
    const count = rng.below(4);
    for (let n = 0; n <= count; n++) {
      const top = hosts.length === 0 || rng.chance(25);
      let el: Y.XmlElement;
      let holders: string[];
      if (top) {
        [el, holders] = plantBlock(f, rng, n);
      } else {
        const [host, hs] = hosts[rng.below(hosts.length)] as [Y.XmlElement, string[]];
        el = TEXT_HOSTS.includes(host.nodeName) ? plantInline(host, rng) : plantBlock(host, rng, n)[0];
        holders = [...hs];
      }
      out.push(new Planted(itemOf(el), el.toString(), holders));
    }
  });
  return out;
}

function plantBlock(host: Y.XmlFragment | Y.XmlElement, rng: Rng, n: number): [Y.XmlElement, string[]] {
  const at = rng.below(host.length + 1);
  const unknown = rng.chance(50);
  const el = new Y.XmlElement(unknown ? "futureBlock" : "linkCard");
  host.insert(at, [el]);
  el.setAttribute("blockId", `${unknown ? "fut" : "lcb"}${String(n).padStart(6, "0")}`);
  return [el, []];
}

function plantInline(host: Y.XmlElement, rng: Rng): Y.XmlElement {
  const at = rng.below(host.length + 1);
  const unknown = rng.chance(50);
  const el = new Y.XmlElement(unknown ? "futureChip" : "entityLink");
  host.insert(at, [el]);
  el.setAttribute("label", "@Zed");
  return el;
}

function collectHosts(parent: Y.XmlFragment | Y.XmlElement, holders: string[], out: [Y.XmlElement, string[]][]): void {
  for (const e of elements(parent)) {
    const mine = [...holders];
    const id = attrString(e, "blockId");
    if (id !== undefined) mine.push(id);
    const tag = e.nodeName;
    if (BLOCK_HOSTS.includes(tag) || TEXT_HOSTS.includes(tag)) out.push([e, [...mine]]);
    collectHosts(e, mine, out);
  }
}

/** Every planted element is alive and unchanged, unless a block holding it was deleted by id. */
export function checkPlanted(pg: Page, deleted: ReadonlySet<string>): void {
  const live = new Map<string, string>();
  liveItems(pg.f, live);
  for (const p of pg.planted) {
    const excused = p.holders.some((h) => deleted.has(h));
    const text = live.get(p.item);
    if (text !== undefined && text === p.text) continue;
    if (excused) continue;
    if (text !== undefined) {
      throw new CaseError(`unread element ${p.item} rewritten: ${JSON.stringify(p.text)} -> ${JSON.stringify(text)}`);
    }
    throw new CaseError(`unread element ${p.item} (${JSON.stringify(p.text)}, in ${JSON.stringify(p.holders)}) was deleted`);
  }
}

function liveItems(parent: Y.XmlFragment | Y.XmlElement, out: Map<string, string>): void {
  for (const e of elements(parent)) {
    out.set(itemOf(e), e.toString());
    liveItems(e, out);
  }
}
