// docs.page: one doc page. Breadcrumbs (in the stage bar), the title, who owns it and who is here, the always-live
// body, and the right rail. Params: ds (space key; `_` until known), pg (page id), a (an #h-/#b- anchor).

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { PageProps } from "../../host/omega";
import { useTabApi } from "../../host/omega";
import { useDocsQuery, useMe, usePage, useTree } from "../../data/hooks";
import { cache, docs } from "../../data/store";
import { GONE_ASKED_404, TERMINAL } from "../../data/liveCodes";
import { liveLayer, withLiveLayer } from "./liveLayer";
import { showLinkToast } from "../../host/shell";
import { Lock } from "lucide-react";
import { paths } from "../../data/client";
import type { LiveDoc } from "../../data/liveDoc";
import type { LiveState } from "../../data/live";
import type { Page } from "../../data/types";
import { useDocsView } from "../../shell/view";
import { docsHref, docsRef, isPlainClick, ANCHOR } from "../../shell/nav";
import { warnOnLeave } from "../../data/leave";
import { docsWebLink } from "../../shell/links";
import { DocsProblem, problemKind } from "../../shell/ui";
import type { AnchorsResolved, CommentSelection, DocEditorApi, DocUser, OutlineItem, SelectionInfo } from "../../shell/editorApi";
import { DocBody } from "./DocBody";
import { PageLoading } from "./PageLoading";
import { PageHeader } from "./PageHeader";
import type { CollabApi } from "./PresenceRow";
import { useCommentSignals } from "./comments/signal";
import { CopyUnsaved, RoomLine, unsavedLine, unsentOf, type Unsent } from "./RoomLine";
import { ContentLine, mismatchOf, type Mismatch } from "./ContentLine";
import { linkOpener, makeServices } from "./services";
import { userColor } from "./presence";
import { SCHEMA_VERSION } from "../../schema/spec";
import { RequestAccess } from "../../shell/share/RequestAccess";
import { ShareDialog } from "../../shell/share/ShareDialog";
import { MoveCopyDialog, PageActions, type MoveCopyMode } from "./actions";
import { PageRail, useRailState } from "./rail";
import { CommentsPanel, setOrphans, startInlineDraft, useCommentCount, useInlineThreads, usePageUi } from "./comments";
import { atLeast } from "../../data/types";
import { TrashedPage } from "./TrashedPage";

export const UPDATING = "Docs is updating. Reload Omega Star to keep editing; this page is read-only until then.";

import "./page.css";

// A page left with changes the server never confirmed: its room closed after 5 s; this computer keeps them.
withLiveLayer((m) =>
  m.onGaveUp((id) => {
    const title = cache.peek<Page>(paths.page(id))?.title || "Untitled";
    showLinkToast("Changes not saved yet", `${title}: kept on this computer, and sent when you open the page again.`);
  }),
);

export default function DocsPage(props: PageProps) {
  const pg = props.tab.page.params?.pg ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(pg)) return <NoPage {...props} />;
  return <PageView key={pg} {...props} pageId={pg.toLowerCase()} />;
}

const NOT_AVAILABLE = "Page not available";

function NoPage(props: PageProps) {
  useDocsView(props, { title: NOT_AVAILABLE });
  return (
    <div className="page dx-view">
      <h1 className="sr-only">{NOT_AVAILABLE}</h1>
      <DocsProblem kind="no-access" what="This page" />
    </div>
  );
}

/** The room shut for good (4403/4404): what is kept of the page is only what the person typed that never landed. */
interface Gone {
  pageId: string;
  code: number;
  asked: boolean;
  unsent: Unsent | null;
  space: string;
  spaceName: string;
}

