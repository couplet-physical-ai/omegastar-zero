// Per-page comment UI state shared by the panel, the inline-comment button and the editor's decorations: the new
// inline thread being written (its anchor and client id) and whether resolved threads are shown.

import { useSyncExternalStore } from "react";
import { uuidv7 } from "../../../host/omega";
import type { Anchor } from "../../../data/types";
import type { DocEditorApi } from "../../../shell/editorApi";
import type { MentionPick } from "./body";

export interface InlineDraft {
  /** The thread's id from the first frame: the optimistic comment and the editor's highlight share it. */
  id: string;
  anchor: Anchor;
  /** Put back after a failed send, so nothing typed is lost. */
  text?: string;
  mentions?: MentionPick[];
  error?: string;
}

export interface PageCommentsUi {
  draft: InlineDraft | null;
  showResolved: boolean;
  /** Threads whose text the editor's resolver can't find any more (it is the only resolver; the server has none). */
  orphans: ReadonlySet<string>;
}

const EMPTY: PageCommentsUi = { draft: null, showResolved: false, orphans: new Set() };
const state = new Map<string, PageCommentsUi>();
const subs = new Set<() => void>();

export const pageUi = (pageId: string): PageCommentsUi => state.get(pageId) ?? EMPTY;

export function setPageUi(pageId: string, patch: Partial<PageCommentsUi>) {
  state.set(pageId, { ...pageUi(pageId), ...patch });
  // oxlint-disable-next-line unicorn/no-useless-spread -- a copy taken on purpose, as in the Folio source
  for (const fn of [...subs]) fn();
}

function subscribe(fn: () => void) {
  subs.add(fn);
  return () => void subs.delete(fn);
}

export function usePageUi(pageId: string): PageCommentsUi {
  return useSyncExternalStore(subscribe, () => pageUi(pageId));
}

/** Anchor the editor's selection and open a new-thread composer for it; the new thread's id, or null. */
export function startInlineComment(api: DocEditorApi | null | undefined, pageId: string): string | null {
  const anchor = api?.addInlineCommentAnchor();
  return anchor ? startInlineDraft(pageId, anchor) : null;
}

/** What the editor hands over: its nulls mean "none" (API.md §8 keys are omitted, never null). */
export interface EditorAnchor {
  start: unknown;
  end: unknown;
  quote?: string | null;
  blockId?: string | null;
  offset?: number | null;
}

/** A new inline thread on `anchor` (the editor's selection menu or ⌥⌘M hands it over); its draft id, or null. */
export function startInlineDraft(pageId: string, anchor: EditorAnchor): string | null {
  const quote = anchor.quote ?? "";
  if (!quote.trim()) return null;
  const id = uuidv7();
  // The editor's anchor goes as it came (blockId and offset included, nulls left out); only the quote is capped.
  const { blockId, offset } = anchor;
  const stored: Anchor = { start: anchor.start, end: anchor.end, quote: quote.slice(0, 2000), ...(blockId != null ? { blockId } : {}), ...(offset != null ? { offset } : {}) };
  setPageUi(pageId, { draft: { id, anchor: stored } });
  return id;
}

/** What the editor's resolver says it can't place (thread ids); the rail says so for those. */
export function setOrphans(pageId: string, ids: Iterable<string>) {
  const next = new Set(ids);
  const cur = pageUi(pageId).orphans;
  if (next.size === cur.size && [...next].every((id) => cur.has(id))) return;
  setPageUi(pageId, { orphans: next });
}

export const cancelInlineDraft = (pageId: string) => setPageUi(pageId, { draft: null });

/** Tests: forget every page's state. */
export function resetCommentsUi() {
  state.clear();
  // oxlint-disable-next-line unicorn/no-useless-spread -- a copy taken on purpose, as in the Folio source
  for (const fn of [...subs]) fn();
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
