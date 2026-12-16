// The viewer (lazy): the page's images one at a time (← → between them, Z for 100 %), or a file's preview.
// PDFs render from a checked blob (bytes start with %PDF-, type forced), so a mislabelled file never runs.
import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { ChevronLeft, ChevronRight, Download, Expand, FileIcon, Shrink, X } from "lucide-react";
import type { DocServices } from "../../../types";
import { IconButton } from "./ui";
import { download, fileHref } from "./actions";
import "./lightbox.css";

export interface ViewItem {
  kind: "image" | "pdf" | "none";
  src: string | null;
  download: string | null;
  name: string;
  alt: string;
  caption: string | null;
}

export interface LightboxProps {
  editor: Editor;
  services: Partial<DocServices>;
  /** The image or file the viewer opens on. */
  pos: number;
  onClose(): void;
}

const RENDERABLE = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i;

function imageItem(services: Partial<DocServices>, n: PMNode): ViewItem {
  const src = fileHref(services, n.attrs);
  return { kind: src ? "image" : "none", src, download: fileHref(services, n.attrs, true), name: n.attrs.alt || "Image", alt: n.attrs.alt ?? "", caption: n.attrs.caption ?? null };
}

function fileItem(services: Partial<DocServices>, n: PMNode): ViewItem {
  const mime = String(n.attrs.mime ?? "");
  const kind = mime === "application/pdf" ? "pdf" : RENDERABLE.test(mime) ? "image" : "none";
  return { kind, src: fileHref(services, n.attrs), download: fileHref(services, n.attrs, true), name: n.attrs.name || "File", alt: n.attrs.name ?? "", caption: null };
}

/** The viewer's list: every image of the page (in order) for an image, the file alone for a file. */
export function viewerFor(editor: Editor, services: Partial<DocServices>, pos: number): { items: ViewItem[]; start: number } {
  const node = editor.state.doc.nodeAt(pos);
  if (node?.type.name === "file") return { items: [fileItem(services, node)], start: 0 };
  const items: ViewItem[] = [];
  let start = 0;
  editor.state.doc.descendants((n, p) => {
    if (n.type.name !== "image") return !n.isAtom;
    if (p === pos) start = items.length;
    items.push(imageItem(services, n));
    return false;
  });
  return { items, start };
}

function usePdf(src: string | null): { url: string | null; failed: boolean } {
  const [state, setState] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    if (!src) return setState({ url: null, failed: true });
    let url: string | null = null;
    let gone = false;
    void fetch(src)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then(async (b) => {
        const head = new Uint8Array(await b.slice(0, 5).arrayBuffer());
        if (String.fromCharCode(...head) !== "%PDF-") throw new Error("not a pdf");
        url = URL.createObjectURL(new Blob([b], { type: "application/pdf" }));
        if (!gone) setState({ url, failed: false });
      })
      .catch(() => !gone && setState({ url: null, failed: true }));
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [src]);
  return state;
}

function Pdf({ item }: { item: ViewItem }) {
  const { url, failed } = usePdf(item.src);
  // oxlint-disable-next-line react/iframe-missing-sandbox -- Chrome's PDF viewer does not load in a sandboxed frame
  if (url) return <iframe className="os-lightbox-pdf" src={url} title={item.name} />;
  return <Empty item={item} text={failed ? "This PDF can't be previewed." : "Loading preview…"} />;
}

function Empty({ item, text }: { item: ViewItem; text: string }) {
  return (
    <div className="os-lightbox-empty">
      <FileIcon size={28} aria-hidden="true" />
      <span className="os-lightbox-empty-name">{item.name}</span>
      <span>{text}</span>
      {item.download ? <button type="button" className="btn" onClick={() => download(item.download!, item.name)}><Download aria-hidden="true" />Download</button> : null}
    </div>
  );
}

function Picture({ item, actual, onToggle }: { item: ViewItem; actual: boolean; onToggle(): void }) {
  const [broken, setBroken] = useState(false);
  if (!item.src || broken) return <Empty item={item} text="This image can't be shown." />;
  return <img className="os-lightbox-img" src={item.src} alt={item.alt} draggable={false} onClick={onToggle} onError={() => setBroken(true)} data-zoom={actual ? "actual" : "fit"} />;
}

function trapTab(e: KeyboardEvent, root: HTMLElement): void {
  const els = Array.from(root.querySelectorAll<HTMLElement>("button:not([disabled]), iframe, [tabindex='0']"));
  if (!els.length) return;
  const i = els.indexOf(document.activeElement as HTMLElement);
  const next = e.shiftKey ? (i <= 0 ? els.length - 1 : i - 1) : i === els.length - 1 ? 0 : i + 1;
  e.preventDefault();
  els[next]!.focus();
}