function PageView(props: PageProps & { pageId: string }) {
  const { pageId, tab, setParams } = props;
  const [goneAny, setGone] = useState<Gone | null>(null);
  const gone = goneAny?.pageId === pageId ? goneAny : null;
  // Once gone, nothing watches the page: its forgotten copy isn't fetched back into the cache.
  const q = usePage(gone ? null : pageId);
  const goneTree = useTree(gone ? gone.space : null);
  const listed = gone ? goneTree.index?.byId.get(pageId) ?? null : null;
  useForgetGone(pageId, gone);
  const page = gone ? undefined : q.data;
  const me = useMe().data;
  const ds = tab.page.params?.ds ?? "_";
  // The short link and moves: the address follows the page's real space (replaceState, no history entry).
  useEffect(() => {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
    if (page && page.space_key !== ds) setParams({ ds: page.space_key });
  }, [page?.space_key, ds]); // eslint-disable-line react-hooks/exhaustive-deps
  const goneTrail = listed && gone ? [{ label: gone.spaceName, to: docsRef.space(gone.space) }, { label: listed.title || "Untitled", icon: listed.icon }] : null;
  const trail = gone
    ? goneTrail
    : page
    ? [
        { label: page.space.name, icon: page.space.icon, to: docsRef.space(page.space_key) },
        ...page.ancestors.map((a) => ({ label: a.title || "Untitled", icon: a.icon, to: docsRef.page(a.space_key, a.id) })),
        { label: page.title || "Untitled", icon: page.icon },
      ]
    : null;
  const title = gone ? (listed ? listed.title || "Untitled" : NOT_AVAILABLE) : page ? page.title || "Untitled" : q.error ? NOT_AVAILABLE : "";
  useDocsView(props, { title, trail, space: gone ? (listed ? gone.space : null) : page?.space_key ?? (ds !== "_" ? ds : null) });

  if (gone) return <GonePage gone={gone} title={listed ? listed.title || "Untitled" : null} spaceShown={!!goneTree.data} open={props.open} />;
  if (!page && q.error) return <PageProblem error={q.error} pageId={pageId} retry={() => void q.refresh()} />;
  if (!page) return <PageLoading />;
  if (page.deleted_at) return <TrashedPage page={page} open={props.open} />;
  const outdated = typeof me?.schema_version === "number" && me.schema_version > SCHEMA_VERSION;
  return <LoadedPage {...props} page={page} me={me?.person ?? null} outdated={outdated} onGone={setGone} />;
}

/** After the page view let go of it: the doc leaves memory, the page's cached copies leave memory and disk, and the
 *  tree, crumbs and lists ask the server again (a page the person can no longer see drops out of them). */
function useForgetGone(pageId: string, gone: Gone | null) {
  useEffect(() => {
    if (!gone) return;
    liveLayer()?.dropLiveDoc(pageId);
    cache.forget(paths.page(pageId), paths.ancestors(pageId), (k) => k.startsWith(`${paths.page(pageId)}?`), paths.tree(gone.space));
    cache.invalidate(paths.recent(), paths.starred(), paths.spaces());
  }, [gone, pageId]);
}

/** The whole body once access went: the reason with a lock, the person's own unsaved text behind Copy, and what
 *  they can do next. The title shows only while the tree still lists the page for them. */
function GonePage({ gone, title, spaceShown, open }: { gone: Gone; title: string | null; spaceShown: boolean; open: PageProps["open"] }) {
  const reason = gone.code === 4404 && gone.asked ? GONE_ASKED_404 : TERMINAL.get(gone.code) ?? "";
  const [asking, setAsking] = useState(false);
  // Their unsaved text lives in this tab only: closing it asks first.
  useEffect(() => (gone.unsent ? warnOnLeave(() => true) : undefined), [gone.unsent]);
  const canAsk = gone.code === 4403 || (gone.code === 4404 && gone.asked);
  const back = spaceShown ? docsRef.space(gone.space) : docsRef.home();
  const go = (e: MouseEvent<HTMLAnchorElement>) => void (isPlainClick(e) && (e.preventDefault(), open(back)));
  return (
    <div className="page dx-view dx-page">
      <div className="dx-page-main">
        <header className="dx-head">{title ? <h1 className="dx-title">{title}</h1> : <h1 className="sr-only">{NOT_AVAILABLE}</h1>}</header>
        <p className="dx-notice dx-gone" role="status">
          <Lock size={14} aria-hidden />
          <span>{gone.unsent ? unsavedLine(gone.unsent.count, gone.code, reason) : reason}</span>
        </p>
        <div className="dx-gone-actions">
          {canAsk && !asking && (
            <button type="button" className="btn" onClick={() => setAsking(true)}>
              Request access
            </button>
          )}
          {gone.unsent?.text && <CopyUnsaved text={gone.unsent.text} label="Copy my unsent text" />}
          <a className="btn ghost" href={docsHref(back)} data-own-click onClick={go}>
            {spaceShown ? `Go to ${gone.spaceName}` : "Go to Docs home"}
          </a>
        </div>
        {asking && <RequestAccess pageId={gone.pageId} className="dx-request" autoFocus />}
      </div>
    </div>
  );
}

