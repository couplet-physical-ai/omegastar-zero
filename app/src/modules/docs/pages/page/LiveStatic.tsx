// View-level readers never download the editor: the static renderer, re-drawn from the live Y.Doc (at most once a
// frame, only while shown, unchanged blocks reused), with the outline, block links and thread jumps of an editor.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import * as Y from "yjs";
import { yElementToJSON } from "../../schema/yjson";
import type { RefObject } from "react";
import type { AnchorsResolved, DocEditorApi, DocStaticProps, InlineThread, OutlineItem } from "../../shell/editorApi";
// Straight from the editor's Yjs-only mapper, never its index: viewers must not load the editor entry.
import { inlineHighlights } from "../../editor/highlights";
import type { DocHighlight } from "../../editor/types";
import type { Awareness } from "y-protocols/awareness";
import { ViewerCarets, type CaretCtl } from "./viewerCarets";

interface Props {
  Static: ComponentType<DocStaticProps>;
  ydoc: Y.Doc;
  synced: boolean;
  visible: boolean;
  initial: unknown;
  base: Omit<DocStaticProps, "doc">;
  comments?: InlineThread[];
  activeThread?: string | null;
  onReady?(api: DocEditorApi): void;
  onOutline?(items: OutlineItem[]): void;
  /** A highlighted inline comment was clicked: open its thread. */
  onHighlightClick?(threadId: string): void;
  /** Which of `comments` the renderer found in the text (DocStatic's report, as the editor's). */
  onAnchorsResolved?(r: AnchorsResolved): void;
  /** The room's awareness: other people's carets and selections drawn over the text. */
  awareness?: Awareness | null;
  /** Following a peer's caret started or stopped (as the editor's). */
  onFollowChange?(client: number | null): void;
}

type Json = { type?: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string };

export function LiveStatic({ Static, ydoc, synced, visible, initial, base, comments, activeThread, onReady, onOutline, onHighlightClick, onAnchorsResolved, awareness, onFollowChange }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const doc = useLiveJson(ydoc, synced, visible, initial, root);
  const current = useRef(doc);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  current.current = doc;
  const flashes = useMemo(() => new Set<ReturnType<typeof setTimeout>>(), []);
  const carets = useRef<CaretCtl | null>(null);
  // oxlint-disable-next-line react/memo-dependencies, react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source; dependencies chosen on purpose, as in the Folio source
  const api = useMemo(() => staticApi(() => current.current as Json, () => root.current, flashes, carets), []); // eslint-disable-line react-hooks/exhaustive-deps
  // A flash still pending when the view goes is cleared with it (no timer outlives the page).
  useEffect(() => () => flashes.forEach((t) => clearTimeout(t)), [flashes]);
  const outline = useMemo(() => outlineOf(doc as Json), [doc]);
  const said = useRef({ onReady, onOutline, onHighlightClick, onAnchorsResolved });
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  said.current = { onReady, onOutline, onHighlightClick, onAnchorsResolved };
  const highlights = useHighlights(ydoc, doc, comments);
  const clickHl = useMemo(() => (id: string) => said.current.onHighlightClick?.(id), []);
  const resolved = useMemo(() => (r: AnchorsResolved) => said.current.onAnchorsResolved?.(r), []);
  const threads = useThreadIds(comments);
  useEffect(() => void said.current.onReady?.(api), [api]);
  useEffect(() => void said.current.onOutline?.(outline), [outline]);
  // A thread made active (a click in the rail, a `?t=` link) scrolls into view once, when its text is there.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!activeThread || shown.current === activeThread) return void (activeThread || (shown.current = null));
    const mark = root.current?.querySelector<HTMLElement>(`.os-comment[data-thread="${CSS.escape(activeThread)}"]`);
    const t = comments?.find((c) => c.id === activeThread);
    const block = !mark && t ? blockOfAnchor(ydoc, t.anchor.start) : null;
    if (mark) mark.scrollIntoView({ block: "center", behavior: "auto" });
    if (mark || (block && api.scrollToBlock(block, { flash: true }))) shown.current = activeThread;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [activeThread, comments, highlights, ydoc, api]);
  return (
    <div ref={root} style={{ display: "contents" }}>
      <Static {...base} doc={doc} highlights={highlights} activeThread={activeThread ?? null} onHighlightClick={clickHl} threads={threads} onAnchorsResolved={resolved} />
      {awareness && <ViewerCarets root={root} ydoc={ydoc} awareness={awareness} doc={doc} visible={visible} ctl={carets} onFollowChange={onFollowChange} />}
    </div>
  );
}

