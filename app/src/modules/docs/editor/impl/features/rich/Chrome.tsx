// Lazy editing chrome of the rich feature: floating bars, column resize handles and the panel/code/include popovers.
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Editor } from "@tiptap/core";
import type { OverlayProps } from "../types";
import { domPos, locateNode, type Located } from "./live";
import type { Pop } from "./Overlay";
import { PanelMenu } from "./PanelMenu";
import { CodeMenu } from "./CodeMenu";
import { IncludePicker } from "./IncludePicker";
import { AtomBar, ColumnsBar } from "./Bars";
import { ColumnHandles } from "./ColumnHandles";

const keys = new WeakMap<Pop, number>();
let nextKey = 0;
/** A fresh menu (focus, search, active row) per request, stable while remote edits shift positions. */
function popKey(pop: Pop): number {
  if (!keys.has(pop)) keys.set(pop, (nextKey += 1));
  return keys.get(pop)!;
}

function CloseNow({ close }: { close(): void }) {
  useEffect(close, [close]);
  return null;
}

function PopLayer({ editor, ctx, pop, close }: { editor: Editor; ctx: OverlayProps["ctx"]; pop: Pop; close(): void }) {
  if (pop.kind === "include") return <IncludePicker key={popKey(pop)} editor={editor} services={ctx.services} pageId={ctx.pageId} anchor={pop.anchor} editPos={pop.editPos} onClose={close} />;
  const type = pop.kind === "panel" ? "panel" : "codeBlock";
  const target = locateNode(editor, pop.getPos?.() ?? domPos(editor.view, pop.el, type), type);
  if (!target || !pop.el.isConnected) return <CloseNow close={close} />;
  const Menu = pop.kind === "panel" ? PanelMenu : CodeMenu;
  return <Menu key={popKey(pop)} editor={editor} anchor={pop.el} target={target} onClose={close} />;
}

interface ChromeProps {
  editor: Editor;
  ctx: OverlayProps["ctx"];
  bar: Located | null;
  barRef: RefObject<HTMLDivElement | null>;
  onDismiss(): void;
  cols: Located | null;
  clearHover(): void;
  pop: Pop | null;
  setPop: Dispatch<SetStateAction<Pop | null>>;
  close(): void;
}

export function Chrome({ editor, ctx, bar, barRef, onDismiss, cols, clearHover, pop, setPop, close }: ChromeProps) {
  const openPicker = (pos: number) => setPop({ kind: "include", anchor: editor.view.nodeDOM(pos) as HTMLElement, editPos: pos });
  const barProps = bar ? { editor, target: bar, barRef, onDismiss } : null;
  return (
    <>
      {barProps ? barProps.target.node.type.name === "columns" ? <ColumnsBar {...barProps} /> : <AtomBar {...barProps} services={ctx.services} openPicker={openPicker} /> : null}
      {cols ? <ColumnHandles editor={editor} target={cols} onLeave={clearHover} /> : null}
      {pop ? <PopLayer editor={editor} ctx={ctx} pop={pop} close={close} /> : null}
    </>
  );
}
