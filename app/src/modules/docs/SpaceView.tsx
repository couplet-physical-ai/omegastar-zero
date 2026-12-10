import { useEffect, useState } from "react";
import { useRouter } from "../../shell/router";
import { Button, EmptyState, Icon, StatusDot } from "../../ui";
import { docsApi } from "./api";
import { CreatePageDialog } from "./CreatePageDialog";
import { PageTree } from "./PageTree";
import { SpaceAccessDialog } from "./SpaceAccessDialog";
import { TemplatesDialog } from "./TemplatesDialog";
import { useSpaceAccess } from "./useSpaceAccess";
import { ago, errorMessage, LoadingState, TreeToggle } from "./shared";
import { applyPageMoves, type PageMove } from "./tree";
import type { Page, Space } from "./types";

export function SpaceView({ spaceKey }: { spaceKey: string }) {
  const { navigate } = useRouter();
  const [loaded, setLoaded] = useState<{ key: string; space: Space | null; pages: Page[]; error: string } | null>(null);
  const [actionError, setActionError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [panel, setPanel] = useState<"templates" | "access" | null>(null);
  const loading = loaded?.key !== spaceKey;
  const space = loading ? null : loaded.space;
  const pages = loading ? [] : loaded.pages;
  const error = loading ? "" : loaded.error;
  const rights = useSpaceAccess(space);

  useEffect(() => {
    let active = true;
    Promise.all([docsApi.spaces(), docsApi.pages(spaceKey)]).then(([spaces, nextPages]) => {
      const found = spaces.find((item) => item.key === spaceKey);
      if (!found) throw new Error("This space could not be found.");
      if (active) setLoaded({ key: spaceKey, space: found, pages: nextPages, error: "" });
    }).catch((failure: unknown) => {
      if (active) setLoaded({ key: spaceKey, space: null, pages: [], error: errorMessage(failure) });
    });
    return () => { active = false; };
  }, [spaceKey]);

  const move = async (moves: PageMove[]) => {
    if (!moves.length) return;
    const before = pages;
    setActionError("");
    setLoaded((current) => current ? { ...current, pages: applyPageMoves(current.pages, moves) } : current);
    try {
      await Promise.all(moves.map((entry) => docsApi.movePage(entry.id, entry.parent_id, entry.position)));
    } catch (failure) {
      setLoaded((current) => current ? { ...current, pages: before } : current);
      setActionError(errorMessage(failure));
    }
  };

  if (loading) return <div className="docs-module"><LoadingState /></div>;
  if (!space || error) return <div className="docs-module"><EmptyState title="Space unavailable" body={error || "This space does not exist or you do not have access to it."} action={<Button onClick={() => navigate("/docs")}>Back to Docs</Button>} /></div>;
  const roots = pages.filter((page) => page.parent_id === null).toSorted((a, b) => a.position - b.position);

  return (
    <div className="docs-module docs-space-view">
      <aside className={`docs-space-sidebar${treeOpen ? " is-tree-open" : ""}`}>
        <div className="docs-sidebar__top"><button type="button" onClick={() => navigate("/docs")}><Icon name="chevronLeft" size={12} />All spaces</button><span className="docs-sidebar__space">{space.name}</span><TreeToggle open={treeOpen} onToggle={setTreeOpen} /></div>
        <div className="docs-sidebar__section"><div className="docs-sidebar__heading"><span>Pages</span>{rights.canWrite ? <Button size="sm" variant="ghost" className="ui-btn--icon" icon="plus" aria-label="Create page" title="Create page" onClick={() => setCreateOpen(true)} /> : null}</div>
          <PageTree pages={pages} onOpen={(page) => navigate(`/docs/pages/${encodeURIComponent(page.id)}`)} onMove={rights.canWrite ? (moves) => void move(moves) : undefined} />
        </div>
        <div className="docs-sidebar__bottom"><Button size="sm" variant="ghost" icon="trash" onClick={() => navigate("/docs/trash")}>Trash</Button></div>
      </aside>
      <main className="docs-space-main">
        <div className="docs-breadcrumb"><button type="button" onClick={() => navigate("/docs")}>Docs</button><span>/</span><span>{space.name}</span></div>
        <header className="docs-space-main__header"><div><h1>{space.name}</h1><p>{space.description || "A shared place for pages and notes."}</p>{rights.canWrite ? null : <p className="docs-space-main__note"><StatusDot tone="neutral" label="Read only" /> You can read and comment here.</p>}</div>
          <div className="docs-space-main__actions">
            <Button onClick={() => setPanel("templates")}>Templates</Button>
            {rights.canManage ? <Button onClick={() => setPanel("access")}>Access</Button> : null}
            {rights.canWrite ? <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>New page</Button> : null}
          </div></header>
        {actionError && <p className="docs-message docs-message--error" role="alert">{actionError}</p>}
        <section className="docs-section docs-space-pages">
          <div className="docs-section__heading"><div><h2>Pages</h2><p>{pages.length} {pages.length === 1 ? "page" : "pages"}</p></div></div>
          {roots.length ? <div className="docs-page-list">{roots.map((page) => <button className="docs-page-row" type="button" key={page.id} onClick={() => navigate(`/docs/pages/${encodeURIComponent(page.id)}`)}>
            <span className="docs-page-row__glyph" aria-hidden="true"><Icon name="doc" size={14} /></span><span className="docs-page-row__main"><strong>{page.title || "Untitled page"}</strong><small>{page.plain_text.slice(0, 110) || "No preview yet"}</small></span><span className="docs-page-row__meta">{ago(page.updated_at)}</span>
          </button>)}</div> : <EmptyState title="No pages yet" body="Create the first page in this space, or start from a template." action={rights.canWrite ? <Button variant="primary" onClick={() => setCreateOpen(true)}>Create a page</Button> : null} />}
        </section>
        {panel === "templates" ? <TemplatesDialog space={space} canEdit={rights.canWrite} onClose={() => setPanel(null)} /> : null}
        {panel === "access" ? <SpaceAccessDialog space={space} onClose={() => setPanel(null)} onSaved={(access) => { rights.setAccess(access); setPanel(null); }} /> : null}
        <CreatePageDialog open={createOpen} spaceKey={space.key} onClose={() => setCreateOpen(false)} onCreated={(page) => { setCreateOpen(false); navigate(`/docs/pages/${encodeURIComponent(page.id)}`); }} />
      </main>
    </div>
  );
}
