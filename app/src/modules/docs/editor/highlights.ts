// Inline comment anchors → DocStatic highlights, with Yjs alone: a reader of a live Y.Doc maps its threads without
// the editor chunk. anchors.ts finds the text exactly as the editor does. Positions count characters and inline nodes.
import type * as Y from "yjs";
import { anchorSpans, holdAnchors } from "./anchors";
import type { DocHighlight, InlineThread } from "./types";

/** Highlights for DocStatic's `highlights` prop: one entry per covered textblock, for every thread found (resolved
 * too); a found thread with nothing drawable (no blockId) gets one empty entry, so DocStatic counts it placed. */
export function inlineHighlights(fragment: Y.XmlFragment, threads: readonly InlineThread[]): DocHighlight[] {
  const release = holdAnchors(fragment);
  try {
    return highlightsOf(fragment, threads);
  } finally {
    release();
  }
}

function highlightsOf(fragment: Y.XmlFragment, threads: readonly InlineThread[]): DocHighlight[] {
  const out: DocHighlight[] = [];
  for (const th of threads) {
    const spans = anchorSpans(fragment, th.anchor);
    const at = out.length;
    const entry = (blockId: string, from: number, to: number) => out.push({ blockId, from, to, threadId: th.id, ...(th.resolved ? { resolved: true } : {}) });
    for (const [el, from, to] of spans) {
      const blockId = el.getAttribute("blockId");
      if (typeof blockId === "string" && to > from) entry(blockId, from, to);
    }
    if (spans.length && out.length === at) entry("", 0, 0);
  }
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
