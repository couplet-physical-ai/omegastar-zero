// Markdown and HTML write-backs preserve blocks the agent left unchanged.
// Within edited blocks, unchanged content remains stored as-is.
import { HtmlOpts, parseRaw as htmlParseRaw, toHtml } from "../html/mod.ts";
import { IdFiller } from "../ids.ts";
import * as json from "../json.ts";
import { chunks, fit, MarkdownOpts, parseRaw, parseSpans } from "../markdown/mod.ts";
import { Doc, Node } from "../model.ts";
import { repairChildrenAt } from "../repair.ts";
import { schema } from "../schema.ts";
import * as canon from "./canon.ts";
import { Index, marksEq } from "./index.ts";
import { Pairing } from "./pair.ts";
import { Build, plan } from "./plan.ts";

/**
 * `fromMarkdown`, keeping every block of `current` that the markdown leaves unchanged (see the module rules).
 * Use it for markdown write-backs of an existing page (PUT content, MCP page writes).
 */
export function fromMarkdownOnto(current: Doc, markdown: string): Doc {
  const cs = chunks(current, { ...MarkdownOpts.default(), blockIds: true });
  const [next, spans] = parseSpans(markdown);
  const same = canon.sameSource(current, cs, next, spans ?? [], markdown);
  const read: (Node | undefined)[] = cs.map((c: string, i: number) => (same[i] === undefined ? parseRaw(c) : undefined));
  const blocks: (Node | undefined)[] = same.map((s, i) => {
    if (s !== undefined) return next.content[s];
    const r = read[i];
    return r === undefined ? undefined : canon.single(r);
  });
  return merge(Index.withBlocks(current.root(), blocks), next, current);
}

/**
 * `fromHtml`, keeping every block of `current` that the HTML leaves unchanged (`data-block-id`), as
 * `fromMarkdownOnto` does for markdown. Use it for HTML write-backs of an existing page.
 */
export function fromHtmlOnto(current: Doc, html: string): Doc {
  const c = htmlParseRaw(toHtml(current, HtmlOpts.default()));
  return merge(new Index(current.root(), c), htmlParseRaw(html), current);
}

/**
 * Replaces unchanged subtrees in `next` with their originals from `old`.
 * Equality uses the matching subtree from `readBack`, the format's read of `old`.
 */
export function keepUnchanged(old: Doc, readBack: Doc, next: Doc): Doc {
  return merge(new Index(old.root(), readBack.root()), next.root(), old);
}

/**
 * Blocks copied from `current` remain valid as stored. Repair other blocks, then fill ids page-wide.
 * New ids are random, unique on the page, and avoid every id held by `current`, including deleted blocks.
 */
function merge(ix: Index, next: Node, current: Doc): Doc {
  const pairing = new Pairing(ix);
  const p = plan(pairing, next);
  let content: Node[] = [];
  for (const [block, kept] of new Build(pairing, p).doc(next)) {
    if (kept) content.push(block);
    else content.push(...repairChildrenAt("doc", [block], 2));
  }
  if (content.length === 0) content = repairChildrenAt("doc", content, 2);
  const root = Node.element("doc", {}, content);
  const ids = IdFiller.default();
  ids.avoid = allIds(current.root());
  ids.fill(schema(), root);
  const out = fit(new Doc(root));
  return sameButIds(out.root(), current.root()) ? current.clone() : out;
}

/** `a` equals `b` but for block ids: such a write is a no-op (rules.md), every stored id stays. */
function sameButIds(a: Node, b: Node): boolean {
  const stack: [Node, Node][] = [[a, b]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [x, y] = top;
    const same = x.type === y.type && x.text === y.text && marksEq(x.marks, y.marks) && attrsButIdEq(x, y);
    if (!same || x.content.length !== y.content.length) return false;
    for (let i = 0; i < x.content.length; i++) stack.push([x.content[i] as Node, y.content[i] as Node]);
  }
  return true;
}

/** Every block id in `root`, iteratively. */
function allIds(root: Node): Set<string> {
  const out = new Set<string>();
  const stack: Node[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined) out.add(id);
    for (const c of n.content) stack.push(c);
  }
  return out;
}

/** `attrs_but_id(x) == attrs_but_id(y)`: the attrs other than `blockId` are equal. */
function attrsButIdEq(x: Node, y: Node): boolean {
  const kx = json.keys(x.attrs).filter((k) => k !== "blockId");
  const ky = json.keys(y.attrs).filter((k) => k !== "blockId");
  if (kx.length !== ky.length) return false;
  for (let i = 0; i < kx.length; i++) {
    const k = kx[i] as string;
    if (k !== ky[i] || !json.eq(json.get(x.attrs, k), json.get(y.attrs, k))) return false;
  }
  return true;
}
