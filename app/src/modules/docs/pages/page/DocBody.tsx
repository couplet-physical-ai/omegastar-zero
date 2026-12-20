// The page's body: the cached content painted at once (DocStatic), then the live editor on the page's Y.Doc (local
// copy + room, loaded after the paint: liveLayer.ts) taking over once the doc holds the page.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeptText, LiveDoc } from "../../data/liveDoc";
import type { LiveState } from "../../data/live";
import { atLeast, type Page } from "../../data/types";
import { liveLayer, loadLiveLayer, type LiveLayer } from "./liveLayer";
import { onDocLinkClick } from "./linkRoute";
import { shareServer } from "../../host/shell";
import { loadEditor, loadStatic, preloadEditor, saveData, type AnchorsResolved, type DocEditorApi, type DocEditorProps, type DocServices, type DocUser, type EditorModule, type InlineThread, type OutlineItem, type SchemaMismatchInfo, type SelectionInfo, type StaticModule, type StaticPaint, type CommentSelection } from "../../shell/editorApi";
import { Skeleton } from "../../shell/ui";
import { REPLACED } from "../../data/liveCodes";
import { useDocsPerson } from "../../data/person";
import { ANONYMOUS, bodyHolds, bodyReady, liveOptions, markOnce, whenShown } from "./open";
import { clickAt, keptClick, placeCaret, type QueuedClick } from "./caretQueue";

export interface BodyProps {
  page: Page;
  user: DocUser;
  services: DocServices;
  visible: boolean;
  onReady?(api: DocEditorApi): void;
  onOutline?(items: OutlineItem[]): void;
  onSelection?(s: SelectionInfo | null): void;
  onCommentClick?(threadId: string): void;
  /** Set only when the person may comment: the editor's selection menu shows Comment and ⌥⌘M works. */
  onCommentSelection?(sel: CommentSelection): void;
  onSchemaMismatch?(e: Error, info: SchemaMismatchInfo): void;
  onSchemaRecovered?(): void;
  onLive?(live: LiveDoc | null, state: LiveState | null): void;
  /** The editor's code (entry or Tiptap chunk) failed to load. */
  onEditorFailed?(): void;
  comments?: InlineThread[];
  activeThread?: string | null;
  /** Which inline threads the live body found in the text (the editor, or the viewers' static renderer). */
  onAnchorsResolved?(r: AnchorsResolved): void;
  /** Uploads this tab holds that are not in the page yet (the editor's count, 0 when all landed). */
  onUploadsPending?(count: number): void;
  /** Set: the page opens read-only with this said above it (Docs is updating). */
  readOnlyNotice?: string | null;
  /** Where the editor's fixed toolbar renders (the page header's slot). */
  toolbarSlot?: HTMLElement | null;
  /** The editor started or stopped following someone's caret (an awareness client; null: stopped). */
  onFollowChange?(client: number | null): void;
}

let editorMod: EditorModule | null = null;
let staticMod: StaticModule | null = null;

