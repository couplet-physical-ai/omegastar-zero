// docs.search (params q, ds, label, author, after, in): every page you can read. The field searches as you pause
// (Enter at once), filters live in the tab, ↓ walks into the results, Load more pages on. No words: your last searches.

import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { History, Search } from "lucide-react";
import type { PageProps } from "../../host/omega";
import { paths } from "../../data/client";
import { useDocsQuery } from "../../data/hooks";
import { docs } from "../../data/store";
import type { SearchHit, SearchQuery, SearchResults } from "../../data/types";
import { docsRef } from "../../shell/nav";
import { useDocsView } from "../../shell/view";
import { Ago, DocsEmpty, DocsProblem, PageGlyph, personLabel, Restricted, Skeleton } from "../../shell/ui";
import { DocsLink, spaceNameOf, useSpaceIndex } from "../home/kit";
import { Filters } from "./Filters";
import { forgetSearches, hasFilters, readParams, recentSearches, rememberSearch, runs, toQuery, type SearchParams } from "./searchModel";

type Open = PageProps["open"];

const DEBOUNCE = 200;

export default function DocsSearchPage(props: PageProps) {
  const { setParams, open } = props;
  const p = readParams(props.tab.page.params);
  const spaces = useSpaceIndex();
  useDocsView(props, { title: p.q ? `Search: ${p.q}` : "Search docs", trail: [{ label: "Search" }], space: p.ds || null });
  const set = useCallback((patch: Partial<Record<keyof SearchParams, string>>) => setParams(patch as Record<string, string>), [setParams]);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // oxlint-disable-next-line react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
  const query = useMemo(() => toQuery(p), [p.q, p.ds, p.label, p.author, p.after, p.in]); // eslint-disable-line react-hooks/exhaustive-deps
  const toResults = () => list.current?.querySelector<HTMLElement>("a")?.focus();
  return (
    <div className="page dx-view dv-view">
      <div className="dv-wrap narrow">
        <h1 className="sr-only">Search docs</h1>
        <QueryField q={p.q} set={set} field={field} onDown={toResults} />
        <Filters p={p} set={set} spaces={spaces.list} query={query} />
        {query ? (
          <Results query={query} p={p} set={set} open={open} list={list} field={field} byKey={spaces.byKey} />
        ) : (
          <NoWords onPick={(q) => (rememberSearch(q), set({ q }))} />
        )}
      </div>
    </div>
  );
}

/** The words: applied after a 200 ms pause, at once on Enter (which also remembers them). */
function QueryField({ q, set, field, onDown }: { q: string; set(p: { q: string }): void; field: RefObject<HTMLInputElement | null>; onDown(): void }) {
  const [text, setText] = useState(q);
  const typing = useRef(false);
  // A new q from outside (a recent search, Back) replaces what's in the field.
  useEffect(() => {
    if (!typing.current) setText(q);
  }, [q]);
  useEffect(() => {
    if (!typing.current) return;
    const t = setTimeout(() => {
      typing.current = false;
      if (text.trim() !== q) set({ q: text.trim() });
    }, DEBOUNCE);
    return () => clearTimeout(t);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      typing.current = false;
      set({ q: text.trim() });
      rememberSearch(text);
    } else if (e.key === "ArrowDown") onDown();
    else return;
    e.preventDefault();
  };
  return (
    <form className="dv-q" role="search" onSubmit={(e) => e.preventDefault()}>
      <Search size={17} aria-hidden />
      <input
        ref={field}
        className="field"
        type="search"
        aria-label="Search docs"
        placeholder="Search docs"
        autoFocus
        spellCheck={false}
        value={text}
        onChange={(e) => ((typing.current = true), setText(e.target.value))}
        onKeyDown={key}
      />
    </form>
  );
}

// ---------- results ----------

interface More {
  key: string;
  items: SearchHit[];
  cursor: string | null;
  loading: boolean;
  failed?: boolean;
}

/** The first page cached by query (instant when you come back); later pages appended until the query changes. */
function useResults(query: SearchQuery) {
  const key = paths.search(query);
  const first = useDocsQuery<SearchResults>(key, undefined, { maxAgeMs: 60_000 });
  const [more, setMore] = useState<More | null>(null);
  const extra = more?.key === key ? more : null;
  const items = useMemo(() => [...(first.data?.items ?? []), ...(extra?.items ?? [])], [first.data, extra?.items]);
  const cursor = extra ? extra.cursor : (first.data?.next_cursor ?? null);
  const loadMore = async () => {
    if (!cursor || extra?.loading) return;
    setMore({ key, items: extra?.items ?? [], cursor, loading: true });
    try {
      const r = await docs().search({ ...query, cursor });
      setMore({ key, items: [...(extra?.items ?? []), ...r.items], cursor: r.next_cursor, loading: false });
    } catch {
      setMore({ key, items: extra?.items ?? [], cursor, loading: false, failed: true });
    }
  };
  return { first, items, cursor, loadMore, loadingMore: !!extra?.loading, failedMore: !!extra?.failed, partial: !!first.data?.partial };
}

