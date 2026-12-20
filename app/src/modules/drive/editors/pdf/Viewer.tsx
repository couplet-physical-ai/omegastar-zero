// The open PDF: pages in our scroller, the search bar, the menu on a selected annotation, and the wiring
// of the OMZ toolbar, Save and the room to EmbedPDF's plugins.
import { PdfAnnotationSubtype, getContrastStrokeColor, type PdfAnnotationObject, type PdfLinkAnnoObject, type PdfTextAnnoObject } from "@embedpdf/models";
import {
  AnnotationLayer,
  LockModeType,
  createRenderer,
  useAnnotation,
  useAnnotationCapability,
  type AnnotationRendererProps,
  type AnnotationSelectionMenuProps,
} from "@embedpdf/plugin-annotation/react";
import { useExportCapability } from "@embedpdf/plugin-export/react";
import { PagePointerProvider } from "@embedpdf/plugin-interaction-manager/react";
import { RenderLayer } from "@embedpdf/plugin-render/react";
import { Rotate, useRotateCapability } from "@embedpdf/plugin-rotate/react";
import { Scroller, useScroll, useScrollCapability } from "@embedpdf/plugin-scroll/react";
import { SearchLayer, useSearch, useSearchCapability } from "@embedpdf/plugin-search/react";
import { SelectionLayer } from "@embedpdf/plugin-selection/react";
import { TilingLayer } from "@embedpdf/plugin-tiling/react";
import { Viewport } from "@embedpdf/plugin-viewport/react";
import { ZoomGestureWrapper, ZoomMode, useZoom, useZoomCapability } from "@embedpdf/plugin-zoom/react";
import { useDocumentState } from "@embedpdf/core/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ChangeEvent, type KeyboardEvent } from "react";
import type * as Y from "yjs";

import { openExternal } from "../../../../api/external";
import { IconButton, Textarea } from "../../../../ui";
import type { OfficeEditorProps } from "../shared/types";
import { wasmUrl } from "./assets";
import { bindAnnotations, type AnnotationScopeLike } from "./sync";
import { PALETTE, TOOLS, buildToolbar, type ColorId, type ToolKey } from "./toolbar";

/** The id the one open file has in EmbedPDF. */
export const DOCUMENT = "file";

const toolKey = (id: string | null | undefined): ToolKey | null => (Object.keys(TOOLS) as ToolKey[]).find((key) => TOOLS[key] === id) ?? null;
const colorOf = (id: ColorId) => PALETTE.find((one) => one.id === id)?.color ?? PALETTE[0].color;

/** Popovers on an annotation open towards the side with room, so a note at the edge of a phone page needs no
 *  sideways scroll. `x` and `width` place the annotation on the page in px. */
const POPOVER_PX = 290;
function sideOf(x: number, width: number, pageWidth: number): CSSProperties {
  if (x + POPOVER_PX <= pageWidth) return { left: 0 };
  if (x + width - POPOVER_PX >= 0) return { left: "auto", right: 0 };
  return { left: -x };
}

/** The open page's width in px at the current zoom and rotation. */
function usePageWidth(pageIndex: number): number {
  const state = useDocumentState(DOCUMENT);
  const page = state?.document?.pages[pageIndex];
  if (!state || !page) return Number.POSITIVE_INFINITY;
  return (state.rotation % 2 ? page.size.height : page.size.width) * state.scale;
}

/** Links follow their target on a click and are never selected, moved or deleted here. */
function LinkArea({ currentObject, documentId }: AnnotationRendererProps<PdfLinkAnnoObject>) {
  const { provides } = useAnnotationCapability();
  const follow = () => {
    const target = currentObject.target;
    if (!target || !provides) return;
    provides
      .forDocument(documentId)
      .navigateTarget(target)
      .wait((result) => {
        if (result.outcome === "uri" && /^(https?|mailto):/i.test(result.uri)) void openExternal(result.uri);
      }, () => undefined);
  };
  return <div className="pdfe-link" onPointerDown={(event) => event.stopPropagation()} onClick={follow} />;
}

