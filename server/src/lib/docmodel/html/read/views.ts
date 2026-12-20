// `DocStatic` node views whose content sits in a known child: code (`div.os-code > pre`), math and diagram
// sources (`pre.os-source`), and the view classes that name a node type.
import type { El } from "../arena.ts";
import * as json from "../../json.ts";
import { Node } from "../../model.ts";
import * as blocks from "./blocks.ts";
import { find, findBy } from "./blocks.ts";
import type { Flow } from "./flow.ts";
import { block } from "./mod.ts";
import type { Ctx, Reader } from "./mod.ts";
import { dataAttrs, kind as ownKind } from "./own.ts";

/** View element class → node type (`os-decision` is read by its list, `os-columns` carry a `data-type`). */
const CLASSES: readonly (readonly [string, string])[] = [
  ["os-panel", "panel"],
  ["os-expand", "expand"],
  ["os-code", "codeBlock"],
  ["os-mathblock", "mathBlock"],
  ["os-diagram", "diagram"],
  ["os-image", "image"],
  ["os-file", "file"],
  ["os-embed", "embed"],
  ["os-linkcard", "linkCard"],
  ["os-toc", "toc"],
  ["os-children", "childPages"],
  ["os-include", "include"],
  ["os-pagelink", "pageLink"],
  ["os-entitylink", "entityLink"],
  ["os-mention", "mention"],
  ["os-date", "date"],
  ["os-status", "status"],
  ["os-emoji", "emoji"],
  ["os-math", "math"],
  ["tableWrapper", "table"],
];

/** View chrome: headers, placeholders, rendered output and controls that repeat or decorate the content. */
const DECORATION: readonly string[] = [
  "os-panel-head",
  "os-expand-head",
  "os-code-head",
  "os-include-head",
  "os-mathblock-out",
  "os-diagram-out",
  "os-placeholder",
  "os-file-action",
  "os-code-lines",
];

export function kind(el: El): string | undefined {
  for (const c of el.classes()) {
    for (const [k, n] of CLASSES) if (k === c) return n;
  }
  return undefined;
}

export function isDecoration(el: El): boolean {
  return el.classes().some((c) => DECORATION.includes(c));
}

/** `div.os-code[data-language][data-block-id]` (+ `is-wrap`, `has-lines`) around `pre > code`; the title is shown
 * only when a `span.os-code-lang` follows it (else that span holds the language label). */
export function code(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const pre = find(r.dom, el.id, "pre");
  if (pre === undefined) {
    block(r, el, ctx, flow);
    return;
  }
  const attrs = dataAttrs(el, "codeBlock");
  for (const [cls, key] of [
    ["is-wrap", "wrap"],
    ["has-lines", "lineNumbers"],
  ] as const) {
    if (el.hasClass(cls)) json.set(attrs, key, true);
  }
  const shown =
    findBy(r.dom, el.id, (e) => e.hasClass("os-code-lang")) !== undefined
      ? classEl(r, el, "os-code-title")
      : undefined;
  if (shown !== undefined && !json.has(attrs, "title")) {
    const text = r.rawText(shown.id);
    json.set(attrs, "title", text);
  }
  blocks.codeBlock(r, pre, attrs, flow);
}

function classEl(r: Reader, el: El, cls: string): El | undefined {
  return findBy(r.dom, el.id, (e) => e.hasClass(cls));
}

/** `mathBlock` / `diagram`: the text of `pre.os-source` (`DocStatic`) or of the element itself (`pre[data-type]`). */
export function source(r: Reader, el: El, _ctx: Ctx, flow: Flow): void {
  const k = ownKind(el);
  if (k === undefined) return;
  const src = r.dom.childEls(el.id).find((c) => c.hasClass("os-source")) ?? el;
  const text = r.rawText(src.id);
  const content = text.length === 0 ? [] : [Node.text(text, [])];
  const node = r.node(k, dataAttrs(el, k), content);
  flow.block(node);
}
