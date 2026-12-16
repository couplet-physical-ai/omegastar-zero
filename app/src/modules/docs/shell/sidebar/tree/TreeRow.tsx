// One page in the tree: a real link (⌘/middle-click opens a browser tab on the web), indented by depth, its chevron
// when it has pages under it, its glyph, title and lock. Memoised: props are primitives plus one stable `ctx`.

import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { ChevronRight, Plus } from "lucide-react";
import type { TreeNode } from "../../../data/types";
import { docsHref, docsRef } from "../../nav";
import { PageGlyph, Restricted } from "../../ui";
import { titleOf } from "./model";
import { tipWhenCut } from "../Rows";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** What rows call back into (stable for the tree's life, so rows only redraw when their own props change). */
export interface RowCtx {
  click(id: string, e: MouseEvent): void;
  toggle(id: string): void;
  add(id: string): void;
  menu(id: string, x: number, y: number): void;
  down(id: string, e: PointerEvent): void;
  hover(id: string, on: boolean): void;
  /** The title typed (null: Escape), and whether focus should come back to the row (not when leaving the field). */
  commit(id: string, title: string | null, fresh: boolean, refocus: boolean): void;
}

export interface TreeRowProps {
  node: TreeNode;
  space: string;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  index: number;
  /** px the rows below an inline notice move down by. */
  shift: number;
  pos: number;
  size: number;
  on: boolean;
  tabStop: boolean;
  editing: boolean;
  fresh: boolean;
  dropInto: boolean;
  dragging: boolean;
  canEdit: boolean;
  ctx: RowCtx;
}

const DETACHED = "Its parent page is restricted, so it shows here.";

export const TreeRow = memo(function TreeRow(p: TreeRowProps) {
  const { node, ctx } = p;
  const style = { top: `calc(${p.index} * var(--pt-row-h) + ${p.shift}px)`, "--d": p.depth } as CSSProperties;
  return (
    <div className={cx("pt-item", p.dragging && "dragging")} style={style} role="none" onPointerEnter={() => ctx.hover(node.id, true)} onPointerLeave={() => ctx.hover(node.id, false)}>
      {p.editing ? <RenameRow {...p} /> : <RowLink {...p} />}
      {p.canEdit && !p.editing && (
        <button type="button" className="pt-add" tabIndex={-1} aria-hidden title={`New page in “${titleOf(node)}”`} onMouseDown={(e) => e.preventDefault()} onClick={() => ctx.add(node.id)}>
          <Plus size={13} aria-hidden />
        </button>
      )}
    </div>
  );
});

function RowLink(p: TreeRowProps) {
  const { node, ctx } = p;
  const name = titleOf(node);
  return (
    <a
      role="treeitem"
      className={cx("pt-row", p.on && "on", p.dropInto && "drop-in", p.canEdit && "editable")}
      href={docsHref(docsRef.page(p.space, node.id))}
      data-own-click
      data-id={node.id}
      aria-level={p.depth + 1}
      aria-setsize={p.size}
      aria-posinset={p.pos}
      aria-expanded={p.hasChildren ? p.expanded : undefined}
      aria-selected={p.on}
      aria-current={p.on ? "page" : undefined}
      aria-description={node.detached ? DETACHED : undefined}
      tabIndex={p.tabStop ? 0 : -1}
      draggable={p.canEdit ? false : undefined}
      title={node.detached ? `${name}. ${DETACHED}` : undefined}
      onPointerEnter={node.detached ? undefined : (e) => tipWhenCut(e.currentTarget, e.currentTarget.querySelector(".pt-title"), name)}
      onClick={(e) => ctx.click(node.id, e)}
      onContextMenu={(e) => (e.preventDefault(), ctx.menu(node.id, e.clientX, e.clientY))}
      onPointerDown={(e) => ctx.down(node.id, e)}
    >
      <span className={cx("pt-chev", p.expanded && "open")} onClick={p.hasChildren ? (e) => (e.preventDefault(), e.stopPropagation(), ctx.toggle(node.id)) : undefined} aria-hidden>
        {p.hasChildren && <ChevronRight size={13} />}
      </span>
      <PageGlyph icon={node.icon} size={15} />
      <span className={cx("pt-title", !node.title.trim() && "untitled")}>{name}</span>
      {node.restricted && <Restricted size={11} />}
    </a>
  );
}

/** The title being typed: Enter saves, Escape cancels (a new page stays "Untitled"), leaving the field saves. */
function RenameRow(p: TreeRowProps) {
  const { node, ctx, fresh } = p;
  const [value, setValue] = useState(node.title);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  const finish = (title: string | null, refocus = true) => {
    if (done.current) return;
    done.current = true;
    ctx.commit(node.id, title, fresh, refocus);
  };
  return (
    <div className="pt-row editing" role="treeitem" data-id={node.id} aria-level={p.depth + 1} aria-selected={p.on} aria-setsize={p.size} aria-posinset={p.pos}>
      <span className="pt-chev" aria-hidden />
      <PageGlyph icon={node.icon} size={15} />
      <input
        ref={input}
        className="pt-input"
        value={value}
        placeholder="Untitled"
        aria-label={fresh ? "New page title" : `Rename “${titleOf(node)}”`}
        maxLength={255}
        spellCheck={false}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
          if (e.key === "Enter") (e.preventDefault(), finish(value));
          // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
          else if (e.key === "Escape") (e.preventDefault(), finish(null));
        }}
        onBlur={() => finish(value, false)}
      />
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
