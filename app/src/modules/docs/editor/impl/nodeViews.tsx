// Tiptap React node views: thin glue that renders the shared view for a node with live props.
import { NodeViewContent, NodeViewWrapper, type ReactNodeViewProps } from "@tiptap/react";
import { memo, type ComponentType } from "react";
import { viewOf } from "../views/registry";
import type { ContentProps, ViewKit } from "../views/kit";
import { nodeAttrs } from "../../schema/check";
import { liveEdit } from "./viewEdit";

const cache = new Map<string, ComponentType<ReactNodeViewProps>>();
const TEXT_EDITING = new Set(["mathBlock", "diagram"]);

export function nodeViewFor(name: string): ComponentType<ReactNodeViewProps> {
  const hit = cache.get(name);
  if (hit) return hit;
  const entry = viewOf(name)!;
  /** Views read schema-checked attrs (the same object while valid); updateAttributes writes as before. */
  const C = (p: ReactNodeViewProps) => {
    const View = entry.View;
    const editable = p.editor.isEditable;
    const selected = TEXT_EDITING.has(name) ? p.selected || !!p.selectionInside : p.selected;
    return (
      <View
        attrs={nodeAttrs(name, p.node.attrs)}
        selected={selected}
        update={editable ? p.updateAttributes : undefined}
        remove={editable ? p.deleteNode : undefined}
        text={entry.text ? p.node.textContent : undefined}
        getPos={p.getPos}
      />
    );
  };
  C.displayName = `${name}NodeView`;
  cache.set(name, C);
  return C;
}

const LiveContent = memo(function LiveContent({ as, className, style }: ContentProps) {
  return <NodeViewContent as={as as "div"} className={className} style={style} />;
});

/** What every live kit shares: Tiptap's wrapper and content hole, and the editing behaviour (`edit`). */
export const liveKitParts: Pick<ViewKit, "Wrapper" | "Content" | "edit"> = {
  Wrapper: NodeViewWrapper as unknown as ViewKit["Wrapper"],
  Content: LiveContent,
  edit: liveEdit,
};