/** The doc as JSON: the cached content until the Y.Doc holds it, then the Y.Doc, redrawn at most once per frame. */
function useLiveJson(ydoc: Y.Doc, synced: boolean, visible: boolean, initial: unknown, root: RefObject<HTMLElement | null>): unknown {
  const blocks = useRef(new BlockCache());
  const read = () => {
    const frag = ydoc.getXmlFragment("default");
    return synced && frag.length ? blocks.current.doc(frag) : initial;
  };
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  const [doc, setDoc] = useState<unknown>(read);
  const anchor = useRef<Anchor | null>(null);
  const hidden = useRef(false);
  useLayoutEffect(() => {
    if (anchor.current) restoreAnchor(anchor.current);
    anchor.current = null;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [doc]);
  useEffect(() => {
    if (!visible) return void (hidden.current = true);
    const frag = ydoc.getXmlFragment("default");
    // Edits while hidden went unobserved: start from fresh JSON.
    if (hidden.current) blocks.current = new BlockCache();
    hidden.current = false;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- dependencies chosen on purpose, as in the Folio source; resets local state when its input changes, as in the Folio source
    setDoc(read());
    let frame = 0;
    const changed = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      for (const e of events) blocks.current.dirty(frag, e.target);
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        anchor.current ??= takeAnchor(root.current);
        setDoc(read());
      });
    };
    frag.observeDeep(changed);
    return () => {
      frag.unobserveDeep(changed);
      cancelAnimationFrame(frame);
    };
  }, [ydoc, synced, visible]); // eslint-disable-line react-hooks/exhaustive-deps
  return doc;
}

/** The ids handed to inlineHighlights, as DocStatic's `threads` (the same list keeps its identity). */
function useThreadIds(comments: InlineThread[] | undefined): readonly string[] {
  const prev = useRef<readonly string[]>([]);
  return useMemo(() => {
    const next = (comments ?? []).map((c) => c.id);
    // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
    const same = next.length === prev.current.length && next.every((id, i) => id === prev.current[i]);
    // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
    return same ? prev.current : (prev.current = next);
  }, [comments]);
}

/** Comment highlights for the live doc: an equal list keeps its identity (zero renders), equal entries theirs. */
function useHighlights(ydoc: Y.Doc, doc: unknown, threads: InlineThread[] | undefined): DocHighlight[] | undefined {
  const prev = useRef<DocHighlight[] | undefined>(undefined);
  return useMemo(() => {
    const next = threads?.length ? inlineHighlights(ydoc.getXmlFragment("default"), threads) : undefined;
    // oxlint-disable-next-line react/memo-dependencies, react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source; dependencies chosen on purpose, as in the Folio source
    return (prev.current = sameHighlights(prev.current, next));
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- dependencies chosen on purpose, as in the Folio source
  }, [ydoc, doc, threads]);
}

const hlKey = (h: DocHighlight) => `${h.threadId}|${h.blockId}|${h.from}|${h.to}|${h.resolved ? 1 : 0}`;

export function sameHighlights(prev: DocHighlight[] | undefined, next: DocHighlight[] | undefined): DocHighlight[] | undefined {
  if (!next?.length) return prev?.length ? undefined : prev;
  const old = new Map((prev ?? []).map((h) => [hlKey(h), h] as const));
  const out = next.map((h) => old.get(hlKey(h)) ?? h);
  return prev && prev.length === out.length && out.every((h, i) => h === prev[i]) ? prev : out;
}

type Node = Record<string, unknown>;

/** One JSON object per top-level Yjs element, kept until something inside that element changes. */
export class BlockCache {
  private json = new WeakMap<Y.XmlElement, Node>();

  /** Forget the top-level block that `target` sits in (a change at the top level touches no block's JSON). */
  dirty(frag: Y.XmlFragment, target: Y.AbstractType<unknown>) {
    let t: Y.AbstractType<unknown> | null = target;
    while (t && t.parent !== frag) t = t.parent as Y.AbstractType<unknown> | null;
    if (t instanceof Y.XmlElement) this.json.delete(t);
  }