/** A note a viewer can open and read; nothing else about it moves. */
function NoteToRead({ currentObject, scale }: AnnotationRendererProps<PdfTextAnnoObject>) {
  const [open, setOpen] = useState(false);
  const text = currentObject.contents?.trim();
  const pageWidth = usePageWidth(currentObject.pageIndex);
  const color = currentObject.strokeColor ?? currentObject.color ?? PALETTE[0].color;
  const line = getContrastStrokeColor(color);
  return (
    <div className="pdfe-note-read">
      <button type="button" className="pdfe-note-read__icon" aria-label={text ? `Note: ${text}` : "Note"} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {/* The sticky-note mark EmbedPDF draws for a note, in the note's colour. */}
        <svg viewBox="0 0 20 20" width="100%" height="100%" aria-hidden="true">
          <path d="M 0.5 15.5 L 0.5 0.5 L 19.5 0.5 L 19.5 15.5 L 8.5 15.5 L 6.5 19.5 L 4.5 15.5 Z" fill={color} stroke={line} strokeWidth="1" />
          <path d="M2.5 4.25h15M2.5 8h15M2.5 11.75h15" stroke={line} strokeWidth="1" />
        </svg>
      </button>
      {open ? (
        <div className="pdfe-menu pdfe-note-read__text" style={sideOf(currentObject.rect.origin.x * scale, currentObject.rect.size.width * scale, pageWidth)}>
          {text || "Empty note"}
        </div>
      ) : null}
    </div>
  );
}

const linkRenderer = createRenderer<PdfLinkAnnoObject>({
  id: "link",
  matches: (annotation): annotation is PdfLinkAnnoObject => annotation.type === PdfAnnotationSubtype.LINK,
  render: (props) => <LinkArea {...props} />,
  renderLocked: (props) => <LinkArea {...props} />,
  interactionDefaults: { isDraggable: false, isResizable: false, isRotatable: false },
  hideSelectionMenu: () => true,
});
const noteRenderer = createRenderer<PdfTextAnnoObject>({
  id: "text",
  matches: (annotation): annotation is PdfTextAnnoObject => annotation.type === PdfAnnotationSubtype.TEXT && !annotation.inReplyToId,
  render: (props) => <NoteToRead {...props} />,
  renderLocked: (props) => <NoteToRead {...props} />,
});

/** The menu on a selected annotation: a note's text, its colour, delete. */
function AnnotationMenu({ selected, context, menuWrapperProps, rect, placement }: AnnotationSelectionMenuProps) {
  const { provides } = useAnnotation(DOCUMENT);
  const object = context.annotation.object;
  const note = object.type === PdfAnnotationSubtype.TEXT;
  const [text, setText] = useState(object.contents ?? "");
  const saved = useRef(object.contents ?? "");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pageWidth = usePageWidth(object.pageIndex);
  useEffect(() => {
    if ((object.contents ?? "") !== saved.current) {
      saved.current = object.contents ?? "";
      setText(saved.current);
    }
  }, [object.contents]);
  const store = (value: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (value === saved.current || !provides) return;
    saved.current = value;
    provides.updateAnnotation(object.pageIndex, object.id, { contents: value });
  };
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  if (!selected || context.structurallyLocked) return null;
  const onText = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    setText(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => store(value), 500);
  };
  const recolor = (color: string) => provides?.updateAnnotation(object.pageIndex, object.id, { strokeColor: color, color } as Partial<PdfAnnotationObject>);
  const current = ((object as { strokeColor?: string }).strokeColor ?? (object as { color?: string }).color ?? "").toLowerCase();
  const style = { ...(placement.suggestTop ? { bottom: rect.size.height + 8 } : { top: rect.size.height + 8 }), ...sideOf(rect.origin.x, rect.size.width, pageWidth) };
  return (
    <div {...menuWrapperProps}>
      <div className="pdfe-menu pdfe-menu--floating" style={style} onPointerDown={(event) => event.stopPropagation()}>
        {note ? (
          <Textarea
            className="pdfe-menu__text"
            aria-label="Note"
            placeholder="Write a note"
            rows={3}
            value={text}
            autoFocus={!text}
            onChange={onText}
            onBlur={() => store(text)}
            readOnly={context.contentLocked}
          />
        ) : null}
        <div className="pdfe-menu__row">
          <div className="pdfe-swatches" role="group" aria-label="Colour">
            {PALETTE.map((one) => (
              <button
                key={one.id}
                type="button"
                className="pdfe-swatch"
                aria-label={one.label}
                aria-pressed={current === one.color}
                title={one.label}
                style={{ background: one.color }}
                onClick={() => recolor(one.color)}
              />
            ))}
          </div>
          <IconButton icon="trash" label="Delete annotation" size="sm" onClick={() => provides?.deleteAnnotation(object.pageIndex, object.id)} />
        </div>
      </div>
    </div>
  );
}