type Run = () => void;

interface ViewerKeyContext {
  many: boolean;
  image: boolean;
  close: Run;
  go(d: number): void;
  zoom: Run;
}

const zoomKey = (v: ViewerKeyContext): Run | null => (v.image ? v.zoom : null);
const VIEWER_KEYS = new Map<string, (v: ViewerKeyContext) => Run | null>([
  ["Escape", (v) => v.close],
  ["ArrowLeft", (v) => (v.many ? () => v.go(-1) : null)],
  ["ArrowRight", (v) => (v.many ? () => v.go(1) : null)],
  ["z", zoomKey],
  ["Z", zoomKey],
]);

const hasModifier = (e: KeyboardEvent): boolean => e.metaKey || e.ctrlKey || e.altKey;

/** Window-level keys while the viewer is open (capture phase, so the editor underneath never sees them). */
function useViewerKeys(root: RefObject<HTMLDivElement | null>, ctx: ViewerKeyContext): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" && root.current) return trapTab(e, root.current);
      const run = VIEWER_KEYS.get(e.key)?.(ctx) ?? null;
      if (!run || hasModifier(e)) return;
      e.preventDefault();
      e.stopPropagation();
      run();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
}

interface BarProps {
  item: ViewItem;
  i: number;
  count: number;
  actual: boolean;
  onZoom: Run;
  onClose: Run;
}

function LightboxBar({ item, i, count, actual, onZoom, onClose }: BarProps) {
  return (
    <div className="os-lightbox-bar">
      <span className="os-lightbox-title">{item.name}</span>
      {count > 1 ? <span className="os-lightbox-count">{i + 1} of {count}</span> : null}
      <span className="os-lightbox-spacer" />
      {item.kind === "image" ? <ZoomButton actual={actual} onZoom={onZoom} /> : null}
      {item.download ? <IconButton tabbable label="Download" icon={<Download size={16} />} onClick={() => download(item.download!, item.name)} /> : null}
      <IconButton tabbable label="Close" keys="Escape" icon={<X size={16} />} onClick={onClose} />
    </div>
  );
}

function ZoomButton({ actual, onZoom }: { actual: boolean; onZoom: Run }) {
  return <IconButton tabbable label={actual ? "Fit to screen" : "Actual size"} keys="z" icon={actual ? <Shrink size={16} /> : <Expand size={16} />} onClick={onZoom} />;
}

function StageContent({ item, i, actual, onZoom }: { item: ViewItem; i: number; actual: boolean; onZoom: Run }) {
  if (item.kind === "image") return <Picture key={i} item={item} actual={actual} onToggle={onZoom} />;
  if (item.kind === "pdf") return <Pdf key={i} item={item} />;
  return <Empty item={item} text="No preview for this file type." />;
}

function LightboxNav({ go }: { go(d: number): void }) {
  return (
    <>
      <span className="os-lightbox-nav is-prev"><IconButton tabbable label="Previous" keys="ArrowLeft" icon={<ChevronLeft size={20} />} onClick={() => go(-1)} /></span>
      <span className="os-lightbox-nav is-next"><IconButton tabbable label="Next" keys="ArrowRight" icon={<ChevronRight size={20} />} onClick={() => go(1)} /></span>
    </>
  );
}

export default function Lightbox({ editor, services, pos, onClose }: LightboxProps) {
  const [{ items, start }] = useState(() => viewerFor(editor, services, pos));
  const [i, setI] = useState(Math.min(Math.max(start, 0), items.length - 1));
  const [actual, setActual] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const item = items[i];
  const many = items.length > 1;
  const go = (d: number) => {
    setI((x) => (x + d + items.length) % items.length);
    setActual(false);
  };
  const zoom = () => setActual((a) => !a);
  useEffect(() => root.current?.focus(), []);
  useEffect(() => {
    if (!item) onClose();
  }, [item, onClose]);
  useViewerKeys(root, { many, image: item?.kind === "image", close: onClose, go, zoom });
  if (!item) return null;
  return createPortal(
    <div ref={root} className="os-lightbox" role="dialog" aria-modal="true" aria-label={item.kind === "image" ? "Image viewer" : "File preview"} tabIndex={-1} data-os-editor-layer="" data-os-popover="">
      <LightboxBar item={item} i={i} count={items.length} actual={actual} onZoom={zoom} onClose={onClose} />
      <div className={`os-lightbox-stage${actual ? " is-actual" : ""}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
        <StageContent item={item} i={i} actual={actual} onZoom={zoom} />
      </div>
      {item.caption ? <div className="os-lightbox-caption">{item.caption}</div> : null}
      {many ? <LightboxNav go={go} /> : null}
    </div>,
    document.body,
  );
}
