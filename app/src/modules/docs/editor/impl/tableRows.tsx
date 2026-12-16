// The rows a table past the floor paints in the live editor: DocStatic's renderer under a static kit (the host's
// services), so they are the DOM DocStatic paints for them, and read-only.
import { useMemo, type ReactNode } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { renderNode, type JNode, type RenderOpts } from "../static/render";
import { staticKit, useKit, ViewKitContext } from "../views/kit";

const OPTS: RenderOpts = {};
const made = new WeakMap<PMNode, { i: number; el: ReactNode }>();

/** One element per row version and index, so React skips the rows a change left alone. */
function rowEl(row: PMNode, i: number): ReactNode {
  const hit = made.get(row);
  if (hit?.i === i) return hit.el;
  const el = renderNode(row.toJSON() as JNode, { key: `i:${i}`, opts: OPTS, depth: 1 });
  made.set(row, { i, el });
  return el;
}

export function PaintedRows({ rows }: { rows: readonly PMNode[] }) {
  const live = useKit();
  const kit = useMemo(() => staticKit({ services: live.services, pageId: live.pageId, outline: live.outline }), [live]);
  return <ViewKitContext.Provider value={kit}>{rows.map(rowEl)}</ViewKitContext.Provider>;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
