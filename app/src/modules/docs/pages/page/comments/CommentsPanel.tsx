// The comments rail of a page: a new-thread box for selected text, a page comment box, then open threads on this
// page and in the text, and resolved ones behind a toggle. Follows the editor's active thread both ways.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { formKey } from "../../../../../ui";
import { routeMissing, useDocsEvents, useMe } from "../../../data/hooks";
import { docs } from "../../../data/store";
import { atLeast, type Page } from "../../../data/types";
import type { DocEditorApi, SelectionInfo } from "../../../shell/editorApi";
import { DocsEmpty, DocsProblem, Skeleton } from "../../../shell/ui";
import { Composer, type ComposerDraft } from "./Composer";
import { CommentsCtx, cx, useCommentsCtx, type CommentsCtxValue } from "./ctx";
import { errorWords, groupThreads, postComment, useComments, type Row } from "./model";
import { cancelInlineDraft, pageUi, setPageUi, usePageUi, type InlineDraft } from "./store";
import { Thread } from "./Thread";
import "./comments.css";

export interface CommentsPanelProps {
  page: Page;
  api: DocEditorApi | null;
  selection: SelectionInfo | null;
  activeThread: string | null;
  onActiveThread(id: string | null): void;
  /** Open a page a comment links to (plain links work without it). */
  openPage?(pageId: string): void;
}

const NONE: Row[] = [];

/** Scroll to and focus the thread the editor (or a notification link: a thread or comment id) made active. */
function useFollowActive(pageId: string, active: string | null, items: Row[], showResolved: boolean, refs: Map<string, HTMLElement>, self: { current: string | null }) {
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!active) {
      // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
      done.current = self.current = null;
      return;
    }
    if (self.current === active || done.current === active) return;
    const t = items.find((x) => x.thread_id === active || x.replies?.some((r) => r.id === active));
    if (t?.resolved && !pageUi(pageId).showResolved) {
      setPageUi(pageId, { showResolved: true });
      return;
    }
    const el = refs.get(t?.thread_id ?? active);
    if (!el) return;
    el.scrollIntoView?.({ block: "nearest" });
    el.focus({ preventScroll: true });
    done.current = active;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [pageId, active, items, showResolved, refs, self]);
}

export function CommentsPanel(p: CommentsPanelProps) {
  useDocsEvents();
  const { page, activeThread } = p;
  const q = useComments(page.id);
  const me = useMe().data?.person ?? null;
  const ui = usePageUi(page.id);
  const items = q.data?.items ?? NONE;
  const groups = useMemo(() => groupThreads(items), [items]);
  const canComment = atLeast(page.my_level, "comment");
  const [refs] = useState(() => new Map<string, HTMLElement>());
  const self = useRef<string | null>(null);
  const onActive = useRef(p.onActiveThread);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  onActive.current = p.onActiveThread;
  const activate = useCallback((id: string | null) => {
    self.current = id;
    onActive.current(id);
  }, []);
  const register = useCallback((id: string, el: HTMLElement | null) => void (el ? refs.set(id, el) : refs.delete(id)), [refs]);
  const ctx: CommentsCtxValue = useMemo(
    () => ({ pageId: page.id, me, level: page.my_level, canComment, isAdmin: page.my_level === "admin", activate, register, openPage: p.openPage }),
    [page.id, me, page.my_level, canComment, activate, register, p.openPage],
  );
  useFollowActive(page.id, activeThread, items, ui.showResolved, refs, self);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !activeThread || e.defaultPrevented || (e.target as HTMLElement).closest("textarea, input")) return;
    e.preventDefault();
    activate(null);
  };
  const total = groups.page.length + groups.inline.length;
  // The page is visible, so a 404 on its comments means this server has no comments route yet.
  if (routeMissing(q)) return <p className="dx-rail-empty">Comments aren't available here yet.</p>;
  return (
    <CommentsCtx.Provider value={ctx}>
      <section className="cm-panel" onKeyDown={onKey}>
        <header className="cm-head">
          <h2 className="cm-title">Comments</h2>
          {total > 0 && <span className="cm-count">{total} open</span>}
          <ResolvedToggle pageId={page.id} on={ui.showResolved} n={groups.resolved.length} />
        </header>
        {ui.draft && <DraftThread key={ui.draft.id} draft={ui.draft} activeThread={activeThread} api={p.api} />}
        {canComment ? <PageComposer /> : <ViewOnly pageId={page.id} />}
        <Threads q={q} groups={groups} showResolved={ui.showResolved} active={activeThread} />
      </section>
    </CommentsCtx.Provider>
  );
}

