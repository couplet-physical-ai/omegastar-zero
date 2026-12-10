import { useMemo, useRef, type CSSProperties, type DragEvent, type ReactNode } from "react";
import { Icon } from "../../ui";
import { buildPageTree, planPageMove, type DropPlacement, type PageNode } from "./tree";
import type { Page } from "./types";

interface PageTreeProps {
  pages: Page[];
  selectedId?: string;
  onOpen: (page: Page) => void;
  /** Drag and drop to reorder; without it (people who only read the space) the tree only opens pages. */
  onMove?: (moves: ReturnType<typeof planPageMove>) => void;
}

export function PageTree({ pages, selectedId, onOpen, onMove }: PageTreeProps) {
  const draggedId = useRef("");
  const tree = useMemo(() => buildPageTree(pages), [pages]);
  const drop = (event: DragEvent, targetId: string | null, placement: DropPlacement) => {
    event.preventDefault();
    event.stopPropagation();
    const id = event.dataTransfer.getData("text/plain") || draggedId.current;
    draggedId.current = "";
    if (id && onMove) onMove(planPageMove(pages, id, targetId, placement));
  };

  const renderNode = (node: PageNode, depth: number): ReactNode => (
    <li key={node.id} className="docs-tree__node">
      <div className={`docs-tree__row${node.id === selectedId ? " is-active" : ""}`} style={{ "--tree-depth": depth } as CSSProperties}
        {...(onMove ? {
          draggable: true,
          onDragStart: (event: DragEvent) => { draggedId.current = node.id; event.dataTransfer.setData("text/plain", node.id); event.dataTransfer.effectAllowed = "move"; },
          onDragEnd: () => { draggedId.current = ""; },
          onDragOver: (event: DragEvent) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; },
          onDrop: (event: DragEvent) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            const offset = (event.clientY - bounds.top) / Math.max(bounds.height, 1);
            drop(event, node.id, offset < 0.25 ? "before" : offset > 0.75 ? "after" : "inside");
          },
        } : {})}
      >
        <button type="button" className="docs-tree__link" aria-current={node.id === selectedId ? "page" : undefined} onClick={() => onOpen(node)} title={node.title}>
          <span className="docs-tree__glyph" aria-hidden="true"><Icon name="doc" size={13} /></span>
          <span>{node.title || "Untitled page"}</span>
        </button>
      </div>
      {node.children.length > 0 && <ul className="docs-tree__list">{node.children.map((child) => renderNode(child, depth + 1))}</ul>}
    </li>
  );

  return (
    <div className="docs-tree-wrap">
      {tree.length ? <ul className="docs-tree__list" aria-label="Pages">{tree.map((node) => renderNode(node, 0))}</ul> : <p className="docs-tree__empty">No pages yet.</p>}
      {onMove ? (
        <div className="docs-tree__root-drop" onDragOver={(event) => { event.preventDefault(); }} onDrop={(event) => drop(event, null, "root")}>
          <span>Drop here to move to top level</span>
        </div>
      ) : null}
    </div>
  );
}