const selectionMenu = (menu: AnnotationSelectionMenuProps) => <AnnotationMenu {...menu} />;

/** Find in the file: results light up on the pages, Enter and the arrows walk through them. */
function SearchBar({ onClose }: { onClose: () => void }) {
  const { state } = useSearch(DOCUMENT);
  const search = useScope(useSearchCapability().provides);
  const scroll = useScope(useScrollCapability().provides);
  const [query, setQuery] = useState(state.query ?? "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const handle = setTimeout(() => {
      if (!search) return;
      if (query.trim()) search.searchAllPages(query.trim());
      else search.stopSearch();
    }, 250);
    return () => clearTimeout(handle);
  }, [query, search]);
  useEffect(() => {
    const hit = state.results[state.activeResultIndex];
    if (!hit || state.loading || !scroll) return;
    const top = hit.rects.reduce((min, rect) => ({ x: Math.min(min.x, rect.origin.x), y: Math.min(min.y, rect.origin.y) }), { x: Infinity, y: Infinity });
    scroll.scrollToPage({ pageNumber: hit.pageIndex + 1, pageCoordinates: top, alignY: 30 });
  }, [state.activeResultIndex, state.loading, state.results, scroll]);
  const close = () => {
    search?.stopSearch();
    onClose();
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") close();
    else if (event.key === "Enter" && state.total && event.shiftKey) search?.previousResult();
    else if (event.key === "Enter" && state.total) search?.nextResult();
  };
  const count = !query.trim() ? "" : state.loading ? "Searching" : state.total ? `${state.activeResultIndex + 1} of ${state.total}` : "No results";
  return (
    <div className="pdfe-search" role="search">
      <input ref={input} className="ui-input pdfe-search__input" type="search" aria-label="Search in the PDF" placeholder="Search in the PDF" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={onKey} />
      <span className="pdfe-search__count" aria-live="polite">
        {count}
      </span>
      <IconButton icon="chevronLeft" label="Previous result" size="sm" disabled={!state.total} onClick={() => search?.previousResult()} />
      <IconButton icon="chevronRight" label="Next result" size="sm" disabled={!state.total} onClick={() => search?.nextResult()} />
      <IconButton icon="close" label="Close search" size="sm" onClick={close} />
    </div>
  );
}

/**
 * The open file's scope of a plugin, the same object across renders. EmbedPDF's `use<Plugin>(id).provides` builds
 * a new scope on every render, which would rerun every effect that depends on it; its capabilities are stable.
 */
function useScope<T>(capability: { forDocument(id: string): T } | null): T | null {
  return useMemo(() => capability?.forDocument(DOCUMENT) ?? null, [capability]);
}

/** The colour of the one selected annotation, if one is. */
function selectedStroke(scope: { getSelectedAnnotations(): Array<{ object: PdfAnnotationObject }> } | null): string | undefined {
  const [one, ...rest] = scope?.getSelectedAnnotations() ?? [];
  if (!one || rest.length) return undefined;
  const object = one.object as { strokeColor?: string; color?: string };
  return (object.strokeColor ?? object.color)?.toLowerCase();
}

/** The file as the room has it, written by a pdfium of its own (the open one is gone). */
async function exportFromRoom(bytes: Uint8Array, doc: Y.Doc): Promise<Blob> {
  const [{ createPdfiumEngine, snapshotRoom }, wasm] = await Promise.all([import("./snapshot"), fetch(wasmUrl()).then((response) => response.arrayBuffer())]);
  const engine = await createPdfiumEngine(wasm);
  const out = await snapshotRoom(engine, bytes, doc);
  return new Blob([out.slice().buffer], { type: "application/pdf" });
}

