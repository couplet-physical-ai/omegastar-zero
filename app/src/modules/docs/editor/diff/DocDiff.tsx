// Version compare: one static document (same DOM/CSS as DocStatic) with added, removed, changed and moved
// blocks marked by a gutter glyph and inserted/deleted words in the status text colours. No Tiptap, no Yjs.
import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { renderNode, type JNode, type RenderCtx } from "../static/render";
import { staticKit, ViewKitContext } from "../views/kit";
import { widthClass } from "../dom";
import { asDoc, DocStatic, staticOutline } from "../DocStatic";
import { diffDocs, type DiffNode, type DiffSummary } from "./diff";
import type { DocServices, PageWidth } from "../types";
import "../styles/doc.css";
import "../styles/diff.css";

export interface DocDiffProps {
  /** The older version's content_json. */
  before: unknown;
  /** The newer version's content_json (rendered; removed blocks are shown where they were). */
  after: unknown;
  width: PageWidth;
  services?: Partial<DocServices>;
  pageId?: string;
  /** Collapse runs of unchanged blocks into an expandable "N unchanged blocks" row (default true). */
  changesOnly?: boolean;
  /** Show the one-line summary above the document (default true). */
  summary?: boolean;
  onSummary?(s: DiffSummary): void;
  className?: string;
}

const CONTEXT = 1;
const MARKS = {
  diffIns: () => ["ins", { class: "os-diff-ins" }, 0] as const,
  diffDel: () => ["del", { class: "os-diff-del" }, 0] as const,
};

function touched(n: DiffNode): boolean {
  if (n.diff) return true;
  return (n.content ?? []).some((c) => touched(c) || (c.marks ?? []).some((m) => m.type === "diffIns" || m.type === "diffDel"));
}

type Row = { kind: "block"; node: DiffNode } | { kind: "gap"; from: number; count: number };

/** Top-level rows with long unchanged runs folded (CONTEXT blocks kept around each change). */
export function foldRows(blocks: DiffNode[], open: Set<number>, fold: boolean): Row[] {
  if (!fold) return blocks.map((node) => ({ kind: "block", node }));
  const hot = blocks.map(touched);
  const near = (i: number) => hot.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1).some(Boolean);
  const rows: Row[] = [];
  let i = 0;
  while (i < blocks.length) {
    if (near(i)) {
      rows.push({ kind: "block", node: blocks[i]! });
      i += 1;
      continue;
    }
    let j = i;
    while (j < blocks.length && !near(j)) j += 1;
    if (open.has(i)) blocks.slice(i, j).forEach((node) => rows.push({ kind: "block", node }));
    else rows.push({ kind: "gap", from: i, count: j - i });
    i = j;
  }
  return rows;
}

function SummaryLine({ s }: { s: DiffSummary }) {
  const parts: [string, number, string][] = [
    ["+", s.added, "added"],
    ["−", s.removed, "removed"],
    ["~", s.changed, "changed"],
    ["↕", s.moved, "moved"],
  ];
  const shown = parts.filter(([, n]) => n > 0);
  return (
    <p className="os-diff-summary" role="status">
      {shown.length === 0 ? "No changes" : shown.map(([g, n, label]) => (
        <span key={label} className={`os-diff-count is-${label}`}>
          <span aria-hidden="true">{g}</span> {n} {label}
        </span>
      ))}
    </p>
  );
}

export const DocDiff = memo(function DocDiff({ before, after, width, services, pageId, changesOnly = true, summary = true, onSummary, className }: DocDiffProps) {
  const { doc, summary: counts } = useMemo(() => diffDocs(asDoc(before), asDoc(after)), [before, after]);
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  useEffect(() => onSummary?.(counts), [counts, onSummary]);
  const outline = useMemo(() => staticOutline(asDoc(after)), [after]);
  const kit = useMemo(() => staticKit({ services: services ?? {}, pageId, outline: () => outline }), [services, pageId, outline]);
  const rows = useMemo(() => foldRows(doc.content ?? [], open, changesOnly), [doc, open, changesOnly]);
  const body = useMemo(() => {
    // oxlint-disable-next-line react/no-unstable-nested-components -- a render callback for included pages, not a component
    const ctx: RenderCtx = { key: 0, opts: { marks: MARKS, includeDoc: (d) => <DocStatic doc={d} width="full" services={services} className="os-doc--embedded" /> } };
    return rows.map((r, i): ReactNode =>
      r.kind === "block" ? (
        <Fragment key={i}>{renderNode(r.node as JNode, ctx)}</Fragment>
      ) : (
        <button key={`g${r.from}`} type="button" className="os-diff-gap" onClick={() => setOpen((s) => new Set(s).add(r.from))}>
          {r.count} unchanged {r.count === 1 ? "block" : "blocks"}
        </button>
      ),
    );
  }, [rows, services]);
  return (
    <ViewKitContext.Provider value={kit}>
      <div className={`os-doc os-diff ${widthClass(width)}${className ? ` ${className}` : ""}`} data-static="true">
        {summary ? <SummaryLine s={counts} /> : null}
        <div>
          <div className="tiptap ProseMirror os-doc-body" translate="no">
            {body}
          </div>
        </div>
      </div>
    </ViewKitContext.Provider>
  );
});
