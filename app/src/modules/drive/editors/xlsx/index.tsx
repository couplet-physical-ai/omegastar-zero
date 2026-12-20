// The .xlsx and .csv editor: @christophervr/xlsx-react-viewer with its ribbon, title bar and status bar hidden.
// It is driven from the OMZ toolbar and shared through the library's own Yjs binding on the frame's room.
import "./xlsx.css";

import { SpreadsheetEditor, type XlsxCollaborationOptions, type XlsxEditorElement, type XlsxThemeColors } from "@christophervr/xlsx-react-viewer";
import { XLSX_EDIT_ORIGIN } from "ooxml-core/xlsx/collab";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";

import { cx } from "../../../../ui";
import { FirstView } from "../shared/FirstView";
import type { OfficeEditorProps } from "../shared/types";
import { XLSX_MIME } from "./blank";
import { frameUser, isSharedWorkbookEmpty, openRoom, sha256Of, whenFilled } from "./collab";
import { canRun, isOn, runCommand } from "./commands";
import { type CsvDialect, csvDialect, csvText, csvWorkbook, droppedSheets, isCsvName } from "./csv";
import { type ToolbarState, toolbarActions } from "./toolbar";
import { keyboardOnEditOnly } from "./touch";

/** How long a joining client waits for the room's copy before it says so. */
const WAITING_NOTE_MS = 1500;

/**
 * Ends the current task, so the browser handles input and paints first.
 * The fallback is a timer task: WebKit may run a posted message before input and due timers.
 */
function yieldToBrowser(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === "function") return scheduler.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

type Theme = "light" | "dark";

