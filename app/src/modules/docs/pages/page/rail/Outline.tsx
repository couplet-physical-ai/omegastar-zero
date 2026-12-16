// The page's headings, indented by level. A click scrolls the body to it; the lit row is the heading at the top of
// the reading column (read on scroll, once per frame; nothing animates). Each row can copy its heading's link.

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Link2 } from "lucide-react";
import type { Page } from "../../../data/types";
import type { DocEditorApi, OutlineItem } from "../../../shell/editorApi";
import { docsWebLink } from "../../../shell/links";
import { writeClipboard } from "../../../host/shell";
import { showLinkToast } from "../../../host/shell";

/** How far below the scroller's top a heading still counts as "at the top" (under the sticky action row). */
const TOP_SLACK = 112;
const SAFE_ID = /^[\w-]{1,64}$/;

export interface OutlineProps {
  page: Page;
  api: DocEditorApi | null;
  outline: OutlineItem[];
  /** The page's scroller (`.dx-page`), found from the rail. */
  scroller(): HTMLElement | null;
}

export function Outline({ page, api, outline, scroller }: OutlineProps) {
  const lit = useLitHeading(outline, scroller);
  const apiRef = useRef(api);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  apiRef.current = api;
  const go = useCallback((id: string) => {
    if (apiRef.current?.scrollToBlock(id, { heading: true })) return;
    const el = SAFE_ID.test(id) ? scroller()?.querySelector(`[data-block-id="${id}"]`) : null;
    el?.scrollIntoView({ block: "start" });
  }, [scroller]);
  const copy = useCallback((id: string) => {
    const link = docsWebLink(page.space_key, page.id, `h-${id}`);
    void writeClipboard(link).then((ok) => showLinkToast(ok ? "Link copied" : "Couldn't copy the link", link));
  }, [page.space_key, page.id]);
  if (!outline.length) return <p className="dx-rail-empty">Add headings to see an outline.</p>;
  const top = Math.min(...outline.map((h) => h.level));
  return (
    <ol className="dx-outline" aria-label="Headings on this page">
      {outline.map((h) => <OutlineRow key={h.id} item={h} depth={Math.min(4, h.level - top)} lit={h.id === lit} onGo={go} onCopy={copy} />)}
    </ol>
  );
}

const OutlineRow = memo(function OutlineRow({ item, depth, lit, onGo, onCopy }: { item: OutlineItem; depth: number; lit: boolean; onGo(id: string): void; onCopy(id: string): void }) {
  const text = item.text.trim() || "Untitled heading";
  return (
    <li className="dx-outline-row" style={{ paddingLeft: depth * 14 }}>
      <button type="button" className="dx-outline-link" aria-current={lit ? "location" : undefined} onClick={() => onGo(item.id)} title={text}>
        {text}
      </button>
      <button type="button" className="dx-outline-copy btn ghost icon" aria-label={`Copy link to “${text}”`} title="Copy link to heading" onClick={() => onCopy(item.id)}>
        <Link2 size={14} aria-hidden />
      </button>
    </li>
  );
});

/** The id of the last heading at or above the reading line, recomputed on scroll (rAF-throttled) and on change. */
export function useLitHeading(outline: OutlineItem[], scroller: () => HTMLElement | null): string | null {
  const [lit, setLit] = useState<string | null>(null);
  const items = useRef(outline);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  items.current = outline;
  useEffect(() => {
    const el = scroller();
    if (!el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      setLit(litAt(el, items.current));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [scroller, outline]);
  return lit;
}

function litAt(scroller: HTMLElement, outline: OutlineItem[]): string | null {
  const line = scroller.getBoundingClientRect().top + TOP_SLACK;
  let found: string | null = null;
  for (const h of outline) {
    const el = SAFE_ID.test(h.id) ? scroller.querySelector(`[data-block-id="${h.id}"]`) : null;
    if (!el) continue;
    if (el.getBoundingClientRect().top > line) break;
    found = h.id;
  }
  return found;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
