// Link runs (contiguous text carrying one link mark) and transaction origins shared by the link plugins.
import type { Mark, MarkType, Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";

export interface LinkRun {
  from: number;
  to: number;
  mark: Mark;
  text: string;
}

/** Contiguous text carrying the same link mark, per textblock (code blocks skipped). */
export function linkRuns(doc: PMNode, type: MarkType, from = 0, to = doc.content.size): LinkRun[] {
  const runs: LinkRun[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    if (!node.type.spec.code) collectRuns(node, pos, type, runs);
    return false;
  });
  return runs;
}

const continuesRun = (run: LinkRun | null, mark: Mark | undefined, start: number): run is LinkRun => !!mark && !!run && run.mark.eq(mark) && run.to === start;

function collectRuns(block: PMNode, pos: number, type: MarkType, out: LinkRun[]): void {
  let run: LinkRun | null = null;
  block.forEach((child, offset) => {
    const start = pos + 1 + offset;
    const mark = child.isText ? type.isInSet(child.marks) : undefined;
    const text = child.text ?? "";
    if (continuesRun(run, mark, start)) {
      run.to = start + child.nodeSize;
      run.text += text;
      return;
    }
    if (run) out.push(run);
    run = mark ? { from: start, to: start + child.nodeSize, mark, text } : null;
  });
  if (run) out.push(run);
}

export const hrefOf = (mark: Mark): string => (typeof mark.attrs.href === "string" ? mark.attrs.href : "");

export const rootOf = (tr: Transaction): Transaction => (tr.getMeta("appendedTransaction") as Transaction | undefined) ?? tr;

/** A change that came from Yjs: a collaborator's edit, or the local undo/redo (never re-fitted or titled). */
export function fromYjs(tr: Transaction): boolean {
  const meta = rootOf(tr).getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
  return !!meta?.isChangeOrigin;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