/** Waits until the engine holds every annotation change, so Save writes all of them. */
async function settle(scope: { commit(): { toPromise(): Promise<boolean> }; getState(): { hasPendingChanges: boolean } }): Promise<void> {
  for (let round = 0; round < 50; round += 1) {
    await scope.commit().toPromise();
    if (!scope.getState().hasPendingChanges) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function Viewer(props: OfficeEditorProps & { annotationsLoaded: boolean }) {
  const { doc, seeder, readOnly, compact, annotationsLoaded } = props;
  const { state: annotationState } = useAnnotation(DOCUMENT);
  const { provides: capability } = useAnnotationCapability();
  const annotations = useScope(capability);
  const { state: zoomState } = useZoom(DOCUMENT);
  const zoom = useScope(useZoomCapability().provides);
  const { state: scrollState } = useScroll(DOCUMENT);
  const scroll = useScope(useScrollCapability().provides);
  const rotate = useScope(useRotateCapability().provides);
  const { provides: exporter } = useExportCapability();
  const [searching, setSearching] = useState(false);
  // Each tool keeps its own colour. Colour sets the active tool's colour and recolours what is selected.
  const [colors, setColors] = useState<Record<ToolKey, ColorId>>({ highlight: "yellow", ink: "red", note: "yellow" });
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  // The room: bound once the file's own annotations are in.
  useEffect(() => {
    if (!annotations || !annotationsLoaded) return undefined;
    return bindAnnotations({
      doc,
      scope: annotations as unknown as AnnotationScopeLike,
      seeder,
      readOnly,
      seeded: () => latest.current.seeded(),
      onChange: () => latest.current.onChange(),
    });
  }, [annotations, annotationsLoaded, doc, seeder, readOnly]);

  // Save: the PDF with every annotation written into it.
  useEffect(() => {
    if (!annotations || !exporter) return undefined;
    let open = true;
    const setApi = latest.current.setApi;
    setApi({
      async exportFile() {
        // After the editor closed (a snapshot as the last person leaves) the room is written into the file directly.
        if (!open) return exportFromRoom(latest.current.bytes, latest.current.doc);
        await settle(annotations);
        const buffer = await exporter.forDocument(DOCUMENT).saveAsCopy().toPromise();
        return new Blob([buffer], { type: "application/pdf" });
      },
    });
    return () => {
      open = false;
      setApi(null);
    };
  }, [annotations, exporter]);

  // A file that gets locked while open turns read-only in place.
  useEffect(() => {
    annotations?.setLocked(readOnly ? { type: LockModeType.All } : { type: LockModeType.None });
  }, [annotations, readOnly]);

  // New annotations take their tool's colour.
  useEffect(() => {
    if (!capability || readOnly) return;
    for (const key of Object.keys(TOOLS) as ToolKey[]) {
      const value = colorOf(colors[key]);
      capability.setToolDefaults(TOOLS[key], { strokeColor: value, color: value });
    }
  }, [capability, colors, readOnly]);

  // Delete or Backspace removes the selected annotations (not while typing a note); Escape leaves the tool.
  useEffect(() => {
    if (readOnly || !annotations) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      if (event.key === "Escape" && annotations.getActiveTool()) {
        annotations.setActiveTool(null);
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const chosen = annotations.getSelectedAnnotations();
      if (!chosen.length) return;
      event.preventDefault();
      annotations.deleteAnnotations(chosen.map((one) => ({ pageIndex: one.object.pageIndex, id: one.object.id })));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [annotations, readOnly]);

  // A phone shows the page at the width of the screen.
  const firstLayout = useRef(true);
  useEffect(() => {
    if (firstLayout.current) {
      firstLayout.current = false;
      return;
    }
    zoom?.requestZoom(compact ? ZoomMode.FitWidth : ZoomMode.Automatic);
  }, [compact, zoom]);

  const tool = toolKey(annotationState.activeToolId);
  const selected = annotationState.selectedUids.length > 0;
  const selectedColor = PALETTE.find((one) => one.color === selectedStroke(annotations))?.id;
  const color = selectedColor ?? colors[tool ?? "highlight"];
  const actions = useMemo(
    () =>
      buildToolbar(
        {
          readOnly,
          compact,
          page: scrollState.currentPage || 1,
          pages: scrollState.totalPages || 1,
          zoom: zoomState.currentZoomLevel,
          fit: zoomState.zoomLevel === ZoomMode.FitPage ? "fit-page" : zoomState.zoomLevel === ZoomMode.FitWidth || zoomState.zoomLevel === ZoomMode.Automatic ? "fit-width" : null,
          tool,
          color,
          selected,
          searching,
        },
        {
          goToPage: (page) => scroll?.scrollToPage({ pageNumber: page }),
          zoomTo: (level) => zoom?.requestZoom(level === "fit-width" ? ZoomMode.FitWidth : level === "fit-page" ? ZoomMode.FitPage : level),
          zoomBy: (step) => (step > 0 ? zoom?.zoomIn() : zoom?.zoomOut()),
          toggleSearch: () => setSearching((value) => !value),
          setTool: (key) => annotations?.setActiveTool(key ? TOOLS[key] : null),
          setColor: (id) => {
            if (tool) setColors((all) => ({ ...all, [tool]: id }));
            const value = colorOf(id);
            for (const one of annotations?.getSelectedAnnotations() ?? []) annotations?.updateAnnotation(one.object.pageIndex, one.object.id, { strokeColor: value, color: value } as Partial<PdfAnnotationObject>);
          },
          deleteSelected: () => annotations?.deleteAnnotations(annotations.getSelectedAnnotations().map((one) => ({ pageIndex: one.object.pageIndex, id: one.object.id }))),
          rotate: () => rotate?.rotateForward(),
        },
      ),
    [readOnly, compact, scrollState.currentPage, scrollState.totalPages, zoomState.currentZoomLevel, zoomState.zoomLevel, tool, color, selected, searching, scroll, zoom, annotations, rotate],
  );
  // The frame's callbacks may change identity every render; only our own changes push.
  useEffect(() => latest.current.setToolbar(actions), [actions]);
  useEffect(() => () => latest.current.setToolbar([]), []);

  const renderers = useMemo(() => (readOnly ? [linkRenderer, noteRenderer] : [linkRenderer]), [readOnly]);
  const outline = { color: "var(--accent)", style: "solid" as const, width: 1.5, offset: 2 };

  return (
    <div className={`pdfe${compact ? " pdfe--compact" : ""}`}>
      {searching ? <SearchBar onClose={() => setSearching(false)} /> : null}
      <Viewport documentId={DOCUMENT} className="pdfe-viewport">
        <ZoomGestureWrapper documentId={DOCUMENT} enableWheel={false}>
          <Scroller
            documentId={DOCUMENT}
            renderPage={({ pageIndex }) => (
              <Rotate documentId={DOCUMENT} pageIndex={pageIndex} className="pdfe-page">
                <PagePointerProvider documentId={DOCUMENT} pageIndex={pageIndex}>
                  <RenderLayer documentId={DOCUMENT} pageIndex={pageIndex} scale={1} style={{ pointerEvents: "none" }} />
                  <TilingLayer documentId={DOCUMENT} pageIndex={pageIndex} style={{ pointerEvents: "none" }} />
                  <SearchLayer documentId={DOCUMENT} pageIndex={pageIndex} highlightColor="rgba(91, 139, 208, 0.28)" activeHighlightColor="rgba(91, 139, 208, 0.55)" />
                  <SelectionLayer documentId={DOCUMENT} pageIndex={pageIndex} background="rgba(91, 139, 208, 0.3)" />
                  <AnnotationLayer
                    documentId={DOCUMENT}
                    pageIndex={pageIndex}
                    annotationRenderers={renderers}
                    selectionOutline={outline}
                    resizeUI={{ size: 10, color: "var(--accent)" }}
                    vertexUI={{ size: 10, color: "var(--accent)" }}
                    rotationUI={{ color: "var(--raised)", iconColor: "var(--accent)", connectorColor: "var(--accent)", border: { color: "var(--accent)", style: "solid", width: 1 } }}
                    selectionMenu={readOnly ? undefined : selectionMenu}
                  />
                </PagePointerProvider>
              </Rotate>
            )}
          />
        </ZoomGestureWrapper>
      </Viewport>
    </div>
  );
}
