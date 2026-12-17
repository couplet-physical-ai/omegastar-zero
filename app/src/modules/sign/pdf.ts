// PDF rendering with pdf.js, loaded on first use so the rest of the app does not carry it.

export interface PdfPage {
  /** Size at scale 1, in PDF points. */
  width: number;
  height: number;
  /** Draws the page into `canvas` at `scale` (CSS pixels per point); `ratio` is the device pixel ratio. */
  render: (canvas: HTMLCanvasElement, scale: number, ratio: number) => Promise<void>;
}

export interface PdfFile {
  pageCount: number;
  page: (number: number) => Promise<PdfPage>;
  destroy: () => void;
}

/** Opens PDF bytes. The worker comes from the bundle as its own file, the Vite way. */
export async function openPdf(bytes: Uint8Array): Promise<PdfFile> {
  const [pdfjs, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  if (!pdfjs.GlobalWorkerOptions.workerSrc) pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  // pdf.js takes ownership of the buffer it is given, so hand it a copy.
  const task = pdfjs.getDocument({ data: bytes.slice() });
  const doc = await task.promise;
  return {
    pageCount: doc.numPages,
    async page(number) {
      const page = await doc.getPage(number);
      const base = page.getViewport({ scale: 1 });
      return {
        width: base.width,
        height: base.height,
        async render(canvas, scale, ratio) {
          const viewport = page.getViewport({ scale: scale * ratio });
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          await page.render({ canvas, viewport }).promise;
        },
      };
    },
    destroy: () => void task.destroy(),
  };
}
