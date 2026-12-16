import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../api/client";
import { useRouter } from "../../shell/router";
import { Button, Dialog, Icon, MentionInput, MentionText, Menu, type MenuEntry, StatusDot } from "../../ui";
import { docsApi } from "./api";
import { contentText } from "./content";
import { CreatePageDialog } from "./CreatePageDialog";
import { PageTree } from "./PageTree";
import { SaveTemplateDialog } from "./TemplatesDialog";
import { useSpaceAccess } from "./useSpaceAccess";
import { Author, errorMessage, formatDate, LoadingState, TreeToggle } from "./shared";
import { saveTransition, type SaveEvent, type SaveMachine } from "./saveMachine";
import { applyPageMoves, type PageMove } from "./tree";
import type { Comment, Page, PageDraft, PageView, PersonRef, Space } from "./types";

const RichEditor = lazy(async () => ({ default: (await import("./RichEditor")).RichEditor }));

export function PageScreen({ pageId }: { pageId: string }) {
  const { navigate } = useRouter();
  const [page, setPage] = useState<Page | null>(null);
  const [lastEditor, setLastEditor] = useState<PersonRef | null>(null);
  const pageRef = useRef<Page | null>(null);
  const [space, setSpace] = useState<Space | null>(null);
  const [pages, setPages] = useState<Page[]>([]);
  const [draft, setDraft] = useState<PageDraft>({ title: "", content: { type: "doc", content: [{ type: "paragraph" }] } });
  const draftRef = useRef(draft);
  const editCounter = useRef(0);
  const [machine, setMachine] = useState<SaveMachine>({ phase: "clean", version: 0 });
  const machineRef = useRef(machine);
  const [loadedFor, setLoadedFor] = useState("");
  const loading = loadedFor !== pageId;
  const [loadError, setLoadError] = useState("");
  const [treeOpen, setTreeOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [saveError, setSaveError] = useState("");
  const [editing, setEditing] = useState(false);
  const [favorite, setFavorite] = useState(false);
  const [comments, setComments] = useState<Comment[]>([]);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentText, setCommentText] = useState("");
  const [commentsError, setCommentsError] = useState("");
  const [trashOpen, setTrashOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [conflictPage, setConflictPage] = useState<Page | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const saving = useRef(false);
  const rights = useSpaceAccess(space);

  const dispatch = useCallback((event: SaveEvent) => {
    setMachine((current) => {
      const next = saveTransition(current, event);
      machineRef.current = next;
      return next;
    });
  }, []);

  useEffect(() => {
    let active = true;
    Promise.all([docsApi.page(pageId), docsApi.spaces()]).then(async ([pageView, spaces]): Promise<[PageView, Space, Page[]]> => {
      const found = spaces.find((item) => item.id === pageView.page.space_id);
      if (!found) throw new Error("The page's space could not be found.");
      const tree = await docsApi.pages(found.key).catch(() => []);
      return [pageView, found, tree];
    }).then(async ([pageView, found, tree]) => {
      if (!active) return;
      const current = pageView.page;
      const nextDraft = { title: current.title, content: current.content };
      pageRef.current = current;
      draftRef.current = nextDraft;
      setPage(current);
      setLastEditor(pageView.last_editor ?? null);
      setSpace(found);
      setPages(tree);
      setDraft(nextDraft);
      setMachine({ phase: "clean", version: current.version });
      machineRef.current = { phase: "clean", version: current.version };
      const [nextComments, favoritePages] = await Promise.all([docsApi.comments(pageId).catch(() => []), docsApi.favorites().catch(() => [])]);
      if (active) {
        setComments(nextComments);
        setFavorite(favoritePages.some((item) => item.id === pageId));
        setLoadError("");
        setLoadedFor(pageId);
      }
    }).catch((failure: unknown) => {
      if (active) { setLoadError(errorMessage(failure)); setLoadedFor(pageId); }
    });
    return () => { active = false; };
  }, [pageId]);

  const save = useCallback(async (scheduledDraft?: PageDraft) => {
    const currentPage = pageRef.current;
    const state = machineRef.current;
    if (!currentPage || state.phase !== "dirty" || saving.current) return;
    saving.current = true;
    const draftAtStart = scheduledDraft ?? draftRef.current;
    const editsAtStart = editCounter.current;
    setSaveError("");
    dispatch({ type: "start" });
    try {
      const saved = await docsApi.updatePage(pageId, draftAtStart, { ...currentPage, version: state.version });
      pageRef.current = saved;
      setPage(saved);
      dispatch({ type: "success", version: saved.version, hasNewerDraft: editCounter.current !== editsAtStart });
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        try {
          const latest = (await docsApi.page(pageId)).page;
          setConflictPage(latest);
          dispatch({ type: "conflict", latestVersion: latest.version });
        } catch (reloadFailure) {
          setSaveError(errorMessage(reloadFailure));
          dispatch({ type: "failure" });
        }
      } else {
        setSaveError(errorMessage(failure));
        dispatch({ type: "failure" });
      }
    } finally {
      saving.current = false;
    }
  }, [dispatch, pageId]);

  useEffect(() => {
    if (machine.phase !== "dirty") return;
    const timer = window.setTimeout(() => { void save(draft); }, 700);
    return () => window.clearTimeout(timer);
  }, [machine.phase, draft, save]);

  const updateDraft = (next: PageDraft) => {
    draftRef.current = next;
    editCounter.current += 1;
    setDraft(next);
    dispatch({ type: "edit" });
  };

  const toggleFavorite = async () => {
    const next = !favorite;
    setFavorite(next);
    try { await docsApi.favorite(pageId, next); }
    catch (failure) { setFavorite(!next); setLoadError(errorMessage(failure)); }
  };

  const moveTreePages = async (moves: PageMove[]) => {
    if (!moves.length) return;
    const previous = pages;
    setPages(applyPageMoves(pages, moves));
    try { await Promise.all(moves.map((move) => docsApi.movePage(move.id, move.parent_id, move.position))); }
    catch (failure) { setPages(previous); setLoadError(errorMessage(failure)); }
  };

  const createComment = async (event: FormEvent) => {
    event.preventDefault();
    if (!commentText.trim()) return;
    setCommentsError("");
    try {
      const comment = await docsApi.createComment(pageId, commentText.trim());
      setComments((all) => [...all, comment]);
      setCommentText("");
    } catch (failure) { setCommentsError(errorMessage(failure)); }
  };

  const resolveComment = async (comment: Comment) => {
    setCommentsError("");
    try {
      await docsApi.resolveComment(pageId, comment.id, !comment.resolved);
      setComments((all) => all.map((item) => item.id === comment.id ? { ...item, resolved: !item.resolved } : item));
    } catch (failure) { setCommentsError(errorMessage(failure)); }
  };

  const deletePage = async () => {
    setBusy(true);
    try {
      await docsApi.trashPage(pageId);
      setTrashOpen(false);
      navigate(space ? `/docs/spaces/${encodeURIComponent(space.key)}` : "/docs");
    } catch (failure) { setLoadError(errorMessage(failure)); }
    finally { setBusy(false); }
  };

  const useRemote = () => {
    if (!conflictPage) return;
    pageRef.current = conflictPage;
    setPage(conflictPage);
    const nextDraft = { title: conflictPage.title, content: conflictPage.content };
    draftRef.current = nextDraft;
    editCounter.current += 1;
    setDraft(nextDraft);
    dispatch({ type: "use-latest" });
    setConflictPage(null);
    setResetKey((value) => value + 1);
  };

  const keepMine = () => {
    if (!conflictPage) return;
    pageRef.current = conflictPage;
    setPage(conflictPage);
    dispatch({ type: "keep-mine" });
    setConflictPage(null);
  };

  const upload = (file: File) => docsApi.upload(pageId, file);

  const exportMarkdown = async () => {
    const currentPage = pageRef.current;
    if (!currentPage) return;
    setExporting(true);
    try {
      const result = await docsApi.markdown(pageId);
      const blob = new Blob([result.markdown ?? ""], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${currentPage.title.trim().replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || "page"}.md`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (failure) { setLoadError(errorMessage(failure)); }
    finally { setExporting(false); }
  };

  if (loading) return <div className="docs-module"><LoadingState label="Opening page" /></div>;
  if (!page || !space) return <div className="docs-module"><div className="docs-message docs-message--error" role="alert">{loadError || "This page could not be found."}<Button onClick={() => navigate("/docs")}>Back to Docs</Button></div></div>;

  const saveStatus = machine.phase === "saving" ? "Saving" : machine.phase === "dirty" ? "Unsaved changes" : machine.phase === "error" ? "Save failed" : machine.phase === "saved" ? "All changes saved" : "Up to date";
  const statusTone = machine.phase === "error" || machine.phase === "conflict" ? "warn" : machine.phase === "saved" ? "ok" : "neutral";

  return (
    <div className={`docs-module docs-page-view${commentsOpen ? " has-comments" : ""}`}>
      <aside className={`docs-space-sidebar${treeOpen ? " is-tree-open" : ""}`}>
        <div className="docs-sidebar__top"><button type="button" onClick={() => navigate("/docs")}><Icon name="chevronLeft" size={12} />All spaces</button><button className="docs-sidebar__space" type="button" onClick={() => navigate(`/docs/spaces/${encodeURIComponent(space.key)}`)}>{space.name}</button><TreeToggle open={treeOpen} onToggle={setTreeOpen} /></div>
        <div className="docs-sidebar__section"><div className="docs-sidebar__heading"><span>Pages</span>{rights.canWrite ? <Button size="sm" variant="ghost" className="ui-btn--icon" icon="plus" aria-label="Create page" title="Create page" onClick={() => setCreateOpen(true)} /> : null}</div>
          <PageTree pages={pages} selectedId={page.id} onOpen={(item) => navigate(`/docs/pages/${encodeURIComponent(item.id)}`)} onMove={rights.canWrite ? (moves) => void moveTreePages(moves) : undefined} />
        </div>
        <div className="docs-sidebar__bottom"><Button size="sm" variant="ghost" icon="trash" onClick={() => navigate("/docs/trash")}>Trash</Button></div>
      </aside>
      <main className="docs-page-main">
        <div className="docs-breadcrumb"><button type="button" onClick={() => navigate("/docs")}>Docs</button><span>/</span><button type="button" onClick={() => navigate(`/docs/spaces/${encodeURIComponent(space.key)}`)}>{space.name}</button><span>/</span><span>{page.title}</span></div>
        <header className="docs-page-toolbar">
          <StatusDot tone={statusTone} label={saveStatus} />
          <div className="docs-page-toolbar__actions">
            <Button size="sm" variant="ghost" icon="star" className="docs-favorite" aria-pressed={favorite} onClick={() => void toggleFavorite()}>{favorite ? "Favorited" : "Favorite"}</Button>
            <Button size="sm" onClick={() => setCommentsOpen((open) => !open)} aria-expanded={commentsOpen}>Comments{comments.length ? ` · ${comments.length}` : ""}</Button>
            <Menu
              items={([
                { label: exporting ? "Exporting Markdown…" : "Export as Markdown", icon: "download" as const, onSelect: () => void exportMarkdown() },
                { label: "History", icon: "clock" as const, onSelect: () => navigate(`/docs/pages/${encodeURIComponent(page.id)}/history`) },
                ...(rights.canWrite
                  ? [
                      { label: "Save as template", icon: "copy" as const, onSelect: () => setTemplateOpen(true) },
                      { kind: "separator" as const },
                      { label: "Move to trash", icon: "trash" as const, danger: true, onSelect: () => setTrashOpen(true) },
                    ]
                  : []),
              ] satisfies MenuEntry[])}
              renderTrigger={(props) => <Button size="sm" aria-label="More page actions" {...props}>More</Button>}
            />
            {rights.canWrite ? (
              <Button variant="primary" size="sm" onClick={() => setEditing((value) => !value)}>{editing ? "Done editing" : "Edit"}</Button>
            ) : <StatusDot tone="neutral" label="Read only" />}
          </div>
        </header>
        {loadError && <p className="docs-message docs-message--error" role="alert">{loadError}</p>}
        {notice && <p className="docs-message" role="status">{notice}</p>}
        {templateOpen && <SaveTemplateDialog space={space} pageId={page.id} pageTitle={page.title} onClose={() => setTemplateOpen(false)} onSaved={(template) => { setTemplateOpen(false); setNotice(`Saved “${template.title}” as a template of ${space.name}.`); }} />}
        {saveError && <div className="docs-message docs-message--error" role="alert">{saveError}<Button size="sm" onClick={() => { setSaveError(""); dispatch({ type: "retry" }); }}>Retry save</Button></div>}
        <article className="docs-page-content">
          {editing ? <input className="docs-page-title-input" aria-label="Page title" value={draft.title} onChange={(event) => updateDraft({ ...draft, title: event.target.value })} /> : <h1>{page.title || "Untitled page"}</h1>}
          {!editing && <p className="docs-page-updated">Updated {formatDate(page.updated_at)}{lastEditor && page.updated_by === lastEditor.id && <> by <Author person={lastEditor} /></>}</p>}
          <Suspense fallback={<div className="docs-editor__loading" role="status">Opening editor…</div>}>
            <RichEditor key={resetKey} content={draft.content} editable={editing && machine.phase !== "conflict"} onChange={(content) => updateDraft({ ...draftRef.current, content })} onUpload={upload} onOpen={navigate} />
          </Suspense>
        </article>
        <CreatePageDialog open={createOpen} spaceKey={space.key} onClose={() => setCreateOpen(false)} onCreated={(created) => { setCreateOpen(false); navigate(`/docs/pages/${encodeURIComponent(created.id)}`); }} />
      </main>
      {commentsOpen && <aside className="docs-comments" aria-label="Page comments">
        <div className="docs-comments__header"><div><h2>Comments</h2><p>{comments.length} on this page</p></div><Button size="sm" aria-label="Close comments" onClick={() => setCommentsOpen(false)}>×</Button></div>
        {commentsError && <p className="docs-message docs-message--error" role="alert">{commentsError}</p>}
        <div className="docs-comments__list">{comments.length ? comments.map((comment) => <article className={`docs-comment${comment.resolved ? " is-resolved" : ""}`} key={comment.id}>
          <div className="docs-comment__meta"><Author person={comment.author} /><time>{formatDate(comment.created_at)}</time></div><p><MentionText text={comment.body} onOpen={navigate} /></p><Button size="sm" onClick={() => void resolveComment(comment)}>{comment.resolved ? "Reopen" : "Resolve"}</Button>
        </article>) : <p className="docs-muted">No comments yet.</p>}</div>
        <form className="docs-comments__form" onSubmit={(event) => void createComment(event)}><MentionInput value={commentText} rows={3} aria-label="Add a comment" placeholder="Add a comment. Type @ to mention someone" onChange={setCommentText} /><Button type="submit" variant="primary" disabled={!commentText.trim()}>Comment</Button></form>
      </aside>}
      <Dialog open={trashOpen} onClose={() => setTrashOpen(false)} title="Move page to trash?" footer={<><Button onClick={() => setTrashOpen(false)}>Cancel</Button><Button variant="danger" busy={busy} onClick={() => void deletePage()}>Move to trash</Button></>}>
        <p>“{page.title}” will be moved to Trash. You can restore it later.</p>
      </Dialog>
      <Dialog open={machine.phase === "conflict" && conflictPage !== null} onClose={() => undefined} title="This page changed elsewhere">
        <p>Your edits are based on version {machine.version}. The latest version is {conflictPage?.version}. Choose which content to keep.</p>
        {conflictPage && <div className="docs-conflict-preview"><section><h3>Your draft</h3><strong>{draft.title}</strong><p>{contentText(draft.content).slice(0, 450)}</p></section><section><h3>Latest saved page</h3><strong>{conflictPage.title}</strong><p>{contentText(conflictPage.content).slice(0, 450)}</p></section></div>}
        <div className="docs-conflict-actions"><Button onClick={useRemote}>Use latest version</Button><Button variant="primary" onClick={keepMine}>Overwrite with my edits</Button></div>
      </Dialog>
    </div>
  );
}
