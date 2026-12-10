import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "../../shell/router";
import { Button, EmptyState, Icon, SearchField } from "../../ui";
import { docsApi, spacePageUrl } from "./api";
import { CreateSpaceDialog } from "./CreateSpaceDialog";
import { ago, errorMessage, LoadingState } from "./shared";
import type { RecentPage, Space } from "./types";

export function Home() {
  const { navigate } = useRouter();
  const [loaded, setLoaded] = useState<{ round: number; spaces: Space[]; recent: RecentPage[]; favorites: RecentPage[]; error: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [round, setRound] = useState(0);
  const loading = loaded?.round !== round;
  const spaces = loading ? [] : loaded.spaces;
  const recent = loading ? [] : loaded.recent;
  const favorites = loading ? [] : loaded.favorites;
  const error = loading ? "" : loaded.error;

  useEffect(() => {
    let active = true;
    Promise.all([docsApi.spaces(), docsApi.recent().catch(() => []), docsApi.favorites().catch(() => [])]).then(([nextSpaces, nextRecent, nextFavorites]) => {
      if (active) setLoaded({ round, spaces: nextSpaces, recent: nextRecent, favorites: nextFavorites, error: "" });
    }).catch((failure: unknown) => {
      if (active) setLoaded({ round, spaces: [], recent: [], favorites: [], error: errorMessage(failure) });
    });
    return () => { active = false; };
  }, [round]);

  const runSearch = (event: FormEvent) => {
    event.preventDefault();
    const query = search.trim();
    if (query) navigate(`/docs/search/${encodeURIComponent(query)}`);
  };

  const openSpace = (space: Space) => navigate(`/docs/spaces/${encodeURIComponent(space.key)}`);
  const openRecent = (page: RecentPage) => navigate(spacePageUrl(page.id));

  if (loading) return <div className="docs-module"><LoadingState /></div>;
  return (
    <div className="docs-module docs-home">
      <header className="docs-home__hero">
        <div>
          <h1>Docs</h1>
          <p>Write, organize, and find the information your team uses every day.</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>New space</Button>
      </header>
      <form className="docs-home__search" onSubmit={runSearch}>
        <SearchField value={search} onChange={setSearch} placeholder="Search pages and spaces" aria-label="Search documents" />
        <Button type="submit">Search</Button>
      </form>
      {error && <div className="docs-message docs-message--error" role="alert">{error}<Button size="sm" onClick={() => setRound((n) => n + 1)}>Retry</Button></div>}
      {spaces.length === 0 && !error ? (
        <section className="docs-home__empty">
          <EmptyState title="Start with a space" body="Create a space for a project, a team, or a topic. Your pages and notes will live inside it." action={<Button variant="primary" onClick={() => setCreateOpen(true)}>Create your first space</Button>} />
        </section>
      ) : (
        <>
          <section className="docs-section">
            <div className="docs-section__heading"><div><h2>Spaces</h2><p>Places for pages and shared notes</p></div><Button size="sm" variant="ghost" icon="plus" onClick={() => setCreateOpen(true)}>Create space</Button></div>
            <div className="docs-space-grid">
              {spaces.map((space) => <button className="docs-space-card" key={space.id} type="button" onClick={() => openSpace(space)}>
                <span className="docs-space-card__icon" aria-hidden="true">{space.icon || <Icon name="doc" size={15} />}</span>
                <span className="docs-space-card__body"><strong>{space.name}</strong><small>{space.description || `${space.key} · ${space.visibility}`}</small></span>
                <span className="docs-space-card__arrow" aria-hidden="true"><Icon name="arrowRight" size={14} /></span>
              </button>)}
            </div>
          </section>
          <div className="docs-home__columns">
            <section className="docs-section">
              <div className="docs-section__heading"><div><h2>Recently viewed</h2><p>Pick up where you left off</p></div></div>
              {recent.length ? <div className="docs-page-list">{recent.slice(0, 6).map((page) => <button key={page.id} type="button" className="docs-page-row" onClick={() => openRecent(page)}>
                <span className="docs-page-row__glyph" aria-hidden="true"><Icon name="doc" size={14} /></span><span className="docs-page-row__main"><strong>{page.title || "Untitled page"}</strong><small>{page.space_key}</small></span><span className="docs-page-row__meta">{ago(page.viewed_at)}</span>
              </button>)}</div> : <p className="docs-muted">Pages you open will show up here.</p>}
            </section>
            <section className="docs-section">
              <div className="docs-section__heading"><div><h2>Favorites</h2><p>Pages you saved</p></div></div>
              {favorites.length ? <div className="docs-page-list">{favorites.slice(0, 6).map((page) => <button key={page.id} type="button" className="docs-page-row" onClick={() => openRecent(page)}>
                <span className="docs-page-row__glyph docs-page-row__star" aria-hidden="true"><Icon name="star" size={14} /></span><span className="docs-page-row__main"><strong>{page.title || "Untitled page"}</strong><small>{page.space_key}</small></span><span className="docs-page-row__meta">Open</span>
              </button>)}</div> : <p className="docs-muted">Favorite pages to keep them close.</p>}
            </section>
          </div>
        </>
      )}
      <CreateSpaceDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={(space) => { setCreateOpen(false); openSpace(space); }} />
    </div>
  );
}
