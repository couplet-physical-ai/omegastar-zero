// What a file looks like in the app: images, PDFs, text, and the engine's picture for everything else.
// Office files have no editor yet, so they show their picture and a Download button.
import { type ReactNode, useEffect, useRef, useState } from "react";

import { api } from "../../api/client";
import { useAuthedSrc } from "../../api/useAuthedSrc";
import { useLoad } from "../../shell/useLoad";
import { Button, Skeleton, useToast } from "../../ui";
import { type PdfFile, openPdf } from "../sign/pdf";
import { contentPath, driveApi, errorText, isCode, previewPath } from "./api";
import { readContent } from "./editors";
import { fileType, isOffice } from "./format";
import { download, ErrorLine, FileIcon } from "./parts";
import type { DriveItem } from "./types";

/** A PDF's pages stacked, each as wide as the column. */
function PdfPreview({ item }: { item: DriveItem }) {
  const [file, setFile] = useState<{ etag: string; pdf: PdfFile } | null>(null);
  const [failed, setFailed] = useState<{ etag: string; error: unknown } | null>(null);
  const [round, setRound] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const etag = `${item.id}/${item.etag ?? ""}/${round}`;
  useEffect(() => {
    let live = true;
    let opened: PdfFile | null = null;
    readContent(item.id)
      .then(openPdf)
      .then(
        (pdf) => {
          opened = pdf;
          if (live) setFile({ etag, pdf });
          else pdf.destroy();
        },
        (failure: unknown) => live && setFailed({ etag, error: failure }),
      );
    return () => {
      live = false;
      opened?.destroy();
    };
  }, [item.id, etag]);
  useEffect(() => {
    const element = box.current;
    if (!element) return undefined;
    const measure = () => setWidth(Math.floor(element.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const pdf = file?.etag === etag ? file.pdf : null;
  const error = failed?.etag === etag ? failed.error : null;
  let body: ReactNode;
  if (error) body = <ErrorLine onRetry={() => setRound((n) => n + 1)}>The PDF could not be shown. {errorText(error)}</ErrorLine>;
  else if (!pdf) body = <Skeleton height={480} />;
  else body = Array.from({ length: pdf.pageCount }, (_, index) => <PdfPage key={index + 1} pdf={pdf} number={index + 1} width={width} label={`${item.name}, page ${index + 1} of ${pdf.pageCount}`} />);
  return (
    <div className="drive-pdf" ref={box}>
      {body}
    </div>
  );
}

function PdfPage({ pdf, number, width, label }: { pdf: PdfFile; number: number; width: number; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState("612 / 792");
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void pdf.page(number).then((page) => {
      if (!live) return;
      setRatio(`${page.width} / ${page.height}`);
      if (width <= 0) return;
      timer = setTimeout(() => {
        if (canvas.current) void page.render(canvas.current, width / page.width, Math.min(2, window.devicePixelRatio || 1)).catch(() => undefined);
      }, 40);
    }, () => undefined);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [pdf, number, width]);
  return (
    <div className="drive-pdf__page" style={{ aspectRatio: ratio }}>
      <canvas ref={canvas} role="img" aria-label={label} />
    </div>
  );
}

function TextPreview({ item }: { item: DriveItem }) {
  const loaded = useLoad(() => driveApi.text(item.id), `${item.id}/${item.etag ?? ""}`);
  if (loaded.error && !loaded.data) {
    if (isCode(loaded.error, "drive_not_text")) return <NoPreview item={item} />;
    return <ErrorLine onRetry={loaded.reload}>The text could not be shown. {errorText(loaded.error)}</ErrorLine>;
  }
  if (!loaded.data) return <Skeleton height={240} />;
  return (
    <div className="drive-text">
      <pre>{loaded.data.text}</pre>
      {loaded.data.truncated ? <p className="drive-muted drive-small">This is the start of the file. Download it to see all of it.</p> : null}
    </div>
  );
}

/** The file's picture (Drive's preview, or the image itself); `fallback` stands in while it loads and if it breaks. */
export function ImagePreview({ item, size = 1024, fallback }: { item: DriveItem; size?: number; fallback?: ReactNode }) {
  const src = useAuthedSrc(item.has_preview ? previewPath(item.id, size) : contentPath(item.id));
  const [broken, setBroken] = useState(false);
  if (broken) return fallback ?? <NoPreview item={item} />;
  if (!src) return fallback ?? <Skeleton height={360} />;
  return (
    <div className="drive-image">
      <img src={src} alt={item.name} onError={() => setBroken(true)} />
    </div>
  );
}

function NoPreview({ item, note, compact = false }: { item: DriveItem; note?: string; compact?: boolean }) {
  const toast = useToast();
  return (
    <div className={compact ? "drive-nopreview drive-nopreview--compact" : "drive-nopreview"}>
      {compact ? null : <FileIcon item={item} size={40} />}
      <p>{note ?? "There is no preview of this file."}</p>
      <Button
        variant="primary"
        icon="download"
        onClick={() => void download(item).catch((failure: unknown) => toast({ message: "The download did not start", hint: errorText(failure), tone: "error" }))}
      >
        Download
      </Button>
    </div>
  );
}

/** The preview of `item` by its type. */
export function Preview({ item }: { item: DriveItem }) {
  const type = fileType(item);
  if (type === "image") return <ImagePreview item={item} />;
  if (type === "pdf") return <PdfPreview key={item.id} item={item} />;
  if (type === "text") return <TextPreview item={item} />;
  if ((type === "video" || type === "audio") && !api.needsBlobUrl()) {
    const src = api.url(contentPath(item.id));
    return <div className="drive-media">{type === "video" ? <video controls preload="metadata" src={src} /> : <audio controls preload="metadata" src={src} />}</div>;
  }
  if (isOffice(type)) {
    return (
      <div className="drive-stack">
        {item.has_preview ? <ImagePreview item={item} /> : null}
        <NoPreview item={item} compact={item.has_preview} note={item.has_preview ? "A picture of the first page. Download the file to open or change it." : "Download the file to open or change it."} />
      </div>
    );
  }
  if (item.has_preview) return <ImagePreview item={item} />;
  return <NoPreview item={item} />;
}
