// The live editor (lazy chunk): Tiptap 3 bound to docs-app's Y.Doc and awareness.
import { lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { buildExtensions, awarenessUser } from "./extensions";
import { liveKitParts } from "./nodeViews";
import { makeApi, outlineOf, selectionInfo } from "./api";
import { ViewKitContext, type ViewKit } from "../views/kit";
import { widthClass } from "../dom";
import type { DocEditorProps, OutlineItem } from "../types";
import { FEATURES, type FeatureCtx } from "./features";
import type { FormatStorage } from "./features/format/extension";
import { SuggestOverlay } from "./suggest";
import { CommentAnchors, commentSelection, listenCommentKey, setThreads } from "./comments";
import { holdUndo, isLocked, lockExtension } from "./lock";
import { fragmentProblem } from "./schemaCheck";
import { pendingUploads } from "./features/media/state";
import { recentFor } from "./features/inline/recent";
import { reserveFor } from "../views/reserve";
import { dropCaretWhenHidden, Follow, jumpTo, setCommenting } from "./multiplayer";
import { KeyboardScroll } from "./keyboardScroll";
import type { Awareness } from "y-protocols/awareness";

export { fragmentProblem };
export { inlineHighlights } from "../highlights";
import "../styles/editor.css";
import "../styles/live.css";
import "../styles/ui.css";

/** An include's page in the live editor: DocStatic, loaded with the first include body (not the editor's first load). */
const Static = lazy(() => import("../DocStatic").then((m) => ({ default: m.DocStatic })));

export interface ImplProps extends DocEditorProps {
  /** Called once the editor's DOM (node views included) has painted: the wrapper drops the static copy. */
  onMounted(): void;
  /** Where the fixed toolbar renders (the host's slot, or DocEditor's reserved row). */
  toolbarEl: HTMLElement | null;
}

const OUTLINE_MS = 300;

function useOutline(editor: ReturnType<typeof useEditor>, props: ImplProps) {
  const last = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { onOutline, visible } = props;
  useEffect(() => {
    if (!editor || !onOutline) return;
    const emit = () => {
      timer.current = null;
      const items: OutlineItem[] = outlineOf(editor.state.doc);
      const key = JSON.stringify(items);
      if (key !== last.current) {
        last.current = key;
        onOutline(items);
      }
    };
    const onUpdate = () => {
      if (!visible || timer.current) return;
      timer.current = setTimeout(emit, OUTLINE_MS);
    };
    if (visible) emit();
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [editor, onOutline, visible]);
}

/** Reports the pending-upload count whenever it changes (the host may warn before the page is left). */
function useUploadsPending(editor: ReturnType<typeof useEditor>, onPending: ImplProps["onUploadsPending"]) {
  const ref = useRef(onPending);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  ref.current = onPending;
  useEffect(() => {
    if (!editor) return;
    let last = 0;
    const fire = () => {
      const n = editor.isDestroyed ? 0 : pendingUploads(editor.state);
      if (n === last) return;
      last = n;
      ref.current?.(n);
    };
    editor.on("transaction", fire);
    return () => {
      editor.off("transaction", fire);
      if (last) ref.current?.(0);
    };
  }, [editor]);
}

function useSelectionEvents(editor: ReturnType<typeof useEditor>, onSelection: ImplProps["onSelection"]) {
  useEffect(() => {
    if (!editor || !onSelection) return;
    let frame = 0;
    const fire = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        onSelection(editor.isFocused || !editor.state.selection.empty ? selectionInfo(editor) : null);
      });
    };
    editor.on("selectionUpdate", fire);
    editor.on("blur", fire);
    return () => {
      editor.off("selectionUpdate", fire);
      editor.off("blur", fire);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [editor, onSelection]);
}

/** Starting a comment (button or Mod-Alt-M) dismisses the selection bubble for this selection: one Escape then
 * reaches the host's composer. */
function sendComment(editor: Editor | null, send: DocEditorProps["onCommentSelection"], aw: Awareness): boolean {
  if (!editor || editor.isDestroyed || !send) return false;
  const sel = commentSelection(editor.view);
  if (!sel) return false;
  const fmt = editor.storage.osFormat as FormatStorage | undefined;
  if (fmt) {
    fmt.quiet = { from: editor.state.selection.from, to: editor.state.selection.to };
    fmt.hideBubble?.();
  }
  setCommenting(editor, aw, true);
  send(sel);
  return true;
}

const rootAttrs = (locked: boolean): Record<string, string> => ({
  class: "os-doc-body",
  "aria-label": "Page content",
  "aria-multiline": "true",
  "aria-readonly": String(locked),
  role: "textbox",
  translate: "no",
});

export default function DocEditorImpl(props: ImplProps) {
  const { ydoc, awareness, field = "default", readOnly, visible, user, services, width, pageId, placeholder } = props;
  reserveFor(user.id);
  recentFor(user.id);
  const [schemaError, setSchemaError] = useState<Error | null>(null);
  const errorRef = useRef(props.onSchemaMismatch);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  errorRef.current = props.onSchemaMismatch;
  const lockFor = (e: Error) => {
    lockedRef.current = true;
    setSchemaError(e);
    errorRef.current?.(e, fragmentProblem(ydoc.getXmlFragment(field)) ?? { nodes: [], marks: [], count: 0 });
  };
  const locked = isLocked(readOnly, schemaError);
  const lockedRef = useRef(locked);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  lockedRef.current = locked;
  const ui = useRef({ openFind: () => {}, openShortcuts: () => {}, openLink: () => false });
  const commentClick = useRef(props.onCommentClick);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  commentClick.current = props.onCommentClick;
  const commentSel = useRef(props.onCommentSelection);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  commentSel.current = props.onCommentSelection;
  const resolved = useRef(props.onAnchorsResolved);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  resolved.current = props.onAnchorsResolved;
  const editorRef = useRef<Editor | null>(null);
  const live = useRef({ services, pageId, user });
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  live.current = { services, pageId, user };
  const ctx = useMemo<FeatureCtx>(
    () => ({
      get services() {
        return live.current.services;
      },
      get pageId() {
        return live.current.pageId;
      },
      get user() {
        return live.current.user;
      },
      readOnly: () => lockedRef.current,
      canComment: () => !!commentSel.current,
      comment: () => sendComment(editorRef.current, commentSel.current, awareness),
      // oxlint-disable-next-line react/refs -- the ui handle is made once
      ui: ui.current,
    }),
    // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- made once
    [],
  );
  const extensions = useMemo(
    () =>
      // oxlint-disable-next-line react/refs -- read inside a callback, not during render
      buildExtensions({
        ydoc,
        field,
        awareness,
        user,
        placeholder,
        // oxlint-disable-next-line react/refs -- read inside a callback, not during render
        extra: [lockExtension(() => lockedRef.current), KeyboardScroll, CommentAnchors.configure({ onClick: (id) => commentClick.current?.(id), onResolved: (r) => resolved.current?.(r) }), ...FEATURES.flatMap((f) => f.extensions?.(ctx) ?? [])],
        onInvalidContent: (e) => lockFor(e),
      }),
    // The user is applied with updateUser below; rebuilding on it would recreate the editor.
    // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- left out on purpose: a change there needs no re-run
    [ydoc, field, awareness, placeholder],
  );
  const editor = useEditor(
    {
      extensions,
      editable: !locked,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      injectCSS: false,
      enableContentCheck: true,
      onContentError: ({ error }) => lockFor(error),
      editorProps: { attributes: rootAttrs(locked) },
    },
    [extensions],
  );

  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  editorRef.current = editor;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- left out on purpose: a change there needs no re-run
  useEffect(() => (editor ? listenCommentKey(editor.view, () => sendComment(editor, commentSel.current, awareness)) : undefined), [editor, awareness]);
  useEffect(() => (editor && !editor.isDestroyed && locked ? holdUndo(editor.state) : undefined), [editor, locked]);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable === locked) editor.setEditable(!locked);
    editor.setOptions({ editorProps: { ...editor.options.editorProps, attributes: rootAttrs(locked) } });
  }, [editor, locked]);

  useEffect(() => {
    if (editor && !editor.isDestroyed && awareness) editor.commands.updateUser?.(awarenessUser(user));
  }, [editor, awareness, user]);

  useEffect(() => dropCaretWhenHidden(awareness, visible), [visible, awareness]);

  useOutline(editor, props);
  useSelectionEvents(editor, props.onSelection);
  useUploadsPending(editor, props.onUploadsPending);
  const { comments, activeThread } = props;
  useEffect(() => {
    if (editor && !editor.isDestroyed) setThreads(editor.view, editor.storage.osComments, comments ?? [], activeThread ?? null);
  }, [editor, comments, activeThread]);

  const readyRef = useRef(props.onReady);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  readyRef.current = props.onReady;
  const followRef = useRef(props.onFollowChange);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  followRef.current = props.onFollowChange;
  useEffect(() => {
    if (!editor) return;
    const follow = new Follow(editor.view, awareness, (c) => followRef.current?.(c));
    const room = { jumpTo: (c: number) => jumpTo(editor.view, c), follow: (c: number | null) => follow.set(c), setCommenting: (on: boolean) => setCommenting(editor, awareness, on) };
    readyRef.current?.(makeApi(editor, { openFind: () => ui.current.openFind(), openShortcuts: () => ui.current.openShortcuts(), ...room }));
    return () => follow.destroy();
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- left out on purpose: a change there needs no re-run
  }, [editor, awareness]);

  const mountedRef = useRef(props.onMounted);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  mountedRef.current = props.onMounted;
  useLayoutEffect(() => {
    let a = 0;
    let b = 0;
    a = requestAnimationFrame(() => {
      b = requestAnimationFrame(() => mountedRef.current());
    });
    return () => {
      cancelAnimationFrame(a);
      cancelAnimationFrame(b);
    };
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- listed on purpose to re-run when they change
  }, [editor]);

  const kit: ViewKit = useMemo(
    () => ({ ...liveKitParts, Static, live: true, editable: !locked, services, pageId, outline: () => (editor ? outlineOf(editor.state.doc) : []) }),
    [locked, services, pageId, editor],
  );

  return (
    <ViewKitContext.Provider value={kit}>
      <div className={`os-doc ${widthClass(width)}`} data-readonly={locked ? "true" : undefined}>
        <EditorContent editor={editor} />
      </div>
      {editor && visible ? (
        <>
          {/* oxlint-disable-next-line react/refs -- ctx holds refs that features read in callbacks */}
          {FEATURES.map((f) => (f.Overlay ? <f.Overlay key={f.name} editor={editor} ctx={ctx} visible={visible} toolbarSlot={locked ? null : props.toolbarEl} /> : null))}
          <SuggestOverlay />
        </>
      ) : null}
    </ViewKitContext.Provider>
  );
}
