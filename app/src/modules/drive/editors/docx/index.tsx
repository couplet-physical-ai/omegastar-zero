// Word (.docx) in OMZ Drive: Folio renders and edits the file (its own chrome hidden, driven from the OMZ toolbar).
// It joins the file's live room through its own Yjs binding (room.ts). Lazy: everything Folio brings lands in this
// editor's chunk. The editor opens early: it reads the file while the room syncs (open.ts).
// It mounts Folio on the file once the room has synced.
import "@stll/folio-react/standalone.css";
import "./docx.css";

import { canonicalSnapshotId } from "@stll/folio-core/canonical/canonicalRoomBase";
import type { SelectionState } from "@stll/folio-core/prosemirror";
import type { Document } from "@stll/folio-core/types/document";
import { DocxEditor, type DocxEditorRef, insertImageFromFile } from "@stll/folio-react";
import { getFolioMessages } from "@stll/folio-react/messages";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IntlProvider } from "use-intl";

import { Spinner } from "../../../../ui";
import type { OfficeEditorProps } from "../shared/types";
import { openDocx } from "./open";
import { type Stop, actorFor, caretColor, collaborationFor } from "./room";
import { type Markup, toolbarActions } from "./toolbar";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MESSAGES = getFolioMessages("en");

const STOPPED: Record<Stop, string> = {
  changed: "This file changed since its live session started, so it is view only here. Close and open it again.",
  broken: "Live editing stopped. Close and open the file again.",
};

interface LocalUser {
  id: string;
  name: string;
  color: string;
}

function localUser(awareness: OfficeEditorProps["awareness"]): LocalUser {
  const user = (awareness.getLocalState() as { user?: Partial<LocalUser> } | null)?.user;
  return { id: user?.id ?? "", name: user?.name ?? "", color: user?.color ?? "" };
}

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The SHA-256 Folio names the opened bytes by in the room. */
function useSnapshot(bytes: Uint8Array): string | null {
  const [snapshot, setSnapshot] = useState<{ bytes: Uint8Array; id: string } | null>(null);
  useEffect(() => {
    let live = true;
    void canonicalSnapshotId(bytes).then((id) => live && setSnapshot({ bytes, id }));
    return () => {
      live = false;
    };
  }, [bytes]);
  return snapshot?.bytes === bytes ? snapshot.id : null;
}

/** The file read as Folio reads it, started at mount (null until it is done; `document` null when it does not open). */
function useOpened(bytes: Uint8Array): { document: Document | null } | null {
  const [opened, setOpened] = useState<{ bytes: Uint8Array; document: Document | null } | null>(null);
  useEffect(() => {
    let live = true;
    void openDocx(bytes).then((document) => live && setOpened({ bytes, document }));
    return () => {
      live = false;
    };
  }, [bytes]);
  return opened?.bytes === bytes ? opened : null;
}

