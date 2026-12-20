// Slides (.pptx) in Drive: pptx-react-viewer with its ribbon hidden, driven from the OMZ toolbar through its handle,
// live through the library's own Yjs binding on the room's doc and awareness. Lazy: this module is its own chunk.
// The editor opens early: the viewer reads the file while the room syncs and joins the room once it has synced.
import "pptx-react-viewer/styles.css";
import "./pptx.css";

import { deriveSlideTitle } from "ooxml-core/pptx";
import { createImageElementFromFile, PowerPointViewer, type PowerPointViewerHandle, type ViewerCustomization, type ViewerLoadDetail, type ViewerTheme } from "pptx-react-viewer/no-i18next";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";

import { Icon, Sheet } from "../../../../ui";
import type { OfficeEditorProps } from "../shared/types";
import { hostSession, localUser, roomHasSlides, whenRoomHasSlides } from "./session";
import { toolbarActions } from "./toolbar";

/** The viewer's chrome in OMZ's tokens, so it follows the app's light and dark themes. */
const THEME: ViewerTheme = {
  colors: {
    background: "var(--bg)",
    foreground: "var(--text)",
    card: "var(--surface)",
    cardForeground: "var(--text)",
    popover: "var(--raised)",
    popoverForeground: "var(--text)",
    primary: "var(--accent)",
    primaryForeground: "var(--accent-text)",
    secondary: "var(--surface-2)",
    secondaryForeground: "var(--text)",
    muted: "var(--surface-3)",
    mutedForeground: "var(--muted)",
    accent: "var(--hover)",
    accentForeground: "var(--text)",
    destructive: "var(--error)",
    destructiveForeground: "var(--accent-text)",
    border: "var(--hairline)",
    input: "var(--hairline-strong)",
    ring: "var(--focus)",
  },
  radius: "var(--r)",
};

/** Vendor chrome OMZ draws itself or leaves out: the frame's toolbar, Drive's comments and versions replace them. */
const CUSTOMIZATION: ViewerCustomization = {
  hiddenPanels: ["statusBar", "inspector", "notes", "quickAccessToolbar", "titleBar", "selectionPane", "findReplace", "accessibilityPane", "comparePane"],
  disabledFeatures: ["ai", "comments"],
};

/** Each slide's title text, or an empty string where a slide has none. */
function slideTitles(slides: readonly Parameters<typeof deriveSlideTitle>[0][]): string[] {
  return slides.map((one) => deriveSlideTitle(one).replace(/\s+/g, " ").trim());
}

