import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "../../shell/router";
import { Button, EmptyState, SearchField } from "../../ui";
import { docsApi, spacePageUrl } from "./api";
import { highlightParts } from "./searchHighlight";
import { errorMessage, LoadingState } from "./shared";
import type { SearchHit } from "./types";

export function Search({ initialQuery }: { initialQuery: string }) {
  const { navigate } = useRouter();
  const [query, setQuery] = useState(initialQuery);
  const [round, setRound] = useState(0);
  const [result, setResult] = useState<{ query: string; round: number; hits: SearchHit[]; next: string | null; error: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loading = Boolean(initialQuery.trim()) && (result?.query !== initialQuery || result.round !== round);
  const hits = result?.query === initialQuery && result.round === round ? result.hits : [];
  const error = result?.query === initialQuery && result.round === round ? result.error : "";
  const next = result?.query === initialQuery && result.round === round ? result.next : null;

  useEffect(() => {
    if (!initialQuery.trim()) return;
    let active = true;
    docsApi.search(initialQuery).then((page) => { if (active) setResult({ query: initialQuery, round, hits: page.items, next: page.next_cursor, error: "" }); }).catch((failure: unknown) => { if (active) setResult({ query: initialQuery, round, hits: [], next: null, error: errorMessage(failure) }); });
    return () => { active = false; };
  }, [initialQuery, round]);

  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await docsApi.search(initialQuery, next);
      setResult((current) => current && current.query === initialQuery ? { ...current, hits: [...current.hits, ...page.items], next: page.next_cursor } : current);
    } catch (failure) {
      setResult((current) => current ? { ...current, error: errorMessage(failure) } : current);
    } finally { setLoadingMore(false); }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = query.trim();
    navigate(value ? `/docs/search/${encodeURIComponent(value)}` : "/docs/search");
  };

  return (
    <div className="docs-module docs-search-page">
      <div className="docs-breadcrumb"><button type="button" onClick={() => navigate("/docs")}>Docs</button><span>/</span><span>Search</span></div>
      <header className="docs-page-header"><div><div className="docs-eyebrow">SEARCH</div><h1>Find a page</h1><p>Search titles and page content.</p></div></header>
      <form className="docs-search-page__form" onSubmit={submit}><SearchField value={query} onChange={setQuery} placeholder="Search pages" aria-label="Search pages" autoFocus /><Button type="submit" variant="primary">Search</Button></form>
      {loading ? <LoadingState label="Searching" /> : error ? <div className="docs-message docs-message--error" role="alert">{error}<Button size="sm" onClick={() => setRound((value) => value + 1)}>Retry</Button></div> : !initialQuery ? <EmptyState title="Search your docs" body="Enter a word or phrase to find pages across your spaces." /> : hits.length ? (
        <div className="docs-search-results" aria-label={`${hits.length} search results`}>
          <p className="docs-muted">{hits.length}{next ? "+" : ""} {hits.length === 1 && !next ? "result" : "results"} for <strong>{initialQuery}</strong></p>
          {hits.map((hit) => <button className="docs-search-result" key={hit.id} type="button" onClick={() => navigate(spacePageUrl(hit.id))}>
            <span className="docs-search-result__top"><strong>{hit.title || "Untitled page"}</strong><span>{hit.space_key}</span></span>
            <span className="docs-search-result__excerpt">{highlightParts(hit.excerpt, initialQuery).map((part, index) => part.match ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>)}</span>
          </button>)}
          {next && <Button busy={loadingMore} onClick={() => void loadMore()}>More results</Button>}
        </div>
      ) : <EmptyState title="No matching pages" body="Try a different word or phrase." />}
    </div>
  );
}