export default function DocxFileEditor({ item, bytes, doc, awareness, synced: roomSynced = true, seeder, seeded, readOnly, compact, setApi, setToolbar, onChange }: OfficeEditorProps) {
  const ref = useRef<DocxEditorRef>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const snapshot = useSnapshot(bytes);
  const opened = useOpened(bytes);
  const [stopped, setStopped] = useState<Stop | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const [zoom, setZoomState] = useState(1);
  const [markup, setMarkup] = useState<Markup>("all-markup");
  // Folio records tracked changes only in its suggesting mode; a file's own "track changes" setting does not switch it.
  const [tracking, setTracking] = useState(false);
  // Desktop: until the person picks a zoom, the page is 100% or fitted to the width the side panels leave.
  const autoZoom = useRef(!compact);
  const [comments, setComments] = useState({ shown: false, openThreads: 0 });
  // The frame's callbacks may be new functions on every render: the editor reads the latest through a ref.
  const frame = useRef({ onChange, setToolbar, setApi });
  useLayoutEffect(() => {
    frame.current = { onChange, setToolbar, setApi };
  });
  // The room is filled from the server's own copy of the file: the seeding window says so once the room answered.
  const told = useRef(false);

  const user = useMemo(() => localUser(awareness), [awareness]);
  const actor = useMemo(() => actorFor(user.id, item.id, sessionStore()), [user.id, item.id]);
  const editable = !readOnly && stopped === null;

  const [synced, setSynced] = useState(false);
  const onSynced = useCallback(() => setSynced(true), []);
  useEffect(() => {
    if (!synced || !seeder || told.current) return;
    told.current = true;
    seeded();
  }, [synced, seeder, seeded]);
  const collaboration = useMemo(
    () =>
      snapshot && stopped === null
        ? collaborationFor({
            doc,
            awareness,
            snapshot,
            actor,
            user: { name: user.name || "Someone", color: caretColor(user.color) },
            readOnly,
            onSynced,
            onStopped: (why) => setStopped((was) => was ?? why),
          })
        : undefined,
    // A new object makes Folio leave the room and join it again.
    [snapshot, stopped, doc, awareness, actor, user.name, user.color, readOnly, onSynced],
  );
  // A file the editor could not read goes to Folio as bytes, so Folio says why it does not open.
  // Folio may take the buffer over; the frame's copy stays untouched.
  const documentBuffer = useMemo(() => (opened && !opened.document ? bytes.slice() : null), [opened, bytes]);
  // Folio mounts once the room has synced, on the document read meanwhile: it holds it before its first layout.
  const shown = Boolean(snapshot && opened && roomSynced);
  useLayoutEffect(() => {
    if (shown && opened?.document) ref.current?.loadDocument(opened.document);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new `compact` mounts a new Folio (its key), which takes the document again
  }, [shown, opened, compact]);

  const refreshHistory = useCallback(() => {
    const editor = ref.current?.getEditor();
    const next = { canUndo: editor?.canUndo() ?? false, canRedo: editor?.canRedo() ?? false };
    setHistory((previous) => (previous.canUndo === next.canUndo && previous.canRedo === next.canRedo ? previous : next));
  }, []);

  const changed = useCallback(() => {
    refreshHistory();
    frame.current.onChange();
  }, [refreshHistory]);

  const fitted = useCallback((reserve: number): number | null => {
    const editor = ref.current;
    const page = editor?.getEditor()?.getLayout()?.pages.at(0)?.size.w ?? 0;
    const root = editor?.getScrollRoot();
    if (!page || !root) return null;
    return Math.max(0.25, Math.min(4, (root.clientWidth - 48 - reserve) / page));
  }, []);

  const setZoom = useCallback(
    (next: number | "fit") => {
      const editor = ref.current;
      if (!editor) return;
      autoZoom.current = false;
      if (next === "fit") {
        const fit = fitted(0);
        if (fit === null) return;
        next = fit;
      }
      editor.setZoom(next);
      setZoomState(editor.getZoom());
    },
    [fitted],
  );

  useEffect(() => {
    autoZoom.current = !compact;
  }, [compact]);
  // Desktop, zoom not picked: the page fits beside the document's comments and the frame's side panel, centred.
  const commentsShown = comments.shown;
  useEffect(() => {
    if (!loaded || compact) return;
    const root = ref.current?.getScrollRoot();
    if (!root) return;
    const refit = () => {
      const editor = ref.current;
      if (!autoZoom.current || !editor) return;
      const fit = fitted(commentsShown ? 280 + 32 : 0);
      if (fit === null) return;
      const next = Math.min(1, fit);
      if (Math.abs(editor.getZoom() - next) < 0.005) return;
      editor.setZoom(next);
      setZoomState(editor.getZoom());
    };
    refit();
    const observer = new ResizeObserver(refit);
    observer.observe(root);
    return () => observer.disconnect();
  }, [loaded, compact, commentsShown, fitted]);

  useEffect(() => {
    const { setApi: give } = frame.current;
    give({
      exportFile: async () => {
        // A save that rewrote more of the package than the edits needed is still a good save.
        const saved = await ref.current?.save({ onDiagnostic: () => {} });
        if (!saved) throw new Error("The document is not open yet.");
        return new Blob([saved], { type: DOCX_MIME });
      },
    });
    return () => give(null);
  }, []);

  useEffect(() => {
    if (!loaded) return;
    frame.current.setToolbar(
      toolbarActions(
        ref.current,
        { selection, canUndo: history.canUndo, canRedo: history.canRedo, zoom, markup, tracking, comments, readOnly: !editable, compact },
        {
          setZoom,
          setMarkup,
          setTracking,
          toggleComments: () => ref.current?.toggleComments(),
          pickImage: () => imageInput.current?.click(),
          changed,
        },
      ),
    );
  }, [loaded, selection, history, zoom, markup, tracking, comments, editable, compact, setZoom, changed]);
  useEffect(() => () => frame.current.setToolbar([]), []);

  // Folio re-runs its effects when a callback changes identity, so every callback it takes is stable.
  const loadedRef = useRef(false);
  const onSelection = useCallback(
    (state: SelectionState | null) => {
      setSelection(state);
      refreshHistory();
    },
    [refreshHistory],
  );
  const onDocumentChange = useCallback(() => {
    if (loadedRef.current) changed();
  }, [changed]);
  const onViewReady = useCallback(
    (view: unknown) => {
      loadedRef.current = view !== null;
      setLoaded(view !== null);
      refreshHistory();
    },
    [refreshHistory],
  );
  const onMode = useCallback((mode: string) => setTracking(mode === "suggesting"), []);
  const onPages = useCallback(() => setZoomState(ref.current?.getZoom() ?? 1), []);
  const onParsed = useCallback(() => ref.current?.ensureEditorView({ focus: false }), []);
  // Folio reports trouble through one channel; only a document that never opened leaves the editor unusable.
  const onError = useCallback((failure: Error) => {
    if (!loadedRef.current) setError(failure.message);
  }, []);

  const onImage = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    const view = ref.current?.getEditor()?.getView();
    if (!file || !view) return;
    void insertImageFromFile(view, file, changed);
  };

  if (!shown) {
    return (
      <div className="omz-docx omz-docx-waiting">
        <Spinner label="Opening" />
      </div>
    );
  }
  return (
    <div className={`omz-docx${compact ? " omz-docx-compact" : ""}`} data-loaded={loaded ? "true" : "false"}>
      {error || stopped ? (
        <p className="omz-docx-notice" role="status">
          {error ? "This file could not be opened." : STOPPED[stopped ?? "broken"]}
        </p>
      ) : null}
      <IntlProvider locale="en" messages={MESSAGES}>
        <DocxEditor
          // The zoom a phone opens at is fitted to the width; a new key refits when the frame switches layout.
          key={compact ? "compact" : "wide"}
          ref={ref}
          accessibleName={item.name}
          documentBuffer={documentBuffer}
          placeholder={<Spinner label="Opening" />}
          author={user.name || "Someone"}
          readOnly={!editable}
          collaboration={collaboration}
          reviewDisplayMode={markup}
          mode={editable && tracking ? "suggesting" : "editing"}
          onModeChange={onMode}
          // Beside the page where they fit; on a phone they wait behind the Comments action.
          autoOpenReviewSidebar={!compact}
          onCommentsShownChange={setComments}
          showToolbar={false}
          showZoomControl={false}
          showRuler={false}
          showOutline={false}
          showPrintButton={false}
          showMarginGuides={false}
          enableWheelZoom={!compact}
          initialZoom={compact ? "fit-width" : 1}
          className="omz-docx-folio"
          onSelectionChange={onSelection}
          onChange={onDocumentChange}
          onEditorViewReady={onViewReady}
          onPagesChange={onPages}
          // The body's view is otherwise made on the first click; the toolbar and the room need it at once.
          onCompatibilityChange={onParsed}
          onError={onError}
        />
      </IntlProvider>
      <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif" hidden onChange={onImage} />
    </div>
  );
}
