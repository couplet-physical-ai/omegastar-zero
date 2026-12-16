// docs.home: Docs' overview. What they read lately, what they starred, what they edited, then their personal space
// and every team space they can see (star, filter, create one). First run: what Docs is, then the spaces.

import { memo, useMemo, useState, type ReactNode } from "react";
import { Plus, Search, Star, User } from "lucide-react";
import type { PageProps } from "../../host/omega";
import { setSpaceStar } from "../../data/actions";
import { paths } from "../../data/client";
import { routeMissing, useDocsQuery, useRecent } from "../../data/hooks";
import type { DocSpace, ListOut, StarredItem, Visit } from "../../data/types";
import { docsRef } from "../../shell/nav";
import { useDocsView } from "../../shell/view";
import { Ago, DocsProblem, Skeleton } from "../../shell/ui";
import { CreateSpaceDialog } from "../../shell/sidebar/CreateSpaceDialog";
import { isYours, YOUR_SPACE } from "../../shell/personal";
import { DocsLink, PageRow, Section, SpaceIcon, spaceNameOf, titleOf, useSpaceIndex } from "./kit";

type Open = PageProps["open"];

const RECENT = 12;
const EDITED = 8;
const FILTER_OVER = 8;

export const useStarredItems = () => useDocsQuery<ListOut<StarredItem>>(paths.starred(), undefined, { persist: true });
export const useEdited = () => useDocsQuery<ListOut<Visit>>(paths.recent({ edited: true }), undefined, { persist: true });

export default function DocsHomePage(props: PageProps) {
  useDocsView(props, { title: "Docs", trail: [] });
  const { open } = props;
  const recent = useRecent();
  const starred = useStarredItems();
  const edited = useEdited();
  const spaces = useSpaceIndex();
  const [creating, setCreating] = useState(false);
  const firstRun = !!recent.data && !!starred.data && !recent.data.items.length && !starred.data.items.length;
  const create = () => setCreating(true);
  return (
    <div className="page dx-view dv-view">
      <div className="dv-wrap">
        <header className="dv-head">
          <h1 className="dv-h1">Docs</h1>
          <HomeSearch open={open} />
          <span className="dv-head-grow" />
          <button type="button" className="btn primary" onClick={create}>
            <Plus aria-hidden /> Create a space
          </button>
        </header>
        {firstRun ? (
          <Welcome onCreate={create} />
        ) : (
          <div className="dv-home-grid">
            <div>
              <RecentList q={recent} byKey={spaces.byKey} open={open} />
              <EditedList q={edited} byKey={spaces.byKey} open={open} />
            </div>
            <StarredList q={starred} byKey={spaces.byKey} open={open} />
          </div>
        )}
        <hr className="dv-rule" />
        <SpacesDirectory spaces={spaces} open={open} />
      </div>
      {creating && <CreateSpaceDialog taken={new Set(spaces.byKey.keys())} onClose={() => setCreating(false)} onCreated={(s) => (setCreating(false), open(docsRef.space(s.key)))} />}
    </div>
  );
}

/** Enter searches every page you can read (the full search view). */
function HomeSearch({ open }: { open: Open }) {
  const [q, setQ] = useState("");
  return (
    <form className="dv-search-box" role="search" onSubmit={(e) => (e.preventDefault(), open(docsRef.search(q.trim() || undefined)))}>
      <Search size={15} aria-hidden />
      <input className="field" type="search" aria-label="Search docs" placeholder="Search docs" value={q} onChange={(e) => setQ(e.target.value)} />
    </form>
  );
}

function Welcome({ onCreate }: { onCreate(): void }) {
  return (
    <section className="dv-welcome" aria-label="Welcome to Docs">
      <h2>Welcome to Docs</h2>
      <p>Docs is where your team writes things down: specs, procedures, decisions and notes, in shared spaces everyone can search.</p>
      <p>Open a space below to start reading, or create one for your team.</p>
      <button type="button" className="btn" onClick={onCreate}>
        <Plus aria-hidden /> Create a space
      </button>
    </section>
  );
}

interface ListProps<T> {
  q: { data?: ListOut<T>; loading: boolean; error?: unknown; refresh(): unknown };
  byKey: Map<string, DocSpace>;
  open: Open;
}

function RecentList({ q, byKey, open }: ListProps<Visit>) {
  const items = q.data?.items.slice(0, RECENT) ?? [];
  if (routeMissing(q)) return null;
  return (
    <Section title="Recent">
      <ListBody q={q} empty="Pages you open show up here.">
        <ul className="dv-rows">
          {items.map((p) => (
            <PageRow key={p.id} page={p} to={docsRef.page(p.space_key, p.id)} open={open} meta={<><span className="dv-where">{spaceNameOf(p, byKey)}</span><Ago ts={p.visited_at} /></>} />
          ))}
        </ul>
      </ListBody>
    </Section>
  );
}

function EditedList({ q, byKey, open }: ListProps<Visit>) {
  const items = q.data?.items.slice(0, EDITED) ?? [];
  if (routeMissing(q)) return null;
  return (
    <Section title="Edited by you">
      <ListBody q={q} empty="Pages you edit show up here.">
        <ul className="dv-rows">
          {items.map((p) => (
            <PageRow key={p.id} page={p} to={docsRef.page(p.space_key, p.id)} open={open} meta={<><span className="dv-where">{spaceNameOf(p, byKey)}</span><Ago ts={p.edited_at} /></>} />
          ))}
        </ul>
      </ListBody>
    </Section>
  );
}

