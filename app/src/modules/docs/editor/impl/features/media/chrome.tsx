// Editing chrome drawn inside media views (through the live kit's `edit`, impl/features/media/edit.tsx, so static
// paint never loads it): side handles that resize an image, the in-place caption field, the embed height handle.
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import type { CaptionProps, EmbedHandleProps, ImageHandlesProps } from "../../../views/media";
import "./chrome.css";

const MIN_IMAGE = 48;
const SNAP = 10;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Width available to the image: its container's content box (half of it when text wraps around). */
function maxWidth(frame: HTMLElement, align: string): number {
  const box = frame.closest(".os-node")?.parentElement;
  if (!box) return 4000;
  const cs = getComputedStyle(box);
  const w = box.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0");
  return Math.max(MIN_IMAGE, Math.round(align.startsWith("wrap") ? w / 2 : w));
}

function snap(w: number, max: number, natural: number | null): number {
  if (max - w < SNAP) return max;
  if (natural && Math.abs(w - natural) < SNAP && natural <= max) return natural;
  return Math.round(w);
}

/** Pointer drag with capture (the iframe or text below never steals it); `onEnd` gets the last value. */
function drag(e: ReactPointerEvent<HTMLElement>, onMove: (dx: number, dy: number) => void, onEnd: () => void): void {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const el = e.currentTarget;
  const x0 = e.clientX;
  const y0 = e.clientY;
  el.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => onMove(ev.clientX - x0, ev.clientY - y0);
  const up = () => {
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
    onEnd();
  };
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}

export function ImageHandles({ attrs, frame, onPreview, update }: ImageHandlesProps) {
  const [live, setLive] = useState<number | null>(null);
  if (attrs.align === "wide" || attrs.align === "full") return null;
  const ratio = attrs.naturalWidth && attrs.naturalHeight ? attrs.naturalHeight / attrs.naturalWidth : null;
  const begin = (side: 1 | -1) => (e: ReactPointerEvent<HTMLElement>) => {
    const el = frame.current;
    if (!el) return;
    const w0 = el.getBoundingClientRect().width;
    const max = maxWidth(el, attrs.align);
    const factor = attrs.align === "center" ? 2 : 1;
    let w = w0;
    drag(e, (dx) => {
      w = snap(clamp(w0 + side * factor * dx, MIN_IMAGE, max), max, attrs.naturalWidth);
      setLive(w);
      onPreview(w);
    }, () => {
      setLive(null);
      onPreview(null);
      if (Math.round(w) !== Math.round(w0)) update({ width: clamp(Math.round(w), 16, 4000) });
    });
  };
  return (
    <>
      <span className="os-image-handle is-left" aria-hidden="true" onPointerDown={begin(-1)} />
      <span className="os-image-handle is-right" aria-hidden="true" onPointerDown={begin(1)} />
      {live !== null ? <span className="os-media-readout">{ratio ? `${Math.round(live)} × ${Math.round(live * ratio)}` : `${Math.round(live)} px`}</span> : null}
    </>
  );
}

function refocus(el: Element | null): void {
  const host = el?.closest(".ProseMirror") as (Element & { editor?: { view: { focus(): void } } }) | null;
  host?.editor?.view.focus();
}

let captionFor: string | null = null;
const captionSubs = new Set<() => void>();

/** Opens (blockId) or closes (null) the in-place caption field of an image. */
export function editCaption(blockId: string | null): void {
  captionFor = blockId;
  for (const fn of captionSubs) fn();
}

function subscribeCaption(fn: () => void): () => void {
  captionSubs.add(fn);
  return () => captionSubs.delete(fn);
}

function useCaptionEditing(blockId: string | null | undefined): boolean {
  const read = () => !!blockId && captionFor === blockId;
  return useSyncExternalStore(subscribeCaption, read, read);
}

/** The figcaption, or the caption field while "Add/Edit caption" is on for this image. */
export function Caption({ attrs, update }: CaptionProps) {
  const editing = useCaptionEditing(attrs.blockId);
  if (editing) return <CaptionEditor value={attrs.caption ?? ""} onDone={(caption) => update({ caption })} />;
  return attrs.caption ? <figcaption>{attrs.caption}</figcaption> : null;
}

interface CaptionEditorProps {
  value: string;
  onDone(next: string | null): void;
}

function CaptionEditor({ value, onDone }: CaptionEditorProps) {
  const [v, setV] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- listed on purpose to re-run when they change
  }, [v]);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const host = ref.current;
    editCaption(null);
    const next = v.replace(/\s+/g, " ").trim().slice(0, 2000);
    if (save && next !== value.trim()) onDone(next || null);
    refocus(host);
  };
  return (
    <textarea
      ref={ref}
      className="os-image-caption-field"
      value={v}
      rows={1}
      maxLength={2000}
      autoFocus
      aria-label="Caption"
      placeholder="Add a caption"
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
    />
  );
}

export function EmbedHandle({ frame, onPreview, update }: EmbedHandleProps) {
  const [live, setLive] = useState<number | null>(null);
  const begin = (e: ReactPointerEvent<HTMLElement>) => {
    const el = frame.current;
    if (!el) return;
    const h0 = el.getBoundingClientRect().height;
    let h = h0;
    drag(e, (_dx, dy) => {
      h = Math.round(clamp(h0 + dy, 120, 2000));
      setLive(h);
      onPreview(h);
    }, () => {
      setLive(null);
      onPreview(null);
      if (Math.round(h) !== Math.round(h0)) update({ height: h });
    });
  };
  return (
    <>
      <span className="os-embed-handle" aria-hidden="true" onPointerDown={begin} onDoubleClick={() => update({ height: null })} />
      {live !== null ? <span className="os-media-readout">{live} px</span> : null}
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
