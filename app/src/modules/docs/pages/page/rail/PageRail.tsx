// The page's right rail: Outline, Comments, History and Info in a ~300 px column beside the body. On a narrow page
// (< 1100 px) it lies over the text as a drawer instead of squeezing it. Escape closes it; nothing shows when closed.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";
import { Tabs, type Tab } from "../../../../../ui";
import type { PageRef } from "../../../host/omega";
import type { Page } from "../../../data/types";
import type { DocEditorApi, DocServices, OutlineItem } from "../../../shell/editorApi";
import { History } from "./History";
import { Info } from "./Info";
import { Outline } from "./Outline";
import { railId, type RailSetter, type RailTab } from "./railState";
import "./rail.css";

/** Below this page width the rail is a drawer over the text. */
export const DRAWER_BELOW = 1100;

export interface PageRailProps {
  page: Page;
  api: DocEditorApi | null;
  outline: OutlineItem[];
  rail: RailTab | null;
  /** useRailState's setter (its `forPage` keeps a remembered drawer from opening over the text by itself). */
  setRail: RailSetter;
  /** The comments panel (comments/index.ts CommentsPanel), filled in by the page. */
  comments?: ReactNode;
  commentCount?: number;
  /** "Manage access" in Info (the Share dialog). */
  onShare?(): void;
  /** Opens a linking page from Info › Linked from. */
  open?(ref: PageRef): void;
  /** The page's editor services (images and files in old versions). */
  services?: Partial<DocServices>;
}

const NAMES: Record<RailTab, string> = { outline: "Outline", comments: "Comments", history: "History", info: "Info" };

export function PageRail(props: PageRailProps) {
  // Open at mount = remembered, not asked for on this page: on a narrow page that stays closed (see useDrawer).
  const [restored, setRestored] = useState(props.rail !== null);
  const first = useRef(props.rail);
  useEffect(() => {
    if (props.rail !== first.current) setRestored(false);
  }, [props.rail]);
  if (!props.rail) return null;
  return <OpenRail {...props} rail={props.rail} restored={restored} />;
}

function OpenRail({ page, api, outline, rail, setRail, comments, commentCount, onShare, open, services, restored }: PageRailProps & { rail: RailTab; restored: boolean }) {
  const box = useRef<HTMLElement | null>(null);
  const drawer = useDrawer(box, () => restored && setRail.forPage?.(null));
  const scroller = useCallback(() => box.current?.closest<HTMLElement>(".dx-page") ?? null, []);
  // Escape hands focus back to the button that opened the panel (Comments or the panel toggle).
  const opener = useRef(document.activeElement);
  const close = useCallback(() => {
    const had = box.current?.contains(document.activeElement);
    setRail(null);
    if (had) backTo(opener.current, railId(page.id))?.focus();
  }, [setRail, page.id]);
  useOutsideClose(drawer, box, close);
  // A composer that took focus inside the drawer (Comment, Ctrl+Alt+M) keeps it.
  useEffect(() => {
    if (drawer && !box.current?.contains(document.activeElement)) box.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
  }, [drawer]);
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    close();
  };
  const tabs: Tab[] = [
    { id: "outline", label: "Outline" },
    { id: "comments", label: commentCount ? <>Comments <span className="dx-rail-n">{commentCount.toLocaleString("en-US")}</span></> : "Comments" },
    { id: "history", label: "History" },
    { id: "info", label: "Info" },
  ];
  return (
    <aside ref={box} id={railId(page.id)} className={`dx-rail${drawer ? " is-drawer" : ""}`} data-os-popover={drawer ? "" : undefined} aria-label="Page details" onKeyDown={key}>
      <div className="dx-rail-head">
        <Tabs tabs={tabs} value={rail} onChange={(t) => setRail(t as RailTab)} label="Show in the side panel" />
        <button type="button" className="btn ghost icon dx-rail-close" aria-label="Close side panel" title="Close (Esc)" onClick={close}>
          <X size={15} aria-hidden />
        </button>
      </div>
      <div className="dx-rail-body" role="region" aria-label={NAMES[rail]}>
        {rail === "outline" && <Outline page={page} api={api} outline={outline} scroller={scroller} />}
        {rail === "comments" && (comments ?? <p className="dx-rail-empty">Comments aren't available here yet.</p>)}
        {rail === "history" && <History page={page} services={services} />}
        {rail === "info" && <Info page={page} onShare={onShare} open={open} />}
      </div>
    </aside>
  );
}

/** Whether the page (`.dx-page`) is too narrow to give the rail its own column; `onNarrowAtOpen` runs when it
 *  already is on the first measure, before anything paints. */
function useDrawer(box: RefObject<HTMLElement | null>, onNarrowAtOpen: () => void): boolean {
  const [narrow, setNarrow] = useState(false);
  const atOpen = useRef(onNarrowAtOpen);
  useLayoutEffect(() => {
    const page = box.current?.closest<HTMLElement>(".dx-page");
    if (!page) return;
    const read = () => {
      const w = page.clientWidth;
      setNarrow(w > 0 && w < DRAWER_BELOW);
    };
    if (page.clientWidth > 0 && page.clientWidth < DRAWER_BELOW) atOpen.current();
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(page);
    return () => ro.disconnect();
  }, [box]);
  return narrow;
}

function backTo(opener: Element | null, id: string): HTMLElement | null {
  const sel = `[aria-controls="${id}"]`;
  if (opener instanceof HTMLElement && opener.isConnected && opener.matches(sel)) return opener;
  return document.querySelector<HTMLElement>(sel);
}

/** A drawer closes on a press in the text beside it (not on the buttons that toggle it). */
function useOutsideClose(on: boolean, box: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    const main = box.current?.closest(".dx-page")?.querySelector<HTMLElement>(".dx-page-main");
    if (!on || !main) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest?.("[aria-controls^='dx-rail-'], .dx-actions")) return;
      close();
    };
    main.addEventListener("pointerdown", down);
    return () => main.removeEventListener("pointerdown", down);
  }, [on, box, close]);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