function PageProblem({ error, pageId, retry }: { error: unknown; pageId: string; retry(): void }) {
  const k = problemKind(error);
  return (
    <div className="page dx-view">
      <h1 className="sr-only">{NOT_AVAILABLE}</h1>
      <DocsProblem kind={k} error={error} onRetry={retry} onSignIn={() => location.reload()} />
      {k === "no-access" && <RequestAccess pageId={pageId} className="dx-request" autoFocus />}
    </div>
  );
}

function LoadedPage(props: PageProps & { page: Page; me: { id: string; name: string; email: string; avatar_url?: string | null } | null; outdated: boolean; onGone(g: Gone): void }) {
  const { page, me, visible, open, tab, onGone } = props;
  const [mismatch, setMismatch] = useState<Mismatch | null>(null);
  const [editorFailed, setEditorFailed] = useState(false);
  const notice = props.outdated ? UPDATING : null;
  const api = useRef<DocEditorApi | null>(null);
  const [outline, setOutlineState] = useState<OutlineItem[]>(() => page.outline.map((h) => ({ id: h.block_id, level: h.level, text: h.text })));
  // Live readers report the outline on every redraw: an unchanged one keeps its array, so the page doesn't re-render.
  const setOutline = useCallback((next: OutlineItem[]) => setOutlineState((prev) => (sameOutline(prev, next) ? prev : next)), []);
  const [selection, setSelectionState] = useState<SelectionInfo | null>(null);
  // Every caret move is kept for docs.read; the rail gets a new selection only when its text changes.
  const lastSelection = useRef<SelectionInfo | null>(null);
  const setSelection = useCallback((next: SelectionInfo | null) => {
    const shown = lastSelection.current;
    lastSelection.current = next;
    if (!sameSelectedText(shown, next)) setSelectionState(next);
  }, []);
  const [live, setLive] = useState<{ doc: LiveDoc | null; state: LiveState | null }>({ doc: null, state: null });
  const onLive = useCallback((doc: LiveDoc | null, state: LiveState | null) => setLive({ doc, state }), []);
  const user: DocUser = useMemo(
    () => ({ id: me?.id ?? "anonymous", name: me?.name || me?.email || "Someone", email: me?.email ?? "", color: userColor(me?.id ?? ""), ...(me?.avatar_url ? { avatar: me.avatar_url } : {}) }),
    // oxlint-disable-next-line react/preserve-manual-memoization -- the memo is kept as the Folio source wrote it
    [me?.id, me?.name, me?.email, me?.avatar_url],
  );
  const openPage = useCallback(
    (id: string, anchor?: string) => {
      const a = anchor && ANCHOR.test(anchor) ? anchor : undefined;
      open(docsRef.page("_", id, a));
    },
    [open],
  );
  // A link to this page while on it: the address may not change, so show its thread or anchor directly.
  const again = useRef<(p: Record<string, string>) => void>(() => {});
  // A read again brings an equal `images` as a new object (same signatures): the body keeps its services.
  const imagesKey = JSON.stringify(page.images ?? {});
  const services = useMemo(
    () =>
      makeServices(page.id, page.space_key, {
        openPage,
        // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
        openLink: linkOpener(open, { space: page.space_key, pageId: page.id, again: (p) => again.current(p) }),
        requestAccess: (id) => void docs().requestAccess(id, { level: "view" }).catch(() => {}),
      }, JSON.parse(imagesKey) as Record<string, string>),
    // oxlint-disable-next-line react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
    [page.id, page.space_key, imagesKey, openPage, open],
  );
  const chrome = usePageChrome(page, me?.id ?? null, tab.page.params?.t ?? null);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  again.current = (p) => {
    if (p.t) chrome.showThread(p.t);
    if (p.a && ANCHOR.test(p.a)) api.current?.scrollToBlock(p.a.slice(2), { heading: p.a[0] === "h", flash: true });
  };
  const anchor = tab.page.params?.a;
  const scrolled = useRef<string | null>(null);
  const [ready, setReady] = useState<DocEditorApi | null>(null);
  const [following, setFollowing] = useFollowing(page.id, ready);
  useCommenting(page.id, ready);
  useCommentSignals(page.id, live.doc?.provider.awareness ?? null);
  // "The text this was about was removed" comes only from this open's live body (its first report follows the clear).
  useEffect(() => setOrphans(page.id, []), [page.id]);
  const onAnchorsResolved = useCallback((r: AnchorsResolved) => setOrphans(page.id, r.orphaned), [page.id]);
  // Uploads not in the page yet live only in this tab: closing it asks first.
  const [uploading, setUploading] = useState(0);
  useEffect(() => (uploading > 0 ? warnOnLeave(() => true) : undefined), [uploading]);
  const onReady = useCallback((x: DocEditorApi) => {
    api.current = x;
    setReady(x);
    setOutline(x.getOutline());
  // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- dependencies chosen on purpose, as in the Folio source
  }, []);
  // The editor's selection menu (and ⌥⌘M, which the editor owns) start an inline thread; only for commenters.
  const onCommentSelection = useMemo(
    // oxlint-disable-next-line react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
    () => (atLeast(page.my_level, "comment") ? (sel: CommentSelection) => { const id = startInlineDraft(page.id, sel.anchor); if (id) chrome.showThread(id); } : undefined),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- dependencies chosen on purpose, as in the Folio source
    [page.my_level, page.id, chrome.showThread],
  );
  // Cold start on a link: land on its heading or block once the editor can find it.
  useEffect(() => {
    if (!anchor || !ANCHOR.test(anchor) || scrolled.current === anchor || !api.current) return;
    if (api.current.scrollToBlock(anchor.slice(2), { heading: anchor[0] === "h", flash: true })) scrolled.current = anchor;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [anchor, outline, live.state?.synced]);

  // 4403/4404: the page leaves the screen; only the person's unsaved text is kept (taken before the doc goes).
  const goneCode = live.state?.gone;
  const kept = live.doc?.kept() ?? null;
  useEffect(() => {
    if ((goneCode !== 4403 && goneCode !== 4404) || !live.doc) return;
    onGone({ pageId: page.id, code: goneCode, asked: !!live.state?.goneAsked, unsent: unsentOf(live.doc) ?? kept, space: page.space_key, spaceName: page.space.name });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [goneCode, kept]); // eslint-disable-line react-hooks/exhaustive-deps

  useTabApi(tab.id, "docs.read", () => ({
    page_id: page.id, space_key: page.space_key, title: page.title, link: docsWebLink(page.space_key, page.id), level: page.my_level,
    live: live.state?.status ?? "connecting", outline: api.current?.getOutline() ?? outline, selection: api.current?.getSelection() ?? lastSelection.current,
  }));
  useTabApi(tab.id, "docs.insert", (a) => {
    const x = (a ?? {}) as { content?: unknown; format?: "markdown" | "json" | "text"; at?: "cursor" | "end" };
    if (!api.current) throw new Error("The page is still loading. Try again in a moment.");
    if (live.state?.readOnly || page.my_level === "view" || page.my_level === "comment") throw new Error("You can't edit this page (view or comment access).");
    const ok = api.current.insertContent((x.content ?? "") as string | object, { format: x.format ?? "markdown", at: x.at ?? "cursor" });
    // The editor cleans content like a paste (refused parts go in as text); false only for unreadable JSON.
    if (!ok) throw new Error(x.format === "json" ? "That isn't page JSON the editor can read; nothing was inserted." : "The editor didn't take that content.");
    return { inserted: true };
  });

  return (
    <div className={`page dx-view dx-page w-${page.width}`}>
      <div className="dx-page-main">
        <PageActions page={page} me={me} rail={chrome.rail} setRail={chrome.setRail} onShare={chrome.share} open={open} commentCount={chrome.count} onMoveCopy={chrome.setMoveCopy} onFind={() => api.current?.openFind()} />
        <PageHeader page={page} live={live.doc} state={live.state} me={user} notice={notice ?? undefined} toolbarSlotRef={chrome.setToolbarSlot} editorFailed={editorFailed} locked={!!mismatch}
          collab={ready as CollabApi | null} following={following} onFollow={setFollowing} roomLine={
            <>
              {mismatch && <ContentLine mismatch={mismatch} page={page} />}
              <RoomLine live={live.doc} state={live.state} level={page.my_level} />
            </>
          }
        />
        <DocBody
          page={page}
          user={user}
          services={services}
          visible={visible}
          comments={chrome.threads}
          activeThread={chrome.active}
          toolbarSlot={chrome.toolbarSlot}
          onReady={onReady}
          onOutline={setOutline}
          onSelection={setSelection}
          onCommentClick={chrome.showThread}
          onCommentSelection={onCommentSelection}
          onLive={onLive}
          readOnlyNotice={notice}
          onSchemaMismatch={(_e, info) => setMismatch(mismatchOf(info, page))}
          onSchemaRecovered={() => setMismatch(null)}
          onEditorFailed={() => setEditorFailed(true)}
          onAnchorsResolved={onAnchorsResolved}
          onUploadsPending={setUploading}
          onFollowChange={setFollowing}
        />
      </div>
      <PageRail
        page={page}
        api={ready}
        outline={outline}
        rail={chrome.rail}
        setRail={chrome.setRail}
        commentCount={chrome.count}
        onShare={chrome.share}
        open={open}
        services={services}
        comments={<CommentsPanel page={page} api={ready} selection={selection} activeThread={chrome.active} onActiveThread={chrome.setActive} openPage={(id) => openPage(id)} />}
      />
      {chrome.moveCopy && <MoveCopyDialog page={page} mode={chrome.moveCopy} onClose={() => chrome.setMoveCopy(null)} onDone={(ref) => (chrome.setMoveCopy(null), open(ref))} onShare={() => (chrome.setMoveCopy(null), chrome.share())} />}
      {chrome.sharing && <ShareDialog target={{ kind: "page", page }} onClose={() => chrome.setSharing(false)} />}
    </div>
  );
}

/** The page's chrome state: rail tab, dialogs, toolbar slot, and the comment thread in focus (a link's `t` too). */
function usePageChrome(page: Page, person: string | null, linkThread: string | null) {
  const [rail, setRail] = useRailState(person);
  const [sharing, setSharing] = useState(false);
  const [moveCopy, setMoveCopy] = useState<MoveCopyMode | null>(null);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState<string | null>(linkThread);
  const threads = useInlineThreads(page.id);
  const count = useCommentCount(page.id);
  const showThread = useCallback(
    (id: string) => {
      setActive(id);
      setRail("comments");
    },
    [setRail],
  );
  // A notification or link naming a thread opens it, also when the page is already open.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    if (linkThread) showThread(linkThread);
  }, [linkThread, showThread]);
  const share = useCallback(() => setSharing(true), []);
  return { rail, setRail, sharing, setSharing, share, moveCopy, setMoveCopy, toolbarSlot, setToolbarSlot, active, setActive, threads, count, showThread };
}

