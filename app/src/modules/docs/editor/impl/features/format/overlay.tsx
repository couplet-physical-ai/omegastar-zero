// The format feature's UI (lazy: the editor paints without it): toolbar, selection bubble, link card and form.
import type { OverlayProps } from "../types";
import { Bubble } from "./bubble/Bubble";
import { LinkMenu } from "./links/LinkMenu";
import { Toolbar } from "./toolbar/Toolbar";
import "./format.css";

export default function FormatOverlay({ editor, ctx, toolbarSlot }: OverlayProps) {
  return (
    <>
      {toolbarSlot && !ctx.readOnly() ? <Toolbar editor={editor} slot={toolbarSlot} /> : null}
      <Bubble editor={editor} ctx={ctx} />
      <LinkMenu editor={editor} ctx={ctx} />
    </>
  );
}