function pageTheme(): Theme {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Follows OMZ's theme switch (the `data-theme` attribute) and the OS setting. */
function usePageTheme(): Theme {
  const [theme, setTheme] = useState<Theme>(pageTheme);
  useEffect(() => {
    const update = () => setTheme(pageTheme());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener("change", update);
    return () => {
      observer.disconnect();
      media?.removeEventListener("change", update);
    };
  }, []);
  return theme;
}

/**
 * The library's colour tokens, from OMZ's through the `--xlsx-*` aliases in xlsx.css. The element defines some
 * custom properties with OMZ's names (`--surface`, `--muted`) for itself, so OMZ's tokens are resolved one level up.
 * Cells stay on white paper in both themes, as in desktop spreadsheets; the grid lines are a light neutral.
 */
const THEME_COLORS: XlsxThemeColors = {
  background: "var(--xlsx-surface)",
  foreground: "var(--xlsx-text)",
  card: "var(--xlsx-surface)",
  cardForeground: "var(--xlsx-text)",
  popover: "var(--xlsx-raised)",
  popoverForeground: "var(--xlsx-text)",
  primary: "var(--xlsx-accent)",
  primaryForeground: "var(--xlsx-accent-text)",
  primaryInk: "var(--xlsx-link)",
  secondary: "var(--xlsx-surface-2)",
  secondaryForeground: "var(--xlsx-text)",
  muted: "var(--xlsx-surface-2)",
  mutedForeground: "var(--xlsx-muted)",
  accent: "var(--xlsx-hover)",
  accentForeground: "var(--xlsx-text)",
  destructive: "var(--xlsx-danger)",
  destructiveForeground: "#ffffff",
  border: "var(--xlsx-line)",
  input: "var(--xlsx-line)",
  ring: "var(--xlsx-focus)",
  radius: "6px",
  gridLine: "var(--xlsx-grid-line)",
  headerBg: "var(--xlsx-surface-2)",
  headerFg: "var(--xlsx-muted)",
  headerActiveBg: "var(--xlsx-surface-3)",
  selection: "var(--xlsx-selection)",
  selectionBorder: "var(--xlsx-accent)",
};

/** What the toolbar and the notes show, read from the editor whenever its state changes. */
interface Snapshot {
  state: ToolbarState;
  /** Sheets a Save as .csv would leave out. */
  dropped: number;
}

function snapshotOf(editor: XlsxEditorElement, editable: boolean, csv: boolean): Snapshot | null {
  if (editor.loading || !editor.workbook) return null;
  const props = editor.getToolbarProps();
  return {
    dropped: csv ? droppedSheets(editor.workbook) : 0,
    state: {
      canEdit: props.canEdit && editable,
      canUndo: props.canUndo,
      canRedo: props.canRedo,
      bold: props.bold === true,
      italic: props.italic === true,
      alignment: props.alignment,
      numberFormat: props.numberFormat,
      numberFormats: props.options.numberFormats,
      merged: isOn(editor, "merge"),
      frozen: isOn(editor, "freeze"),
      can: {
        merge: canRun(editor, "merge"),
        insertRows: canRun(editor, "insertRows"),
        insertColumns: canRun(editor, "insertColumns"),
        deleteRows: canRun(editor, "deleteRows"),
        deleteColumns: canRun(editor, "deleteColumns"),
        deleteSheet: canRun(editor, "deleteSheet"),
        renameSheet: canRun(editor, "renameSheet"),
        freeze: canRun(editor, "freeze"),
      },
      sheets: props.sheets.map((sheet) => ({ index: sheet.index, name: sheet.name, hidden: sheet.state !== "visible" })),
      activeSheet: props.activeSheet,
      zoom: editor.zoom,
    },
  };
}

/** The same snapshot as before, when nothing in it changed: the toolbar is then not built again. */
function sameSnapshot(previous: Snapshot | null, next: Snapshot | null): boolean {
  return previous === next || (previous !== null && next !== null && JSON.stringify(previous) === JSON.stringify(next));
}

const STATE_EVENTS = ["workbook-change", "selection-change", "sheet-change", "zoom-change", "workbook-load"] as const;

// `compact` needs nothing here: the grid scrolls inside itself at any width, and the frame moves `secondary`
// actions under More on phones.
export default function XlsxEditor({ item, bytes, doc, awareness, synced = true, seeder, seeded, usable, readOnly, setApi, setToolbar, onChange }: OfficeEditorProps) {
  const editorRef = useRef<XlsxEditorElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const theme = usePageTheme();
  const csv = isCsvName(item.name);
  const dialect = useMemo<CsvDialect | null>(() => (csv ? csvDialect(bytes) : null), [csv, bytes]);
  const [collaboration, setCollaboration] = useState<XlsxCollaborationOptions | null>(null);
  const [waiting, setWaiting] = useState(true);
  const [waitingLong, setWaitingLong] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const author = useMemo(() => frameUser(awareness).name, [awareness]);
  const tellSeeded = useEffectEvent(() => seeded());
  const tellChanged = useEffectEvent(() => onChange());
  const tellUsable = useEffectEvent(() => usable?.());

  // The element mounts in a task after the one that rendered this editor, often the room's first sync.
  // Neither task then holds the page for both.
  const [placed, setPlaced] = useState(false);
  useEffect(() => {
    let live = true;
    void yieldToBrowser().then(() => {
      if (live) setPlaced(true);
    });
    return () => {
      live = false;
    };
  }, []);

  // Closing stops all the element still does for this file. Its cleanup runs before the room's and the element's.
  // It leaves the room first, so the element shows no notice about sharing.
  // Dropping the workbook ends a read still under way, so it is never shown or laid out.
  // It also stops the element's formula work in idle time and lets the model go.
  useEffect(
    () => () => {
      const element = editorRef.current;
      if (!element) return;
      element.stopCollaboration();
      element.workbook = null;
    },
    [],
  );

  // Everyone opens the file once, as soon as the editor mounts: the frame mounts it beside the room's sync.
  // The room's shared state then replaces the cells, styles, sheets and drawings it holds.
  // What the room does not carry stays the file's: the workbook theme, shapes and text boxes, header pictures.
  // Its hash tells if the seed came from these bytes.
  const parsed = useRef<{ bytes: Uint8Array; done: Promise<void>; sha256: string | null } | null>(null);
  useEffect(() => {
    const element = editorRef.current;
    if (!mounted || !element || parsed.current?.bytes === bytes) return;
    const one: { bytes: Uint8Array; done: Promise<void>; sha256: string | null } = { bytes, done: Promise.resolve(), sha256: null };
    const digest = csv ? Promise.resolve(null) : sha256Of(bytes);
    one.done = (async () => {
      if (csv) element.workbook = csvWorkbook(bytes, item.name);
      else await element.load(bytes, item.name);
      one.sha256 = await digest;
    })();
    one.done.catch(() => undefined);
    parsed.current = one;
  }, [mounted, bytes, csv, item.name]);

  // Once the room has synced, the seeder joins as soon as the file is open.
  // The library's binding then writes the workbook into the empty room.
  // Everyone else stays read-only until the room holds the workbook, then joins.
  const told = useRef(false);
  useEffect(() => {
    const element = editorRef.current;
    const opened = parsed.current?.bytes === bytes ? parsed.current.done : null;
    if (!mounted || !element || !opened || !synced) return;
    let live = true;
    const seeding = seeder && isSharedWorkbookEmpty(doc);
    const filled = whenFilled(doc);
    const slow = window.setTimeout(() => live && setWaitingLong(true), WAITING_NOTE_MS);
    // The library's session over the frame's doc and awareness; the frame keeps both alive.
    const session = openRoom({ itemId: item.id, doc, awareness, parsed: () => (parsed.current?.bytes === bytes ? parsed.current.sha256 : null) });
    const fail = (cause: unknown) => {
      if (live) setError(cause instanceof Error ? cause.message : String(cause));
    };
    const join = () => {
      if (!live) return;
      window.clearTimeout(slow);
      setWaiting(false);
      setWaitingLong(false);
      setCollaboration({ session });
      tellUsable();
    };
    if (seeding) opened.then(join, fail);
    else Promise.all([opened, filled.ready]).then(join, fail);
    // The seeder tells the frame once the room holds the workbook (at once if it already did).
    if (seeder) {
      void filled.ready.then(() => {
        if (!live || told.current) return;
        told.current = true;
        tellSeeded();
      });
    }
    return () => {
      live = false;
      window.clearTimeout(slow);
      filled.cancel();
      setCollaboration(null);
      session.destroy();
    };
  }, [mounted, doc, awareness, item.id, bytes, synced, seeder]);

  // A tap on a phone selects; the keyboard opens when an edit starts (see touch.ts).
  useEffect(() => {
    const element = editorRef.current;
    if (!mounted || !element) return undefined;
    return keyboardOnEditOnly(element);
  }, [mounted]);

  // Local edits (never remote ones or the seeding write) are what Save would store.
  useEffect(() => {
    const local = (transaction: Y.Transaction) => {
      if (transaction.local && transaction.origin === XLSX_EDIT_ORIGIN) tellChanged();
    };
    doc.on("afterTransaction", local);
    return () => doc.off("afterTransaction", local);
  }, [doc]);

  // The editor's state, read again whenever it changes.
  const editable = !readOnly && !waiting;
  useEffect(() => {
    const editor = editorRef.current;
    if (!mounted || !editor) return;
    // One change fires several events (a tap fires selection-change and editor-state-change): one read after them all.
    let queued = false;
    let live = true;
    const read = () => {
      queued = false;
      if (!live) return;
      const next = snapshotOf(editor, editable, csv);
      setSnapshot((previous) => (sameSnapshot(previous, next) ? previous : next));
    };
    const refresh = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(read);
    };
    const stop = editor.subscribeEditorState(refresh);
    for (const name of STATE_EVENTS) editor.addEventListener(name, refresh);
    refresh();
    return () => {
      live = false;
      stop();
      for (const name of STATE_EVENTS) editor.removeEventListener(name, refresh);
    };
  }, [mounted, editable, csv]);

  const exportFile = useCallback(async (): Promise<Blob> => {
    const editor = editorRef.current;
    if (!editor) throw new Error("The spreadsheet is not open.");
    editor.commitEdit();
    const workbook = editor.workbook;
    if (csv && dialect && workbook) return new Blob([csvText(workbook, dialect)], { type: "text/csv" });
    const blob = await editor.save();
    return blob.type ? blob : new Blob([blob], { type: XLSX_MIME });
  }, [csv, dialect]);

  useEffect(() => {
    setApi({ exportFile });
    return () => setApi(null);
  }, [exportFile, setApi]);

  // The OMZ toolbar, from the latest snapshot; every action reads the editor again when it runs.
  useEffect(() => {
    if (!snapshot) {
      setToolbar([]);
      return;
    }
    const props = () => editorRef.current?.getToolbarProps();
    setToolbar(
      toolbarActions(snapshot.state, {
        undo: () => void props()?.onUndo(),
        redo: () => void props()?.onRedo(),
        bold: () => void props()?.onBold(),
        italic: () => void props()?.onItalic(),
        numberFormat: (format) => void props()?.onNumberFormatChange(format),
        align: (value) => void props()?.onAlignmentChange(value),
        command: (key) => {
          if (editorRef.current) void runCommand(editorRef.current, key);
        },
        showSheet: (index) => void props()?.onSheetChange(index),
        zoom: (percent) => {
          if (editorRef.current) editorRef.current.zoom = percent;
        },
      }),
    );
  }, [snapshot, setToolbar]);
  useEffect(() => () => setToolbar([]), [setToolbar]);

  // The file's first view stays until the workbook is in, never the element's own empty state.
  // Once shown, the workbook stays shown.
  const [shown, setShown] = useState(false);
  if (!shown && snapshot !== null) setShown(true);

  return (
    <div className="xlsx-editor" data-shown={shown ? "true" : "false"}>
      {placed ? (
        <SpreadsheetEditor
          className={cx("xlsx-editor__grid", !shown && "xlsx-editor__grid--waiting")}
          fileName={item.name}
          readOnly={!editable}
          theme={theme}
          themeColors={THEME_COLORS}
          showToolbar={false}
          showFormulaBar
          locale="en"
          googleFonts={false}
          authorName={author}
          collaboration={collaboration}
          onReady={(element) => {
            editorRef.current = element;
            setMounted(true);
          }}
          onError={(cause) => setError(cause.message)}
        />
      ) : null}
      {shown || error ? null : (
        <div className="xlsx-editor__first">
          <FirstView item={item} label="Opening the file" />
        </div>
      )}
      {waitingLong && !readOnly ? (
        <p className="xlsx-editor__note" data-note="waiting">
          Waiting for the live copy of this file
        </p>
      ) : null}
      {snapshot && snapshot.dropped > 0 ? (
        <p className="xlsx-editor__note" data-note="csv-first-sheet">
          A .csv file keeps only the first sheet when it is saved.
        </p>
      ) : null}
      {error ? (
        <p className="xlsx-editor__note xlsx-editor__note--error" role="alert" data-note="error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
