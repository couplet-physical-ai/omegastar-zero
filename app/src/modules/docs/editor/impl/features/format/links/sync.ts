// "What you see is where it goes": a link whose text is a URL follows that URL, scoped to
// the runs a local edit touched. Collaborators' edits and undo/redo are never re-fitted (no two clients fight).
import { combineTransactionSteps, getChangedRanges } from "@tiptap/core";
import type { MarkType } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { safeHref } from "../../../marks";
import { linkifySegments } from "./linkify";
import { fromYjs, linkRuns, type LinkRun } from "./runs";

export const linkSyncKey = new PluginKey("osLinkSync");

/** Re-fit one run; true when `tr` changed. */
export function refitRun(tr: Transaction, type: MarkType, run: LinkRun): boolean {
  const segments = linkifySegments(run.text, { glued: true });
  const urls = segments.filter((s) => s.kind === "url");
  if (urls.length === 0) {
    if (!run.text.includes("://")) return false;
    tr.removeMark(run.from, run.to, type);
    return true;
  }
  if (segments.length === 1 && run.mark.attrs.href === urls[0]!.href) return false;
  tr.removeMark(run.from, run.to, type);
  let at = run.from;
  for (const segment of segments) {
    const end = at + segment.text.length;
    if (segment.kind === "url" && safeHref(segment.href)) tr.addMark(at, end, type.create({ ...run.mark.attrs, href: segment.href }));
    at = end;
  }
  return true;
}

/** Re-fit the link runs `transactions` touched (null when none needs it). */
export function syncTouchedLinks(transactions: readonly Transaction[], oldState: EditorState, newState: EditorState): Transaction | null {
  const type = newState.schema.marks.link;
  if (!type || !transactions.some((t) => t.docChanged)) return null;
  if (transactions.some(fromYjs)) return null;
  const ranges = getChangedRanges(combineTransactionSteps(oldState.doc, [...transactions])).map(({ newRange }) => newRange);
  if (ranges.length === 0) return null;
  const tr = newState.tr;
  const size = newState.doc.content.size;
  const lo = Math.max(0, Math.min(...ranges.map((r) => r.from)));
  const hi = Math.min(size, Math.max(...ranges.map((r) => r.to)));
  let changed = false;
  for (const run of linkRuns(newState.doc, type, lo, hi)) {
    if (!ranges.some((r) => run.from <= r.to && run.to >= r.from)) continue;
    if (refitRun(tr, type, run)) changed = true;
  }
  return changed ? tr.setMeta("preventAutolink", true).setMeta(linkSyncKey, true) : null;
}

export function linkSyncPlugin(): Plugin {
  return new Plugin({ key: linkSyncKey, appendTransaction: (trs, oldState, newState) => syncTouchedLinks(trs, oldState, newState) });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
