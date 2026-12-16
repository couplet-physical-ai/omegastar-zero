// The page's body: the cached content painted at once (DocStatic), then the live editor on the page's Y.Doc (local
// copy + room, loaded after the paint: liveLayer.ts) taking over once the doc holds the page.

import { useEffect, useMemo, useRef, useState } from "react";
import { docsTransport, cache, docs } from "../../data/store";
import { asConnectError } from "../../host/connect";
import type { LiveDoc } from "../../data/liveDoc";
import { paths } from "../../data/client";
import type { LiveState } from "../../data/live";
import { atLeast, type Page } from "../../data/types";
import { liveLayer, loadLiveLayer, type LiveLayer } from "./liveLayer";
import { onDocLinkClick } from "./linkRoute";
import { shareServer } from "../../host/shell";
import { loadEditor, loadStatic, preloadEditor, saveData, type AnchorsResolved, type DocEditorApi, type DocServices, type DocUser, type EditorModule, type InlineThread, type OutlineItem, type SchemaMismatchInfo, type SelectionInfo, type StaticModule, type CommentSelection } from "../../shell/editorApi";
import { REPLACED } from "../../data/liveCodes";
import { useDocsPerson } from "../../data/person";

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

export const ANONYMOUS = "anonymous";

/** 4409: the level is read again (the page refetches for everyone watching it); "read-only now"? */
async function rereadLevel(pageId: string): Promise<boolean> {
  const p = await docs().pageAs(pageId, "none");
  cache.invalidate(paths.page(pageId));
  return !atLeast(p.my_level, "edit");
}

const REFUSED: Record<number, number> = { 401: 4401, 403: 4403, 404: 4404 };

/** A socket that never opened: the page's meta says whether that was a refusal (401/403/404) or the network. */
async function refusalOf(pageId: string): Promise<number | null> {
  try {
    await docs().pageAs(pageId, "none");
    return null;
  } catch (e) {
    return REFUSED[asConnectError(e).status] ?? null;
  }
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
    const l = layer.acquireLiveDoc(page.id, {
      connect: docsTransport().socket,
      readOnly,
      owner: user.id,
      onLevelChanged: () => rereadLevel(page.id),
      probe: () => refusalOf(page.id),
      noLocal: user.id === ANONYMOUS,
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
      epoch: page.doc_epoch ?? null,
    });
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    setLive(l);
    setState(l.provider.current);
    const off = l.onChange((s) => (s.gone === REPLACED ? setGeneration((g) => g + 1) : setState({ ...s })));
    return () => {
      off();
      l.release();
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
  // The editor's multiplayer props (its collab series): a spread, so an editor without them ignores them.
  const collab = { onFollowChange: props.onFollowChange };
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
  // oxlint-disable-next-line react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
  const initial = useMemo(() => page.content, [page.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const person = useDocsPerson();
  useOpenTimings(page.id, readOnly);
  useDocLinkClicks(visible, services.openLink);
  const ready = useRef<BodyProps["onReady"]>(undefined);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  ready.current = (api) => {
    mark(`docs:live:${page.id}`);
    if (!readOnly && !readOnlyNotice) mark(`docs:editable:${page.id}`);
    onReady?.(api);
  };
  // The editor's own per-person state (its recover notices, keyed by user.id) waits for the person (GET /docs/me).
  if ((viewer || !known) && still && live && layer) {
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
        onReady={(api) => ready.current?.(api)}
        onOutline={onOutline}
        onHighlightClick={onCommentClick}
        onAnchorsResolved={onAnchorsResolved}
        awareness={live.provider.awareness}
        onFollowChange={props.onFollowChange}
      />
    );
  }
  if (editor && live && !viewer && known) {
    const Editor = editor.DocEditor;
    return (
      <Editor
        key={`${page.id}:${user.id}:${live.doc.guid}`}
        ydoc={live.doc}
        awareness={live.provider.awareness}
        readOnly={readOnly || !!readOnlyNotice}
        user={user}
        width={page.width}
        initial={initial}
        services={services}
        visible={visible}
        synced={synced}
        pageId={page.id}
        comments={comments}
        activeThread={activeThread ?? null}
        toolbarSlot={toolbarSlot}
        onReady={(api) => ready.current?.(api)}
        onOutline={onOutline}
        onSelection={onSelection}
        onCommentClick={onCommentClick}
        onCommentSelection={onCommentSelection}
        onSchemaMismatch={onSchemaMismatch}
        onSchemaRecovered={onSchemaRecovered}
        onAnchorsResolved={onAnchorsResolved}
        onUploadsPending={onUploadsPending}
        {...collab}
      />
    );
  }
  if (still) {
    const Static = still.DocStatic;
    return <Static doc={initial} width={page.width} services={services} pageId={page.id} person={person} />;
  }
  return <StaticFirstPaint doc={initial} width={page.width} />;
}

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

/** User Timing marks for page-open QA: docs:static (first content), docs:live (follows the room), docs:editable. */
function mark(name: string) {
  if (typeof performance !== "undefined" && !performance.getEntriesByName(name).length) performance.mark(name);
}

/** After the first paint: mark it, and for editors warm the Tiptap chunk at idle (never for viewers or Save-Data). */
function useOpenTimings(pageId: string, readOnly: boolean) {
  useEffect(() => {
    mark(`docs:static:${pageId}`);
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