/** The static renderer first, the editor's entry next (only for commenters and up); each renders once it is in. */
function useEditorModules(wantEditor: boolean, onFailed?: () => void): { editor: EditorModule | null; still: StaticModule | null } {
  const [editor, setEditor] = useState<EditorModule | null>(editorMod);
  const [still, setStill] = useState<StaticModule | null>(staticMod ?? editorMod);
  const failed = useRef(onFailed);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  failed.current = onFailed;
  useEffect(() => {
    let on = true;
    const fail = () => on && failed.current?.();
    if (!still) void loadStatic().then((x) => on && setStill((staticMod = x)), () => {});
    // The entry, then the Tiptap chunk behind it (DocEditor loads it too; this one only hears a failure).
    if (wantEditor) void loadEditor().then((x) => (on && setEditor((editorMod = x)), x.preloadDocEditor?.()), fail).catch(fail);
    return () => void (on = false);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [wantEditor]); // eslint-disable-line react-hooks/exhaustive-deps
  return { editor, still };
}

let online = false;
function listenOnline(layer: LiveLayer) {
  if (online || typeof window === "undefined") return;
  online = true;
  window.addEventListener("online", () => layer.nudgeLiveDocs());
}

/** The live layer, loaded once the page has painted (it is in already after the first page). */
function useLiveLayer(): LiveLayer | null {
  const [layer, setLayer] = useState<LiveLayer | null>(liveLayer);
  useEffect(() => {
    let on = true;
    if (!layer) void loadLiveLayer().then((m) => on && setLayer(m), () => {});
    return () => void (on = false);
  }, [layer]);
  return layer;
}

/** Holds the page's live doc while mounted; `synced` turns true when the doc holds the page. */
function useLiveDoc(layer: LiveLayer | null, page: Page, user: DocUser, visible: boolean, editing: boolean) {
  const [live, setLive] = useState<LiveDoc | null>(null);
  const [state, setState] = useState<LiveState | null>(null);
  // The room serves another document than this doc came from: open the page's live doc again (the old one closed).
  const [generation, setGeneration] = useState(0);
  const readOnly = !atLeast(page.my_level, "edit");
  useEffect(() => {
    if (!layer) return;
    listenOnline(layer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
    const l = layer.acquireLiveDoc(page.id, liveOptions(page, user.id));
    // The open may hold this doc already (open.ts): it lets go once this body holds it.
    const shown = bodyHolds(page.id);
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    setLive(l);
    // The page renders only for what it reads: a keystroke's Saving and Saved change nothing here.
    let given: PageView | null = null;
    const give = (s: LiveState) => {
      const next = pageView(l, s);
      if (given && samePageView(given, next)) return;
      given = next;
      setState({ ...s });
    };
    give(l.provider.current);
    const off = l.onChange((s) => (s.gone === REPLACED ? setGeneration((g) => g + 1) : give(s)));
    return () => {
      off();
      l.release();
      shown();
      setLive(null);
    };
  }, [layer, page.id, user.id, generation]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => live?.provider.setReadOnly(readOnly), [live, readOnly]);
  useEffect(() => live?.provider.setVisible(visible), [live, visible]);
  const mode = editing && !readOnly && !state?.readOnly && !state?.resyncing ? "editing" : "viewing";
  // The room keeps only presence whose id is the socket's own person (GET /docs/me): none until it is known. Merged
  // into what is there: the editor owns `color`/`colorAt` (its per-room claim) and keeps fields it doesn't own.
  useEffect(() => {
    if (!live || !user.id || user.id === ANONYMOUS) return;
    const aw = live.provider.awareness;
    const now = (aw.getLocalState()?.user ?? {}) as Record<string, unknown>;
    const mine = now.id === user.id ? now : {};
    aw.setLocalStateField("user", { ...mine, id: user.id, name: user.name, email: user.email, color: mine.color ?? user.color, mode, ...(user.avatar ? { avatar: user.avatar } : {}) });
  }, [live, user, mode]);
  return { live, state, synced: !!live && (state?.synced || live.synced()), readOnly: readOnly || !!state?.readOnly || !!state?.resyncing };
}

export function DocBody(props: BodyProps) {
  const { page, user, services, visible, comments, activeThread, readOnlyNotice, toolbarSlot, onReady, onOutline, onSelection, onCommentClick, onCommentSelection } = props;
  const { onSchemaMismatch, onSchemaRecovered, onLive, onEditorFailed, onAnchorsResolved, onUploadsPending } = props;
  // View-level readers never load the editor: the static renderer follows the live doc instead.
  const viewer = !atLeast(page.my_level, "comment");
  const { editor, still } = useEditorModules(!viewer, onEditorFailed);
  const layer = useLiveLayer();
  const known = user.id !== ANONYMOUS;
  const { live, state, synced, readOnly } = useLiveDoc(layer, page, user, visible, !!editor && !viewer && known && !readOnlyNotice);
  const report = useRef(onLive);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  report.current = onLive;
  useEffect(() => report.current?.(live, state), [live, state]);
  const { initial, stale } = useInitial(page, synced);
  const person = useDocsPerson();
  useOpenTimings(page.id, readOnly);
  useDocLinkClicks(visible, services.openLink);
  const ready = useBodyReady(page.id, onReady, atLeast(page.my_level, "edit") && !readOnlyNotice, readOnly || !!readOnlyNotice);
  const onEditorReady = useCallback((api: DocEditorApi) => ready(api, true), [ready]);
  // The page's callbacks as functions that keep their identity: the editor's slot renders only when its data changes.
  const on = {
    onOutline: useStable(onOutline),
    onSelection: useStable(onSelection),
    onCommentClick: useStable(onCommentClick),
    onCommentSelection: useStable(onCommentSelection),
    onSchemaMismatch: useStable(onSchemaMismatch),
    onSchemaRecovered: useStable(onSchemaRecovered),
    onAnchorsResolved: useStable(onAnchorsResolved),
    onUploadsPending: useStable(onUploadsPending),
    // The editor's multiplayer props (its collab series): an editor without them ignores them.
    onFollowChange: useStable(props.onFollowChange),
  };
  // Commenters and up: one static copy at one place, from the first paint until the editor beside it is on screen.
  const editorKey = editor && live && !viewer && known ? `${page.id}:${user.id}:${live.doc.guid}` : null;
  const { paint, tell } = useStaticPaint(editorKey, initial);
  // The editor's own per-person state (its recover notices, keyed by user.id) waits for the person (GET /docs/me).
  // A page read from disk without its body (a large page) shows the loading look until its body or its doc is in.
  const bodyless = initial === undefined && !synced;
  if ((viewer || !known) && still && live && layer && !bodyless) {
    const LiveStatic = layer.LiveStatic;
    return (
      <LiveStatic
        Static={still.DocStatic}
        ydoc={live.doc}
        synced={synced}
        visible={visible}
        initial={initial}
        base={{ width: page.width, services, pageId: page.id, person }}
        comments={comments}
        activeThread={activeThread}
        onReady={(api) => ready(api, false)}
        onOutline={onOutline}
        onHighlightClick={onCommentClick}
        onAnchorsResolved={onAnchorsResolved}
        awareness={live.provider.awareness}
        onFollowChange={props.onFollowChange}
      />
    );
  }
  const Static = still?.DocStatic;
  if (viewer || !known) {
    if (bodyless) return <Skeleton rows={6} className="dx-page-loading" />;
    return Static ? <Static doc={initial} width={page.width} services={services} pageId={page.id} person={person} /> : <StaticFirstPaint doc={initial} width={page.width} />;
  }
  return (
    <>
      {!Static && !bodyless && <StaticFirstPaint doc={initial} width={page.width} />}
      <div className="os-doc-host">
        {paint && (paint.doc === undefined ? <Skeleton rows={6} className="dx-page-loading" /> : Static && <Static {...paint} width={page.width} services={services} pageId={page.id} person={person} />)}
        {editorKey && (
          <EditorSlot
            Editor={editor!.DocEditor}
            key={editorKey}
            ydoc={live!.doc}
            awareness={live!.provider.awareness}
            readOnly={readOnly || !!readOnlyNotice}
            user={user}
            width={page.width}
            initial={initial}
            initialStale={stale}
            services={services}
            visible={visible}
            synced={synced}
            pageId={page.id}
            comments={comments}
            activeThread={activeThread ?? null}
            toolbarSlot={toolbarSlot}
            onReady={onEditorReady}
            onStatic={tell}
            {...on}
          />
        )}
      </div>
    </>
  );
}

/** The page JSON the static copy starts from.
 *  It follows each newer read of the page until the doc holds the page, so a fresh read replaces a disk copy.
 *  `stale`: a read after that carries a newer content_rev. */
function useInitial(page: Page, synced: boolean): { initial: unknown; stale: boolean } {
  const now = { id: page.id, rev: page.content_rev, content: page.content };
  const [kept, setKept] = useState(now);
  const moved = kept.id !== now.id || kept.rev !== now.rev || (kept.content === undefined && now.content !== undefined);
  // Render-time update of this component's own state (React's pattern for state that follows a prop).
  if (moved && !synced) setKept(now);
  const shown = moved && !synced ? now : kept;
  return { initial: shown.content, stale: synced && page.content_rev > shown.rev };
}

/** What the body's static copy paints: the page JSON, until the editor says otherwise (DocEditor onStatic).
 *  Then what that editor says, and nothing once it is on screen. `tell` is how the editor says it. */
function useStaticPaint(editorKey: string | null, initial: unknown): { paint: StaticPaint | null; tell?: (p: StaticPaint | null) => void } {
  const [told, setTold] = useState<{ from: string; paint: StaticPaint | null } | null>(null);
  const first = useRef(initial);
  // oxlint-disable-next-line react/refs -- a latest-value ref written during render on purpose, read in the callback
  first.current = initial;
  const tell = useMemo(
    () =>
      editorKey
        ? (paint: StaticPaint | null) =>
            setTold((prev) => {
              // The paint on screen: an equal one changes nothing, and nothing renders.
              const now = prev?.from === editorKey ? prev.paint : { doc: first.current };
              return samePaint(now, paint) ? prev : { from: editorKey, paint };
            })
        : undefined,
    [editorKey],
  );
  return { paint: told && told.from === editorKey ? told.paint : { doc: initial }, tell };
}

const PAINT_KEYS = ["doc", "highlights", "threads", "activeThread", "onHighlightClick", "onAnchorsResolved"] as const;
const samePaint = (a: StaticPaint | null, b: StaticPaint | null) => a === b || (!!a && !!b && PAINT_KEYS.every((k) => a[k] === b[k]));

/** What the page and the body read of a room. Saving and unsent edits move on every keystroke; the Saved word and the
 *  room line follow those themselves (useRoomState). */
interface PageView {
  state: LiveState;
  synced: boolean;
  kept: KeptText | null;
  keptSent: boolean;
}

const pageView = (l: LiveDoc, state: LiveState): PageView => ({ state, synced: l.synced(), kept: l.kept(), keptSent: l.keptSent() });

const PAGE_FIELDS = ["status", "synced", "readOnly", "gone", "goneAsked", "busy", "refused", "resyncing"] as const;

const samePageView = (a: PageView, b: PageView) =>
  a.synced === b.synced && a.kept === b.kept && a.keptSent === b.keptSent && PAGE_FIELDS.every((k) => a.state[k] === b.state[k]);

/** A function that keeps its identity and calls the latest `fn`; none while `fn` is none (the editor tells those apart). */
function useStable<A extends unknown[], R>(fn: ((...a: A) => R) | undefined): ((...a: A) => R) | undefined {
  const latest = useRef(fn);
  // oxlint-disable-next-line react/refs -- a latest-value ref written during render on purpose
  latest.current = fn;
  const stable = useCallback((...a: A) => latest.current!(...a), []);
  return fn ? stable : undefined;
}

/** The editor, rendered again only when one of its props changed. */
const EditorSlot = memo(function EditorSlot({ Editor, ...props }: DocEditorProps & { Editor: EditorModule["DocEditor"] }) {
  return <Editor {...props} />;
});

/** While shown: links in the body follow linkRoute's rules, not the browser's (see onDocLinkClick). */
function useDocLinkClicks(visible: boolean, openLink: (url: string) => void) {
  useEffect(() => {
    if (!visible) return;
    const on = onDocLinkClick(shareServer(), openLink);
    document.addEventListener("click", on);
    document.addEventListener("auxclick", on);
    return () => {
      document.removeEventListener("click", on);
      document.removeEventListener("auxclick", on);
    };
  }, [visible, openLink]);
}

/** The body takes input once its live editor is on screen (a reader's live body is at once). Then the open's marks
 *  and measure (open.ts), and for editors the caret where they clicked before that. */
function useBodyReady(pageId: string, onReady: BodyProps["onReady"], mayType: boolean, readOnly: boolean) {
  const queued = useRef<QueuedClick | null>(null);
  useEffect(() => {
    if (!mayType) return;
    const click = (e: MouseEvent) => void (keptClick(e.target) && (queued.current = clickAt(e.clientX, e.clientY)));
    document.addEventListener("click", click, true);
    return () => document.removeEventListener("click", click, true);
  }, [mayType]);
  const latest = useRef({ onReady, readOnly });
  // oxlint-disable-next-line react/refs -- a latest-value ref written during render on purpose, read in callbacks
  latest.current = { onReady, readOnly };
  const waiting = useRef<() => void>(() => {});
  useEffect(() => () => waiting.current(), []);
  return useCallback((api: DocEditorApi, editor: boolean) => {
    latest.current.onReady?.(api);
    waiting.current();
    waiting.current = whenShown(() => {
      const editable = editor && !latest.current.readOnly;
      bodyReady(pageId, editable);
      const q = queued.current;
      queued.current = null;
      if (q && editable) placeCaret(q);
    });
  }, [pageId]);
}

/** After the first paint: mark it, and for editors warm the Tiptap chunk at idle (never for viewers or Save-Data). */
function useOpenTimings(pageId: string, readOnly: boolean) {
  useEffect(() => {
    markOnce(`docs:static:${pageId}`);
    if (readOnly || saveData()) return;
    const idle = (window as { requestIdleCallback?: (f: () => void, o?: object) => number }).requestIdleCallback;
    const h = idle ? idle(preloadEditor, { timeout: 4000 }) : window.setTimeout(preloadEditor, 1500);
    return () => (idle ? (window as unknown as { cancelIdleCallback(h: number): void }).cancelIdleCallback(h) : clearTimeout(h));
  }, [pageId, readOnly]);
}

/** Before the editor's code is in: the page's text as plain blocks (no layout shift when the editor paints). */
function StaticFirstPaint({ doc, width }: { doc: unknown; width: Page["width"] }) {
  const blocks = useMemo(() => plainBlocks(doc), [doc]);
  return (
    <div className={`dx-doc dx-doc-static w-${width}`} aria-busy="true">
      {blocks.map((b, i) => (b.h ? <div key={i} className={`dx-plain-h h${b.h}`}>{b.text}</div> : <p key={i}>{b.text || "\u00a0"}</p>))}
    </div>
  );
}

interface PlainBlock {
  h: number;
  text: string;
}

function textOf(n: { text?: string; content?: unknown[] }): string {
  if (typeof n.text === "string") return n.text;
  return (n.content ?? []).map((c) => textOf(c as { text?: string; content?: unknown[] })).join("");
}

export function plainBlocks(doc: unknown): PlainBlock[] {
  const root = doc as { content?: { type: string; attrs?: { level?: number }; content?: unknown[] }[] } | null;
  return (root?.content ?? []).slice(0, 400).map((n) => ({ h: n.type === "heading" ? Math.min(3, Number(n.attrs?.level ?? 1)) : 0, text: textOf(n as never) }));
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