export default function PptxEditor({ item, bytes, doc, awareness, synced = true, seeder, seeded, readOnly, compact, setApi, setToolbar, onChange }: OfficeEditorProps) {
  const viewer = useRef<PowerPointViewerHandle>(null);
  const picker = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const started = useRef(0);
  const [canvas, setCanvas] = useState({ width: 960, height: 540 });
  const [loaded, setLoaded] = useState(false);
  const [inRoom, setInRoom] = useState(() => roomHasSlides(doc));
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [slide, setSlide] = useState({ index: 0, count: 0 });
  const [titles, setTitles] = useState<readonly string[]>([]);
  const [picking, setPicking] = useState(false);
  const refresh = useCallback(() => setTick((value) => value + 1), []);

  // The bytes never change for a mounted editor; a stable reference keeps the viewer from reloading.
  const content = useMemo(() => bytes, [bytes]);
  const session = useMemo(() => hostSession(doc, awareness), [doc, awareness]);
  const user = useMemo(() => localUser(awareness), [awareness]);
  // The viewer joins the room once it has synced: before that it only reads the file.
  // Joining, it takes the room's slides, or fills an empty room when this window is the seeder.
  const collaboration = useMemo(
    () =>
      synced
        ? {
            roomId: item.id,
            serverUrl: "",
            externalSession: session,
            userName: user.name,
            userColor: user.color,
            role: readOnly ? ("viewer" as const) : ("collaborator" as const),
            // The frame picks the one client that fills an empty room.
            sessionIntent: seeder ? ("create" as const) : ("join" as const),
          }
        : undefined,
    [synced, item.id, session, user, readOnly, seeder],
  );

  useEffect(() => {
    started.current = performance.now();
  }, []);

  // Live, undo is a Yjs UndoManager that records a change a moment after the viewer reports it. Remote edits
  // change the deck without a local event, so re-read the deck after every transaction on the room's doc.
  useEffect(() => {
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refresh);
    };
    doc.on("afterTransaction", later);
    return () => {
      cancelAnimationFrame(frame);
      doc.off("afterTransaction", later);
    };
  }, [doc, refresh]);

  // The seeder reports the room filled once its slides are in the doc; everyone else waits for them.
  useEffect(() => whenRoomHasSlides(doc, () => setInRoom(true)), [doc]);
  useEffect(() => {
    if (seeder && inRoom) seeded();
  }, [seeder, inRoom, seeded]);

  useEffect(() => {
    setApi({
      exportFile: async () => {
        const deck = viewer.current;
        if (!deck) throw new Error("The presentation is not open yet.");
        const data = await deck.getContent();
        return new Blob([new Uint8Array(data)], { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
      },
    });
    return () => setApi(null);
  }, [setApi]);

  const ready = loaded && (inRoom || seeder || readOnly);
  useEffect(() => {
    const deck = viewer.current;
    if (!deck || !loaded) {
      setToolbar([]);
      return;
    }
    // `tick` counts the viewer's events: each one re-reads the deck through the handle after the viewer rendered.
    root.current?.setAttribute("data-events", String(tick));
    setSlide({ index: deck.getActiveSlideIndex(), count: deck.getSlideCount() });
    if (compact) setTitles(slideTitles(deck.getSlides()));
    setToolbar(toolbarActions({ deck, readOnly, canvas, pickImage: () => picker.current?.click() }));
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- given again once the room synced: the frame takes that toolbar as the open's usable moment
  }, [loaded, readOnly, compact, canvas, tick, synced, setToolbar]);
  useEffect(() => () => setToolbar([]), [setToolbar]);

  const onLoad = useCallback(
    (detail: ViewerLoadDetail) => {
      setCanvas(detail.canvasSize);
      setLoaded(true);
      refresh();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          // Open time, from this editor mounting to the first slide on screen (also readable by the frame).
          root.current?.setAttribute("data-open-ms", String(Math.round(performance.now() - started.current)));
        }),
      );
    },
    [refresh],
  );
  const edited = useCallback(() => {
    onChange();
    refresh();
  }, [onChange, refresh]);

  const insertImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !viewer.current) return;
    const element = await createImageElementFromFile(file, canvas);
    if (element) viewer.current.addElement(element);
  };

  return (
    <div ref={root} className={`pptx-editor${compact ? " pptx-editor--compact" : ""}`} data-ready={ready ? "true" : "false"} data-slides={slide.count}>
      <div className="pptx-editor__stage">
        <PowerPointViewer
          ref={viewer}
          content={content}
          fileName={item.name}
          canEdit={!readOnly}
          readOnly={readOnly}
          showToolbar={false}
          showThumbnails={!compact}
          showCompatibilityToasts={false}
          autosave={false}
          googleFonts={false}
          allowExternalContent={false}
          theme={THEME}
          customization={CUSTOMIZATION}
          inspectorInitiallyOpen={false}
          authorName={user.name}
          collaboration={collaboration}
          onLoad={onLoad}
          onError={setError}
          onChange={edited}
          onActiveSlideChange={refresh}
          onSelectionChange={refresh}
          onSlideCountChange={refresh}
          onModeChange={refresh}
        />
      </div>
      {compact && slide.count > 1 && (
        <div className="pptx-editor__picker">
          <button type="button" className="pptx-editor__picker-button" aria-haspopup="dialog" onClick={() => setPicking(true)}>
            Slide {slide.index + 1} of {slide.count}
            <Icon name="chevronDown" size={14} />
          </button>
        </div>
      )}
      {compact && (
        <Sheet open={picking} onClose={() => setPicking(false)} title="Slides">
          <ul className="pptx-editor__slides" aria-label="Slides">
            {Array.from({ length: slide.count }, (_, index) => (
              <li key={index}>
                <button
                  type="button"
                  className="ui-menu-item pptx-editor__slide"
                  aria-current={index === slide.index ? "true" : undefined}
                  onClick={() => {
                    setPicking(false);
                    viewer.current?.goTo(index);
                    refresh();
                  }}
                >
                  <span className="pptx-editor__slide-number">{index + 1}</span>
                  <span className="pptx-editor__slide-title">{titles[index] || `Slide ${index + 1}`}</span>
                  {index === slide.index ? <Icon name="check" size={16} /> : null}
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
      {!ready && !error && (
        <div className="pptx-editor__state" role="status">
          Opening presentation
        </div>
      )}
      {error && (
        <div className="pptx-editor__state" role="alert">
          This presentation could not be opened. {error}
        </div>
      )}
      <input ref={picker} type="file" accept="image/png,image/jpeg,image/gif,image/svg+xml,image/webp" hidden onChange={insertImage} />
    </div>
  );
}