function StarredList({ q, byKey, open }: ListProps<StarredItem>) {
  if (routeMissing(q)) return null;
  return (
    <Section title="Starred">
      <ListBody q={q} empty="Star a page or a space to keep it here.">
        <ul className="dv-rows">
          {q.data?.items.map((s) => <StarredRow key={s.page?.id ?? s.space?.key} item={s} byKey={byKey} open={open} />)}
        </ul>
      </ListBody>
    </Section>
  );
}

function StarredRow({ item, byKey, open }: { item: StarredItem; byKey: Map<string, DocSpace>; open: Open }) {
  if (item.page) {
    const p = item.page;
    return <PageRow page={p} to={docsRef.page(p.space_key, p.id)} open={open} meta={<span className="dv-where">{spaceNameOf(p, byKey)}</span>} />;
  }
  if (!item.space) return null;
  return (
    <li className="dv-li">
      <DocsLink to={docsRef.space(item.space.key)} open={open} className="dv-row">
        <SpaceIcon icon={item.space.icon} size={15} />
        <span className="dv-row-title">{item.space.name}</span>
        <span className="dv-row-meta">Space</span>
      </DocsLink>
    </li>
  );
}

/** A list's loading, failed and empty states around its rows. */
function ListBody<T>({ q, empty, children }: { q: ListProps<T>["q"]; empty: string; children: ReactNode }) {
  if (q.data?.items.length) return <>{children}</>;
  if (q.loading) return <Skeleton rows={3} />;
  if (q.error && !q.data) return <p className="dv-note">Couldn't load this. <button type="button" className="btn ghost" onClick={() => void q.refresh()}>Try again</button></p>;
  return <p className="dv-note">{empty}</p>;
}

// ---------- the spaces directory ----------

const nameOf = (s: DocSpace, yours: boolean) => (yours ? YOUR_SPACE : s.name || "Untitled space");
const matches = (s: DocSpace, yours: boolean, w: string) => !w || `${nameOf(s, yours)} ${s.name} ${s.key} ${s.description}`.toLowerCase().includes(w);

/** Your personal space first, then every team (and archive) space you can see (useSpaceIndex: no one else's). */
function SpacesDirectory({ spaces, open }: { spaces: ReturnType<typeof useSpaceIndex>; open: Open }) {
  const [filter, setFilter] = useState("");
  const w = filter.trim().toLowerCase();
  const shown = useMemo(() => spaces.list.map((s) => ({ s, yours: isYours(s, spaces.mine) })).filter((x) => matches(x.s, x.yours, w)), [spaces.list, spaces.mine, w]);
  const aside = spaces.list.length > FILTER_OVER && (
    <input className="field dv-filter" type="search" aria-label="Filter spaces" placeholder="Filter spaces" value={filter} onChange={(e) => setFilter(e.target.value)} />
  );
  if (spaces.error && !spaces.list.length) return <DocsProblem error={spaces.error} missing="Spaces aren't available here yet" onRetry={() => void spaces.refresh()} />;
  return (
    <Section title={<>Spaces <span className="dv-count">{spaces.list.length || ""}</span></>} aside={aside}>
      {spaces.loading && <Skeleton rows={4} />}
      {!spaces.loading && !spaces.list.length && <p className="dv-note">No spaces yet. Create the first one for your team.</p>}
      {w && !shown.length && <p className="dv-note">No space matches “{filter.trim()}”.</p>}
      {shown.length > 0 && (
        <ul className="dv-spaces">
          {shown.map((x) => <SpaceRow key={x.s.key} space={x.s} yours={x.yours} open={open} />)}
        </ul>
      )}
    </Section>
  );
}

const pagesWord = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "page" : "pages"}`;

function descOf(space: DocSpace, yours: boolean): string {
  if (space.description) return space.description;
  if (yours) return "Only you can see it.";
  return space.partial ? "You can see some of its pages." : "";
}

const SpaceRow = memo(function SpaceRow({ space, yours, open }: { space: DocSpace; yours: boolean; open: Open }) {
  const star = () => void setSpaceStar(space.key, !space.starred).catch(() => {});
  const name = nameOf(space, yours);
  return (
    <li className="dv-space">
      <DocsLink to={docsRef.space(space.key)} open={open} className="dv-space-link">
        {yours && !space.icon ? <User size={18} className="dx-glyph" aria-hidden /> : <SpaceIcon icon={space.icon} size={18} />}
        <span className="dv-space-name">
          <span>{name}</span>
          <span className="dv-key">{space.key}</span>
        </span>
        <span className="dv-space-desc">{descOf(space, yours)}</span>
      </DocsLink>
      <span className="dv-space-count">{pagesWord(space.page_count)}</span>
      <button type="button" className="btn ghost icon dv-star" aria-pressed={space.starred} aria-label={`${space.starred ? "Unstar" : "Star"} ${yours ? "your personal space" : titleOf(space.name)}`} title={space.starred ? "Starred" : "Star"} onClick={star}>
        <Star aria-hidden />
      </button>
    </li>
  );
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
