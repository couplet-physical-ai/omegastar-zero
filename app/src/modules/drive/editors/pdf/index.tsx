// The PDF editor: EmbedPDF (pdfium in a worker) in headless mode, its pages in our scroller, its actions in the OMZ
// toolbar. Annotations live in the file's room (sync.ts) and Save writes them into the PDF. Loaded only when a PDF
// opens; the wasm and fonts come from OMZ (assets.ts).
import { createPluginRegistration, type PluginRegistry } from "@embedpdf/core";
import { EmbedPDF } from "@embedpdf/core/react";
import type { FontFallbackConfig } from "@embedpdf/engines/pdfium";
import { ignore, type PdfEngine, type PdfErrorReason, type TaskError } from "@embedpdf/models";
import { AnnotationPlugin, AnnotationPluginPackage, LockModeType, type AnnotationEvent } from "@embedpdf/plugin-annotation/react";
import { DocumentContent, DocumentManagerPlugin, DocumentManagerPluginPackage } from "@embedpdf/plugin-document-manager/react";
import { ExportPluginPackage } from "@embedpdf/plugin-export/react";
import { InteractionManagerPluginPackage } from "@embedpdf/plugin-interaction-manager/react";
import { RenderPluginPackage } from "@embedpdf/plugin-render/react";
import { RotatePluginPackage } from "@embedpdf/plugin-rotate/react";
import { ScrollPluginPackage } from "@embedpdf/plugin-scroll/react";
import { SearchPluginPackage } from "@embedpdf/plugin-search/react";
import { SelectionPluginPackage } from "@embedpdf/plugin-selection/react";
import { TilingPluginPackage } from "@embedpdf/plugin-tiling/react";
import { ViewportPluginPackage } from "@embedpdf/plugin-viewport/react";
import { ZoomMode, ZoomPluginPackage } from "@embedpdf/plugin-zoom/react";
import { useEffect, useState } from "react";

import { Spinner } from "../../../../ui";
import type { OfficeEditorProps } from "../shared/types";
import { fontFallback, wasmUrl } from "./assets";
import { tuneTools } from "./tools";
import { DOCUMENT, Viewer } from "./Viewer";
import "./pdf.css";

// Started when a PDF opens, not when Drive preloads this chunk on hover.
// The engine's worker code and the wasm load at once; the wasm is fetched once per page life, as a blob.
let workerEngine: Promise<typeof import("@embedpdf/engines/pdfium-worker-engine")> | null = null;
let wasmBlob: Promise<string> | null = null;
const wasmBlobUrl = (): Promise<string> =>
  (wasmBlob ??= fetch(wasmUrl())
    .then((response) => {
      if (!response.ok) throw new Error(`The PDF engine did not load (${response.status}).`);
      return response.arrayBuffer();
    })
    .then((bytes) => URL.createObjectURL(new Blob([bytes], { type: "application/wasm" })))
    .catch((error: unknown) => {
      wasmBlob = null;
      throw error;
    }));

const engineCode = () =>
  (workerEngine ??= import("@embedpdf/engines/pdfium-worker-engine").catch((error: unknown) => {
    workerEngine = null;
    throw error;
  }));

let fonts: FontFallbackConfig | null = null;
const fontConfig = (): FontFallbackConfig => (fonts ??= fontFallback());

/** EmbedPDF's pdfium in a worker, with our wasm and fonts (its own hook would fall back to a CDN for either). */
const makeEngine = (): Promise<PdfEngine> =>
  Promise.all([engineCode(), wasmBlobUrl()]).then(([{ createPdfiumEngine }, url]) => createPdfiumEngine(url, { fontFallback: fontConfig() }));

/** The engine `warmEngine` started for the PDF about to open, until its editor takes it. */
let spare: Promise<PdfEngine> | null = null;

/**
 * Starts the engine of a PDF that is opening: the worker's code, the wasm and the worker itself.
 * The frame calls it when the file opens, beside the room and the file's content, not on hover.
 */
export function warmEngine(): Promise<void> {
  const made = (spare ??= makeEngine());
  made.catch(() => {
    if (spare === made) spare = null;
  });
  return made.then(
    () => undefined,
    () => undefined,
  );
}

const destroy = (engine: PdfEngine) => engine.closeAllDocuments().wait(() => engine.destroy?.(), ignore);

