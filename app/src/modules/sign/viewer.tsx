import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";

import { Button, Skeleton } from "../../ui";
import { errorText } from "./api";
import { type PdfFile, type PdfPage, openPdf } from "./pdf";

export interface LoadedPdf {
  file: PdfFile | null;
  error: unknown;
  retry: () => void;
}

/** Fetches and opens a PDF; `key` names it, so a new key loads again. */
export function usePdf(load: () => Promise<Uint8Array>, key: string): LoadedPdf {
  const [state, setState] = useState<{ key: string; file: PdfFile | null; error: unknown }>({ key: "", file: null, error: null });
  const [round, setRound] = useState(0);
  const loadKey = `${key}#${round}`;
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  useEffect(() => {
    let live = true;
    let opened: PdfFile | null = null;
    latest
      .current()
      .then(openPdf)
      .then(
        (file) => {
          opened = file;
          if (live) setState({ key: loadKey, file, error: null });
          else file.destroy();
        },
        (error: unknown) => live && setState({ key: loadKey, file: null, error }),
      );
    return () => {
      live = false;
      opened?.destroy();
    };
  }, [loadKey]);
  const current = state.key === loadKey;
  return { file: current ? state.file : null, error: current ? state.error : null, retry: () => setRound((n) => n + 1) };
}

/** The width of an element, following resizes. */
function useWidth<T extends HTMLElement>(): [Ref<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => setWidth(Math.floor(element.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export interface PageSlotProps {
  number: number;
  /** Rendered width in CSS pixels. */
  width: number;
}

interface PageViewProps {
  file: PdfFile;
  number: number;
  width: number;
  label: string;
  overlay?: (slot: PageSlotProps) => ReactNode;
}

function PageView({ file, number, width, label, overlay }: PageViewProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [page, setPage] = useState<PdfPage | null>(null);
  useEffect(() => {
    let live = true;
    file.page(number).then((found) => live && setPage(found), () => undefined);
    return () => {
      live = false;
    };
  }, [file, number]);
  useEffect(() => {
    if (!page || !canvas.current || width <= 0) return undefined;
    const timer = setTimeout(() => {
      if (canvas.current) void page.render(canvas.current, width / page.width, Math.min(2, window.devicePixelRatio || 1)).catch(() => undefined);
    }, 60);
    return () => clearTimeout(timer);
  }, [page, width]);
  const ratio = page ? `${page.width} / ${page.height}` : "612 / 792";
  return (
    <div className="sign-sheet" style={{ aspectRatio: ratio }} data-page={number}>
      <canvas ref={canvas} className="sign-sheet__canvas" role="img" aria-label={label} />
      {overlay ? overlay({ number, width }) : null}
    </div>
  );
}

export interface PdfPagesProps {
  pdf: LoadedPdf;
  title: string;
  /** Things drawn over each page, positioned in percent. */
  overlay?: (slot: PageSlotProps) => ReactNode;
}

/** Every page of a PDF stacked vertically, each scaled to the column width. */
export function PdfPages({ pdf, title, overlay }: PdfPagesProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  let body: ReactNode;
  if (pdf.error) {
    body = (
      <div className="sign-error" role="alert">
        <span>The PDF could not be shown. {errorText(pdf.error)}</span>
        <Button size="sm" onClick={pdf.retry}>
          Try again
        </Button>
      </div>
    );
  } else if (!pdf.file) {
    body = (
      <div className="sign-sheet sign-sheet--loading" aria-busy="true" aria-label="Loading the PDF">
        <Skeleton height="100%" />
      </div>
    );
  } else {
    const count = pdf.file.pageCount;
    body = Array.from({ length: count }, (_, index) => (
      <PageView key={index + 1} file={pdf.file as PdfFile} number={index + 1} width={width} label={`${title}, page ${index + 1} of ${count}`} overlay={overlay} />
    ));
  }
  return (
    <div className="sign-pages" ref={ref}>
      {body}
    </div>
  );
}
