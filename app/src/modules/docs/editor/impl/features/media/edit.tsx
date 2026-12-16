// The live image and embed glue, kept out of static paint (the live kit's `edit`, impl/viewEdit.tsx): the viewer,
// handles shown while selected, hovered or dragging, the caption slot and the size written back once.
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent, type SyntheticEvent } from "react";
import { figcaption, ImageFrame, type CaptionProps, type ImageEditProps } from "../../../views/media";
import { useKit, type ViewProps } from "../../../views/kit";
import type { NodeAttrsMap } from "../../../../schema/types";
import { loadChrome } from "./lazy";

type ImageAttrs = NodeAttrsMap["image"];

const Handles = lazy(() => loadChrome().then((m) => ({ default: m.ImageHandles })));
const LazyCaption = lazy(() => loadChrome().then((m) => ({ default: m.Caption })));
export const EmbedHandle = lazy(() => loadChrome().then((m) => ({ default: m.EmbedHandle })));

/** Asks the media overlay to open the viewer for the node at `pos` (a DOM event, so views need no editor). */
function requestView(el: Element, pos: number | undefined): void {
  if (pos !== undefined) el.dispatchEvent(new CustomEvent("os-media-view", { bubbles: true, detail: { pos } }));
}

/** The viewer opens on a double click while editable and on a click while read-only; never from a `skip` target. */
export function viewer(editable: boolean, getPos: (() => number | undefined) | undefined, skip?: string) {
  const view = (e: MouseEvent<HTMLElement>) => {
    if (!skip || !(e.target as Element).closest(skip)) requestView(e.currentTarget, getPos?.());
  };
  return editable ? { onDoubleClick: view } : { onClick: view };
}

/** An image stored without its size takes the file's shape once, and the editor writes the size back. */
function sizeOnce(img: HTMLImageElement, update: (a: Partial<ImageAttrs>) => void) {
  if (img.naturalWidth > 0 && img.naturalHeight > 0) update({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight });
}

/** Hover is read from the frame itself, as the frame's own pointer handlers did. */
function useHover(frame: ImageEditProps["frame"]): boolean {
  const [hover, setHover] = useState(false);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const on = () => setHover(true);
    const off = () => setHover(false);
    el.addEventListener("pointerenter", on);
    el.addEventListener("pointerleave", off);
    return () => {
      el.removeEventListener("pointerenter", on);
      el.removeEventListener("pointerleave", off);
    };
  }, [frame]);
  return hover;
}

function ImageEdit({ selected, dragging, ...handles }: ImageEditProps) {
  const hover = useHover(handles.frame);
  if (!selected && !hover && !dragging) return null;
  return (
    <Suspense fallback={null}>
      <Handles {...handles} />
    </Suspense>
  );
}

function Caption(props: CaptionProps) {
  return (
    <Suspense fallback={figcaption(props.attrs)}>
      <LazyCaption {...props} />
    </Suspense>
  );
}

/** The image's frame and caption in the live editor: the same DOM as static paint, plus the editing glue. */
export function Image({ attrs, selected, update, getPos }: ViewProps<ImageAttrs>) {
  const { editable } = useKit();
  const frame = useRef<HTMLDivElement>(null);
  const [dragW, setDragW] = useState<number | null>(null);
  const edit = editable ? update : undefined;
  const onLoad = edit && !attrs.naturalWidth ? (e: SyntheticEvent<HTMLImageElement>) => sizeOnce(e.currentTarget, edit) : undefined;
  return (
    <>
      <ImageFrame attrs={attrs} width={dragW} frame={frame} on={viewer(editable, getPos)} onLoad={onLoad}>
        {edit ? <ImageEdit attrs={attrs} frame={frame} selected={selected} dragging={dragW !== null} onPreview={setDragW} update={edit} /> : null}
      </ImageFrame>
      {edit ? <Caption attrs={attrs} update={edit} /> : figcaption(attrs)}
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