function useEngine(): { engine: PdfEngine | null; error: Error | null } {
  const [state, setState] = useState<{ engine: PdfEngine | null; error: Error | null }>({ engine: null, error: null });
  useEffect(() => {
    let live = true;
    let made: PdfEngine | null = null;
    const taken = spare ?? makeEngine();
    spare = null;
    taken.then(
      (engine) => {
        if (!live) return destroy(engine);
        made = engine;
        setState({ engine, error: null });
      },
      (error: unknown) => live && setState({ engine: null, error: error instanceof Error ? error : new Error(String(error)) }),
    );
    return () => {
      live = false;
      if (made) destroy(made);
    };
  }, []);
  return state;
}

/** Tells the frame once the PDF shows and takes input. */
function Usable({ usable }: { usable: (() => void) | undefined }) {
  useEffect(() => usable?.(), [usable]);
  return null;
}

const reasonOf = (problem: TaskError<PdfErrorReason>): string => (problem.type === "abort" ? "" : problem.reason.message);

function authorOf(props: OfficeEditorProps): string {
  const user = (props.awareness.getLocalState() as { user?: { name?: unknown } } | null)?.user;
  return typeof user?.name === "string" && user.name ? user.name : "OMZ";
}

export default function PdfEditor(props: OfficeEditorProps) {
  const { engine, error } = useEngine();
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Fixed for the editor's life: a new permission or person remounts it.
  const [plugins] = useState(() => [
      createPluginRegistration(DocumentManagerPluginPackage, { maxDocuments: 1 }),
      createPluginRegistration(ViewportPluginPackage, { viewportGap: props.compact ? 8 : 16 }),
      createPluginRegistration(ScrollPluginPackage, { defaultPageGap: props.compact ? 8 : 12 }),
      createPluginRegistration(RenderPluginPackage),
      createPluginRegistration(TilingPluginPackage, { tileSize: 768, overlapPx: 2.5, extraRings: 0 }),
      createPluginRegistration(ZoomPluginPackage, { defaultZoomLevel: props.compact ? ZoomMode.FitWidth : ZoomMode.Automatic, minZoom: 0.25, maxZoom: 4 }),
      createPluginRegistration(SearchPluginPackage, { showAllResults: true }),
      createPluginRegistration(InteractionManagerPluginPackage),
      createPluginRegistration(SelectionPluginPackage),
      createPluginRegistration(RotatePluginPackage),
      createPluginRegistration(ExportPluginPackage),
      createPluginRegistration(AnnotationPluginPackage, {
        annotationAuthor: authorOf(props),
        autoOpenLinks: false,
        deactivateToolAfterCreate: false,
        selectAfterCreate: true,
        // A viewer sees every annotation and cannot touch one.
        ...(props.readOnly ? { locked: { type: LockModeType.All } } : {}),
      }),
  ]);

  /** Opens the file once the plugins run, after listening for its annotations so the first load is not missed. */
  const open = async (registry: PluginRegistry) => {
    const annotations = registry.getPlugin<AnnotationPlugin>(AnnotationPlugin.id)?.provides?.();
    if (annotations) tuneTools(annotations);
    const off = annotations?.onAnnotationEvent((event: AnnotationEvent) => {
      if (event.type === "loaded") {
        off?.();
        setLoaded(true);
      }
    });
    const manager = registry.getPlugin<DocumentManagerPlugin>(DocumentManagerPlugin.id)?.provides?.();
    manager?.openDocumentBuffer({ buffer: props.bytes.slice().buffer, name: props.item.name, documentId: DOCUMENT }).wait(
      (opened) => opened.task.wait(() => undefined, (problem) => setFailed(reasonOf(problem))),
      (problem) => setFailed(reasonOf(problem)),
    );
  };

  if (failed !== null || error) return <div className="pdfe-state">This PDF did not open. {failed || error?.message || ""}</div>;
  if (!engine)
    return (
      <div className="pdfe-state">
        <Spinner label="Opening the PDF" />
      </div>
    );
  return (
    <EmbedPDF engine={engine} plugins={plugins} onInitialized={open}>
      {({ activeDocumentId }) =>
        activeDocumentId ? (
          <DocumentContent documentId={activeDocumentId}>
            {({ isLoaded, isError }) =>
              isError ? (
                <div className="pdfe-state">This PDF did not open.</div>
              ) : isLoaded && props.synced !== false ? (
                // The document opens beside the room's sync; its annotations join the room once it has synced.
                <>
                  <Viewer {...props} annotationsLoaded={loaded} />
                  <Usable usable={props.usable} />
                </>
              ) : (
                <div className="pdfe-state">
                  <Spinner label="Opening the PDF" />
                </div>
              )
            }
          </DocumentContent>
        ) : (
          <div className="pdfe-state">
            <Spinner label="Opening the PDF" />
          </div>
        )
      }
    </EmbedPDF>
  );
}
