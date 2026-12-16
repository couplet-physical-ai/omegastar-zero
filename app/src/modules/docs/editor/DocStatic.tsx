// First paint: a static render of content_json with the same DOM and CSS as the live editor (no Tiptap).
import { memo, useEffect, useMemo, useRef, type MouseEvent } from "react";
import { MAX_DEPTH, renderBlocks, type HlIndex, type JNode, type RenderOpts } from "./static/render";
import { nodeAttrs } from "../schema/check";
import { staticKit, ViewKitContext } from "./views/kit";
import { reserveFor } from "./views/reserve";
import { widthClass } from "./dom";
import type { DocHighlight, DocStaticProps, OutlineItem } from "./types";
import "./styles/doc.css";
import "./styles/tableLimits.css";
import { addPrintStyles } from "./styles/printLink";

addPrintStyles();

const EMPTY: JNode = { type: "doc", content: [{ type: "paragraph" }] };

export function asDoc(doc: unknown): JNode {
  if (!doc || typeof doc !== "object" || (doc as JNode).type !== "doc" || !Array.isArray((doc as JNode).content) || !(doc as JNode).content!.length) return EMPTY;
  return doc as JNode;
}

export function staticOutline(doc: JNode): OutlineItem[] {
  const out: OutlineItem[] = [];
  const walk = (n: JNode, depth: number) => {
    if (n?.type === "heading") {
      const a = nodeAttrs("heading", n.attrs);
      if (typeof a.blockId === "string") out.push({ id: a.blockId, level: a.level as number, text: (n.content ?? []).map((c) => (typeof c?.text === "string" ? c.text : "")).join("") });
      return;
    }
    if (depth < MAX_DEPTH) for (const c of n?.content ?? []) walk(c, depth + 1);
  };
  walk(doc, 0);
  return out;
}

function pick(doc: JNode, blockId: string | null): JNode {
  if (!blockId) return doc;
  const hit = (doc.content ?? []).find((b) => b.attrs?.blockId === blockId);
  return hit ? { type: "doc", content: [hit] } : doc;
}

const sameOutline = (a: OutlineItem[], b: OutlineItem[]) =>
  a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.level === b[i]!.level && x.text === b[i]!.text);

/** The headings, as the same array while their ids, levels and texts are unchanged. */
function useOutline(json: JNode): OutlineItem[] {
  const last = useRef<OutlineItem[]>([]);
  return useMemo(() => {
    const next = staticOutline(json);
    // oxlint-disable-next-line react/refs -- keeps the previous outline while it is equal
    if (!sameOutline(last.current, next)) last.current = next;
    // oxlint-disable-next-line react/refs -- keeps the previous outline while it is equal
    return last.current;
  // oxlint-disable-next-line react/memo-dependencies -- left out on purpose: a change there needs no re-run
  }, [json]);
}

/** A reader of a live doc passes a new `doc` per change but keeps the JSON object of every unchanged top-level
 * block: those render as the identical element (render.tsx caches per node and options), so React skips them, and
 * keys by blockId mean nothing below an insert remounts. The kit stays the same object unless headings change. */
function hlIndex(hs: DocHighlight[] | undefined, active: string | null | undefined): HlIndex | undefined {
  if (!hs?.length) return undefined;
  const m: HlIndex = new Map();
  for (const h of hs) {
    if ((h.resolved && h.threadId !== active) || !(h.to > h.from)) continue;
    const cls = `os-comment${h.threadId === active ? " is-active" : ""}${h.resolved ? " is-resolved" : ""}`;
    if (!m.has(h.blockId)) m.set(h.blockId, []);
    m.get(h.blockId)!.push({ from: h.from, to: h.to, thread: h.threadId, cls });
  }
  return m;
}

/** The reporter is its own chunk, started with this module: only hosts that pass `threads` run it. */
const reporting = import("./anchorReport");
type Reporter = ReturnType<Awaited<typeof reporting>["anchorReporter"]>;

/** onAnchorsResolved for `threads`: placed = found by inlineHighlights (an entry in `highlights`, drawn or not). */
function useAnchorReport({ threads, highlights, onAnchorsResolved }: DocStaticProps) {
  const fire = useRef(onAnchorsResolved);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  fire.current = onAnchorsResolved;
  const report = useRef<Reporter | null>(null);
  useEffect(() => () => report.current?.stop(), []);
  useEffect(() => {
    const found = new Set(highlights?.map((h) => h.threadId));
    let on = !!threads && !!fire.current;
    const schedule = (m: Awaited<typeof reporting>) => (report.current ??= m.anchorReporter((r) => fire.current?.(r))).schedule(() => m.splitPlaced(threads!, (id) => found.has(id)));
    if (on) void reporting.then((m) => on && schedule(m));
    return () => void (on = false);
  }, [threads, highlights]);
}

/** The innermost (shortest) highlight under the click, as the editor picks it. */
const clickHl = (fn: (id: string) => void) => (e: MouseEvent) => {
  const id = (e.target as Element).closest?.("[data-thread]")?.getAttribute("data-thread");
  if (id) fn(id);
};

export const DocStatic = memo(function DocStatic(props: DocStaticProps) {
  const { doc, width, services, pageId, className, highlights, activeThread, onHighlightClick } = props;
  reserveFor(props.person);
  useAnchorReport(props);
  const json = useMemo(() => asDoc(doc), [doc]);
  const outline = useOutline(json);
  const kit = useMemo(() => staticKit({ services: services ?? {}, pageId, outline: () => outline }), [services, pageId, outline]);
  const opts = useMemo<RenderOpts>(
    // oxlint-disable-next-line react/no-unstable-nested-components -- a render callback for included pages, not a component
    () => ({ includeDoc: (d, b) => <DocStatic doc={pick(asDoc(d), b)} width="full" services={services} className="os-doc--embedded" /> }),
    [services],
  );
  const hl = useMemo(() => hlIndex(highlights, activeThread), [highlights, activeThread]);
  const body = useMemo(() => renderBlocks(json, opts, hl), [json, opts, hl]);
  return (
    <ViewKitContext.Provider value={kit}>
      <div className={`os-doc ${widthClass(width)}${className ? ` ${className}` : ""}`} data-static="true" onClick={onHighlightClick && clickHl(onHighlightClick)}>
        <div>
          <div className="tiptap ProseMirror os-doc-body" translate="no">
            {body}
          </div>
        </div>
      </div>
    </ViewKitContext.Provider>
  );
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
