// A code block's line numbers sit on the first row of their line, wrapped or not.
// The markup stays the server writer's (one span per line, pinned by the goldens).
// So the client measures where each line starts on screen and moves its span there.
// Continuation rows get no number. Static paint and the live node view share this.
import { useLayoutEffect, useRef, type RefObject } from "react";

interface Gutter {
  /** The block box around the code. The code element is inline, and an inline box never reports a resize. */
  pre: HTMLElement;
  code: HTMLElement;
  lines: HTMLElement;
}

/** Editor widgets inside the code (a remote caret shows a name): their text is not code. */
const WIDGET = ".ProseMirror-widget, [contenteditable='false']";

function codeTexts(code: HTMLElement): Text[] {
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : (n as Element).matches(WIDGET) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP),
  });
  const out: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
  return out;
}

/** The top of one character's box. A browser may list a zero-width box at the end of the row before first. */
function charTop(range: Range, node: Text, at: number): number | null {
  range.setStart(node, at);
  range.setEnd(node, at + 1);
  const rects = range.getClientRects();
  return rects.length ? rects[rects.length - 1]!.top : null;
}

/** The screen top of each line's first row: its first character, or for an empty line its newline. A last empty
 * line has no character, so the trailing break stands in. Null where nothing is laid out. */
export function lineTops(code: HTMLElement): (number | null)[] {
  const range = document.createRange();
  const tops: (number | null)[] = [];
  let pending = true;
  for (const node of codeTexts(code)) {
    const s = node.data;
    if (pending && s.length) {
      tops.push(charTop(range, node, 0));
      pending = false;
    }
    for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) {
      if (i + 1 < s.length) tops.push(charTop(range, node, i + 1));
      else pending = true;
    }
  }
  if (pending) {
    const brs = code.querySelectorAll("br");
    const last = brs.length ? brs[brs.length - 1]!.getBoundingClientRect() : null;
    tops.push(last && last.height > 0 ? last.top : null);
  }
  return tops;
}

const round = (n: number) => Math.round(n * 100) / 100;

function setStyle(s: CSSStyleDeclaration, prop: "position" | "marginTop" | "visibility", value: string) {
  if (s[prop] !== value) s[prop] = value;
}

/** Each span leaves the flow. It sits below the first span by as much as its line starts below the first line.
 * The stylesheet lines the two first rows up. A line with no measure hides its number. */
function place(lines: HTMLElement, tops: (number | null)[]): void {
  const first = tops[0];
  if (first === null || first === undefined) return;
  for (let i = 0; i < lines.children.length; i++) {
    const s = (lines.children[i] as HTMLElement).style;
    const top = tops[i];
    const known = top !== null && top !== undefined;
    setStyle(s, "position", "absolute");
    setStyle(s, "marginTop", known ? `${round(top - first)}px` : "");
    setStyle(s, "visibility", known ? "" : "hidden");
  }
}

/* Every block due a measure is read first and written after, in one microtask.
   So blocks do not force layout in turn. It runs before the frame paints. */
const dirty = new Set<Gutter>();

function flush(): void {
  const jobs = [...dirty];
  dirty.clear();
  const tops = jobs.map((g) => lineTops(g.code));
  jobs.forEach((g, i) => place(g.lines, tops[i]!));
}

function remeasure(g: Gutter): void {
  if (!dirty.size) queueMicrotask(flush);
  dirty.add(g);
}

/** One observer for every code block, so a window resize measures them all in one pass. */
const watched = new Map<Element, Gutter>();
let resizes: ResizeObserver | null = null;
function resizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  resizes ??= new ResizeObserver((entries) => {
    for (const e of entries) {
      const g = watched.get(e.target);
      if (g) remeasure(g);
    }
  });
  return resizes;
}

/** Keeps the numbers placed: when the code's box resizes, when its text or colour changes, when fonts load. */
function watch(g: Gutter): () => void {
  remeasure(g);
  const edits = new MutationObserver(() => remeasure(g));
  edits.observe(g.code, { childList: true, subtree: true, characterData: true });
  watched.set(g.pre, g);
  const ro = resizeObserver();
  ro?.observe(g.pre);
  const fonts = typeof document.fonts?.addEventListener === "function" ? document.fonts : null;
  const onFonts = () => remeasure(g);
  fonts?.addEventListener("loadingdone", onFonts);
  return () => {
    edits.disconnect();
    ro?.unobserve(g.pre);
    watched.delete(g.pre);
    dirty.delete(g);
    fonts?.removeEventListener("loadingdone", onFonts);
  };
}

/** Places the line numbers of the code block whose body is `body` while they show.
 * It measures again after every render that changes the text or the wrap setting. */
export function useLineNumberPlaces(body: RefObject<HTMLElement | null>, on: boolean, text: string, wrap: boolean): void {
  const gutter = useRef<Gutter | null>(null);
  useLayoutEffect(() => {
    const pre = body.current?.querySelector<HTMLElement>(":scope > pre");
    const code = pre?.querySelector<HTMLElement>(":scope > code");
    const lines = body.current?.querySelector<HTMLElement>(":scope > .os-code-lines");
    if (!on || !pre || !code || !lines) return undefined;
    const g = { pre, code, lines };
    gutter.current = g;
    const stop = watch(g);
    return () => {
      stop();
      gutter.current = null;
    };
  }, [body, on]);
  useLayoutEffect(() => {
    if (gutter.current) remeasure(gutter.current);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the spans follow the text: measure again when it changes
  }, [text, wrap]);
}