function Results({ query, p, set, open, list, field, byKey }: {
  query: SearchQuery; p: SearchParams; set(patch: Partial<Record<keyof SearchParams, string>>): void; open: Open;
  list: RefObject<HTMLUListElement | null>; field: RefObject<HTMLInputElement | null>; byKey: Parameters<typeof spaceNameOf>[1];
}) {
  const r = useResults(query);
  const remember = useCallback(() => void rememberSearch(query.q), [query.q]);
  const walk = (e: KeyboardEvent<HTMLUListElement>) => {
    const links = [...(list.current?.querySelectorAll<HTMLElement>("a.dv-hit") ?? [])];
    const i = links.indexOf(document.activeElement as HTMLElement);
    if (i < 0 || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    if (e.key === "ArrowUp" && i === 0) field.current?.focus();
    else links[Math.max(0, Math.min(links.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };
  if (!r.items.length && r.first.loading) return <Skeleton rows={6} />;
  if (!r.items.length && r.first.error) return <DocsProblem error={r.first.error} what="Search" missing="Search isn't available here yet" onRetry={() => void r.first.refresh()} />;
  if (!r.items.length) return <NoResults p={p} set={set} />;
  return (
    <>
      <ul className="dv-results" ref={list} aria-label={`Results for ${query.q}`} onKeyDown={walk}>
        {r.items.map((h) => <Hit key={h.page.id} hit={h} open={open} space={spaceNameOf(h.page, byKey)} onOpen={remember} />)}
      </ul>
      {r.cursor && (
        <button type="button" className="btn dv-more" disabled={r.loadingMore} aria-busy={r.loadingMore || undefined} onClick={() => (remember(), void r.loadMore())}>
          {r.loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
      {r.failedMore && <p className="dv-note" role="alert">Couldn't load more. Try again.</p>}
      {r.partial && !r.cursor && <p className="dv-note">{PARTIAL}</p>}
    </>
  );
}

/** More pages matched than one search ranks (API.md §12 `partial`): what's shown is the best of them. */
export const PARTIAL = "Showing the best matches. Add words, or filter by space or label, to find the rest.";

function Marked({ text, ranges }: { text: string; ranges: readonly (readonly [number, number])[] }) {
  const parts = useMemo(() => runs(text, ranges), [text, ranges]);
  return <>{parts.map((r, i) => (r.hit ? <mark key={i} className="dv-mark">{r.text}</mark> : r.text))}</>;
}

const Hit = memo(function Hit({ hit, open, space, onOpen }: { hit: SearchHit; open: Open; space: string; onOpen(): void }) {
  const pg = hit.page;
  const who = pg.updated_by ? personLabel(pg.updated_by) : (pg.updated_by_agent?.name ?? null);
  return (
    <li>
      <DocsLink to={docsRef.page(pg.space_key, pg.id)} open={open} onOpen={onOpen} className="dv-hit">
        <span className="dv-hit-title">
          <PageGlyph icon={pg.icon} size={15} />
          <span>{pg.title ? <Marked text={pg.title} ranges={hit.title_highlights} /> : "Untitled"}</span>
          {pg.restricted && <Restricted size={11} />}
        </span>
        <span className="dv-hit-meta">
          <span>{space}</span>
          <span>
            Updated <Ago ts={pg.edited_at} />
            {who && <> by {who}</>}
          </span>
        </span>
        {hit.snippet?.text && (
          <span className="dv-hit-snippet">
            <Marked text={hit.snippet.text} ranges={hit.snippet.highlights} />
          </span>
        )}
      </DocsLink>
    </li>
  );
});

function NoResults({ p, set }: { p: SearchParams; set(patch: Partial<Record<keyof SearchParams, string>>): void }) {
  const action = p.ds ? (
    <button type="button" className="btn" onClick={() => set({ ds: "" })}>Search all spaces</button>
  ) : hasFilters(p) ? (
    <button type="button" className="btn" onClick={() => set({ label: "", author: "", by: "", after: "", in: "" })}>Clear filters</button>
  ) : undefined;
  return (
    <DocsEmpty title={`No pages match “${p.q.trim()}”`} action={action}>
      {p.ds ? "Only this space was searched." : "Check the spelling, or try fewer or different words."}
    </DocsEmpty>
  );
}

// ---------- no words yet ----------

function NoWords({ onPick }: { onPick(q: string): void }) {
  const [recent, setRecent] = useState(recentSearches);
  return (
    <div>
      {recent.length > 0 && (
        <section className="dv-sec" aria-label="Recent searches">
          <div className="dv-sec-head">
            <h2 className="dv-h2">Recent searches</h2>
            <div className="dv-sec-aside">
              <button type="button" className="btn ghost" onClick={() => (forgetSearches(), setRecent([]))}>Clear</button>
            </div>
          </div>
          <ul className="dv-rows">
            {recent.map((q) => (
              <li key={q}>
                <button type="button" className="dv-recent-q" onClick={() => onPick(q)}>
                  <History size={14} aria-hidden /> {q}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="dv-hint">
        Search titles and text of every page you can read. Use <code>"exact phrase"</code>, <code>-word</code> to leave a word out, and <code>or</code> to match either word.
      </p>
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