function ResolvedToggle({ pageId, on, n }: { pageId: string; on: boolean; n: number }) {
  if (!n && !on) return null;
  return (
    <button type="button" className="btn ghost cm-toggle" aria-pressed={on} onClick={() => setPageUi(pageId, { showResolved: !on })}>
      {on ? "Hide resolved" : "Resolved"}
      <span className="cm-toggle-n">{n}</span>
    </button>
  );
}

function Threads({ q, groups, showResolved, active }: { q: ReturnType<typeof useComments>; groups: ReturnType<typeof groupThreads>; showResolved: boolean; active: string | null }) {
  const ctx = useCommentsCtx();
  if (!q.data && q.error) return <DocsProblem error={q.error} onRetry={() => void q.refresh()} className="cm-problem" />;
  if (!q.data) return <Skeleton rows={4} className="cm-loading" />;
  const none = !groups.page.length && !groups.inline.length && !(showResolved && groups.resolved.length);
  if (none) {
    const body = ctx.canComment ? "Write one above, or select text in the page to comment on a passage." : "Nobody has commented on this page yet.";
    return <DocsEmpty title={groups.resolved.length ? "No open comments" : "No comments yet"} className="cm-empty">{body}</DocsEmpty>;
  }
  return (
    <>
      <Group title="On this page" threads={groups.page} active={active} />
      <Group title="In the text" threads={groups.inline} active={active} />
      {showResolved && <Group title="Resolved" threads={groups.resolved} active={active} />}
    </>
  );
}

function Group({ title, threads, active }: { title: string; threads: Row[]; active: string | null }) {
  if (!threads.length) return null;
  return (
    <section className="cm-group" aria-label={title}>
      <h3 className="cm-group-title">
        {title}
        <span className="cm-group-n">{threads.length}</span>
      </h3>
      {threads.map((t) => <Thread key={t.thread_id} t={t} active={t.thread_id === active} />)}
    </section>
  );
}

function PageComposer() {
  const ctx = useCommentsCtx();
  const send = (d: ComposerDraft) => postComment(ctx.pageId, { kind: "page", body: d.body, text: d.text }, ctx.me);
  return <Composer draftKey={formKey("docs", "comment", ctx.pageId, "page")} collapsed className="cm-new" label="Comment on this page" placeholder="Comment on this page…" submitLabel="Comment" onSubmit={send} />;
}

/** The new inline thread being written: its quote and a box; it becomes a thread (same id) when sent. */
function DraftThread({ draft, activeThread, api }: { draft: InlineDraft; activeThread: string | null; api: DocEditorApi | null }) {
  const ctx = useCommentsCtx();
  const box = useRef<HTMLDivElement>(null);
  const { activate, pageId } = ctx;
  useEffect(() => {
    box.current?.scrollIntoView?.({ block: "nearest" });
    activate(draft.id);
  }, [draft.id, activate]);
  // The thread shows at once in its place; a refusal brings the box back with what was typed and why.
  const send = (d: ComposerDraft) => {
    setPageUi(pageId, { draft: null });
    return postComment(pageId, { id: draft.id, kind: "inline", body: d.body, text: d.text, anchor: draft.anchor }, ctx.me).catch((e: unknown) => {
      setPageUi(pageId, { draft: { ...draft, text: d.text, mentions: d.mentions, error: errorWords(e) } });
      throw e;
    });
  };
  // Escape or Cancel: back to the text it was about (its selection), not to the page's body.
  const cancel = () => {
    cancelInlineDraft(pageId);
    if (activeThread === draft.id) activate(null);
    api?.focus();
  };
  return (
    <div ref={box} className={cx("cm-thread", "cm-draft", "active")}>
      <p className="cm-quote static">{draft.anchor.quote}</p>
      <Composer
        draftKey={formKey("docs", "comment", pageId, "inline", draft.id)}
        autoFocus
        label="Comment on the selected text"
        placeholder="Add a comment…"
        submitLabel="Comment"
        initialText={draft.text}
        initialMentions={draft.mentions}
        initialError={draft.error}
        onSubmit={send}
        onCancel={cancel}
      />
    </div>
  );
}

function ViewOnly({ pageId }: { pageId: string }) {
  const [asked, setAsked] = useState(false);
  const ask = () => void docs().requestAccess(pageId, { level: "comment" }).then(() => setAsked(true), () => setAsked(true));
  return (
    <div className="cm-viewonly">
      <p>You can view this page. Ask for comment access to join in.</p>
      {asked ? <p className="cm-asked">Asked. The page's owners will get your request.</p> : <button type="button" className="btn" onClick={ask}>Ask for comment access</button>}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