  doc(frag: Y.XmlFragment): Node {
    const content = frag.toArray().map((el) => (el instanceof Y.XmlElement ? this.block(el) : null)).filter((x): x is Node => !!x);
    return { type: "doc", content };
  }

  private block(el: Y.XmlElement): Node {
    let j = this.json.get(el);
    if (!j) this.json.set(el, (j = blockJson(el)));
    return j;
  }
}

const blockJson = (el: Y.XmlElement): Node => yElementToJSON(el) as unknown as Node;

// ---------- the reader's place: the first block in view keeps its distance from the top across a redraw ----------

interface Anchor {
  scroller: HTMLElement;
  id: string;
  top: number;
}

const scrollerOf = (el: HTMLElement | null) => el?.closest<HTMLElement>(".dx-page") ?? null;
const topIn = (el: Element, scroller: HTMLElement) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

function takeAnchor(root: HTMLElement | null): Anchor | null {
  const scroller = scrollerOf(root);
  if (!root || !scroller || scroller.scrollTop <= 0) return null;
  for (const el of root.querySelectorAll<HTMLElement>(".os-doc-body > [data-block-id]")) {
    const top = topIn(el, scroller);
    if (top + el.offsetHeight > 0) return { scroller, id: el.dataset.blockId!, top };
  }
  return null;
}

function restoreAnchor(a: Anchor) {
  const el = a.scroller.querySelector(`.os-doc-body > [data-block-id="${CSS.escape(a.id)}"]`);
  if (!el) return;
  const moved = topIn(el, a.scroller) - a.top;
  if (Math.abs(moved) >= 1) a.scroller.scrollTop += moved;
}

/** Plain text: inline runs joined as they are, blocks with a space between them. */
const textOf = (n: Json): string => n.text ?? (n.content ?? []).map(textOf).join((n.content ?? []).some((c) => c.type === "text") ? "" : " ");

export function outlineOf(doc: Json | null | undefined): OutlineItem[] {
  const out: OutlineItem[] = [];
  const walk = (n: Json) => {
    if (n.type === "heading") {
      if (typeof n.attrs?.blockId === "string") out.push({ id: n.attrs.blockId, level: Number(n.attrs.level) || 1, text: textOf(n) });
      return;
    }
    for (const c of n.content ?? []) walk(c);
  };
  if (doc) walk(doc);
  return out;
}

/** The block an inline thread starts in: the nearest element above its relative position that has a blockId. */
export function blockOfAnchor(ydoc: Y.Doc, start: unknown): string | null {
  try {
    const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(start), ydoc);
    for (let t: Y.AbstractType<unknown> | null = abs?.type ?? null; t; t = t.parent as Y.AbstractType<unknown> | null) {
      const id = t instanceof Y.XmlElement ? t.getAttribute("blockId") : undefined;
      if (typeof id === "string") return id;
    }
  } catch {
    return null;
  }
  return null;
}

const FLASH_MS = 1200;

function staticApi(doc: () => Json, root: () => HTMLElement | null, flashes: Set<ReturnType<typeof setTimeout>>, carets: { current: CaretCtl | null }): DocEditorApi {
  const block = (id: string) => root()?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(id)}"]`) ?? null;
  return {
    getOutline: () => outlineOf(doc()),
    scrollToBlock(id, opts) {
      const el = block(id);
      if (!el) return false;
      el.scrollIntoView({ block: "start", behavior: "auto" });
      if (opts?.flash) {
        el.classList.add("os-flash");
        const t = setTimeout(() => (flashes.delete(t), el.classList.remove("os-flash")), FLASH_MS);
        flashes.add(t);
      }
      return true;
    },
    addInlineCommentAnchor: () => null,
    insertContent: () => false,
    pendingUploads: () => 0,
    getSelection: () => null,
    focus: () => {},
    blockIdAt: () => null,
    openFind: () => {},
    openShortcuts: () => {},
    // Others' carets as drawn over the text (viewerCarets.tsx); a reader has no selection to comment on.
    jumpTo: (client) => carets.current?.jumpTo(client) ?? false,
    follow: (client) => carets.current?.follow(client),
    setCommenting: () => {},
    wordCount() {
      const t = textOf(doc()).trim();
      return { words: t ? t.split(/\s+/).length : 0, characters: t.length };
    },
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