/** Refetch the page now (after a level change, an access change). */
export const refreshPage = (id: string) => docs().page(id).then(() => undefined);
export const pageKey = paths.page;
export { useDocsQuery };

const sameSelectedText = (a: SelectionInfo | null, b: SelectionInfo | null) => a === b || (!!a && !!b && a.empty === b.empty && a.text === b.text);

const sameOutline = (a: OutlineItem[], b: OutlineItem[]) =>
  a.length === b.length && a.every((x, i) => x.id === b[i]?.id && x.level === b[i]?.level && x.text === b[i]?.text);

/** Which awareness client this window follows: the editor says when it starts and stops (typing, a click, Esc in the
 *  text, the person leaving); Esc anywhere else on the page stops it too. A new page starts unfollowed. */
function useFollowing(pageId: string, api: DocEditorApi | null): [number | null, (c: number | null) => void] {
  const [following, setFollowing] = useState<number | null>(null);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- dependencies chosen on purpose, as in the Folio source; resets local state when its input changes, as in the Folio source
  useEffect(() => setFollowing(null), [pageId]);
  useEffect(() => {
    if (following === null) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      (api as CollabApi | null)?.follow?.(null);
      setFollowing(null);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [following, api]);
  return [following, setFollowing];
}

/** Others see "<name> is commenting" on the range while this window has an inline comment open (the editor draws it;
 *  posted, cancelled or the page left: it goes). */
function useCommenting(pageId: string, api: DocEditorApi | null) {
  const drafting = !!usePageUi(pageId).draft;
  useEffect(() => {
    const c = api as CollabApi | null;
    if (!drafting || !c?.setCommenting) return;
    c.setCommenting(true);
    return () => c.setCommenting!(false);
  }, [drafting, api]);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
