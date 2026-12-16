// docs.space (param ds): one doc space. Its name, what it's for, your access, star, share and (admins) settings;
// its home page read-only beside the pages at its top level and your recent pages in it. New page starts one.

import { memo, useCallback, useMemo, useState } from "react";
import { Archive, ExternalLink, Plus, Settings, Share2, Star } from "lucide-react";
import type { PageProps } from "../../host/omega";
import { createPage, setSpaceStar } from "../../data/actions";
import { savedAnyway } from "../../data/codeWords";
import { paths } from "../../data/client";
import { useDocsQuery, useSpace, useTree } from "../../data/hooks";
import { cache } from "../../data/store";
import { childrenOf } from "../../data/tree";
import { atLeast, type DocSpace, type ListOut, type Page, type TreeNode, type Visit } from "../../data/types";
import { ShareDialog } from "../../shell/share/ShareDialog";
import { docsRef } from "../../shell/nav";
import { useDocsView } from "../../shell/view";
import { Ago, DocsEmpty, DocsProblem, Skeleton } from "../../shell/ui";
import { linkOpener, makeServices } from "../page/services";
import { DocsLink, PageRow, Section, SpaceIcon, StaticDoc, titleOf } from "../home/kit";
import { SpaceSettings } from "./SpaceSettings";

type Open = PageProps["open"];

const LEVEL_WORDS: Record<string, string> = { admin: "You're an admin", edit: "You can edit", comment: "You can comment", view: "You can read" };
const PAGES_CAP = 24;

export default function DocsSpacePage(props: PageProps) {
  const ds = props.tab.page.params?.ds ?? "";
  if (!ds || ds === "_") {
    return (
      <div className="page dx-view">
        <h1 className="sr-only">Space not available</h1>
        <DocsProblem kind="no-access" what="This space" />
      </div>
    );
  }
  return <SpaceView key={ds} {...props} spaceKey={ds} />;
}

function SpaceView(props: PageProps & { spaceKey: string }) {
  const { spaceKey, open } = props;
  const q = useSpace(spaceKey);
  const space = q.data;
  useDocsView(props, { title: space?.name ?? "", trail: space ? [{ label: space.name, icon: space.icon }] : null, space: spaceKey });
  if (!space && q.error) {
    return (
      <div className="page dx-view">
        <h1 className="sr-only">Space not available</h1>
        <DocsProblem error={q.error} what="This space" onRetry={() => void q.refresh()} onSignIn={() => location.reload()} />
      </div>
    );
  }
  if (!space) {
    return (
      <div className="page dx-view dv-view">
        <div className="dv-wrap">
          <Skeleton rows={5} />
        </div>
      </div>
    );
  }
  return <LoadedSpace space={space} open={open} />;
}

function LoadedSpace({ space, open }: { space: DocSpace; open: Open }) {
  const [dialog, setDialog] = useState<"share" | "settings" | null>(null);
  const close = useCallback(() => setDialog(null), []);
  return (
    <div className="page dx-view dv-view">
      <div className="dv-wrap">
        <SpaceHeader space={space} open={open} onShare={() => setDialog("share")} onSettings={() => setDialog("settings")} />
        <div className="dv-space-grid">
          <HomeContent space={space} open={open} />
          <aside aria-label="Pages in this space">
            <TopPages space={space} open={open} />
            <RecentHere space={space} open={open} />
          </aside>
        </div>
      </div>
      {dialog === "share" && <ShareDialog target={{ kind: "space", space }} onClose={close} />}
      {dialog === "settings" && <SpaceSettings space={space} onClose={close} onDeleted={() => (close(), open(docsRef.home()))} />}
    </div>
  );
}

// ---------- header ----------

const canWrite = (s: DocSpace) => atLeast(s.my_level, "edit") && (!s.archived_at || s.my_level === "admin");

function SpaceHeader({ space, open, onShare, onSettings }: { space: DocSpace; open: Open; onShare(): void; onSettings(): void }) {
  const star = () => void setSpaceStar(space.key, !space.starred).catch(() => {});
  return (
    <header className="dv-space-head">
      <div className="dv-space-mark">
        <SpaceIcon icon={space.icon} size={30} />
      </div>
      <div>
        <h1 className="dv-space-title">{space.name || "Untitled space"}</h1>
        {space.description && <p className="dv-sub">{space.description}</p>}
        <div className="dv-space-facts">
          {space.archived_at && (
            <span className="warn">
              <Archive size={12} aria-hidden /> Archived
            </span>
          )}
          <span>{space.my_level ? LEVEL_WORDS[space.my_level] : "You can see some of its pages"}</span>
          <span>{space.page_count.toLocaleString("en-US")} {space.page_count === 1 ? "page" : "pages"}</span>
          <span className="dv-key">{space.key}</span>
        </div>
      </div>
      <div className="dv-actions">
        <button type="button" className="btn ghost icon dv-star" aria-pressed={space.starred} aria-label={space.starred ? "Unstar this space" : "Star this space"} title={space.starred ? "Starred" : "Star"} onClick={star}>
          <Star aria-hidden />
        </button>
        <button type="button" className="btn" onClick={onShare}>
          <Share2 aria-hidden /> Share
        </button>
        {space.my_level === "admin" && (
          <button type="button" className="btn" onClick={onSettings}>
            <Settings aria-hidden /> Space settings
          </button>
        )}
        {canWrite(space) && <NewPage space={space} open={open} />}
      </div>
    </header>
  );
}

/** A new, empty top-level page, opened as soon as the server has it. */
function NewPage({ space, open }: { space: DocSpace; open: Open }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const page = await createPage({ space: space.key, parent: null, title: "" });
      open(docsRef.page(space.key, page.id));
    } catch (e) {
      setSaid(savedAnyway(e) ? "The page was made: it's in the page tree." : "The page wasn't created. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {said && <span className="dv-form-error" role="alert">{said}</span>}
      <button type="button" className="btn primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void go()}>
        <Plus aria-hidden /> New page
      </button>
    </>
  );
}

// ---------- the home page, read-only ----------

/** The home page as GET /pages/{id}?visit=false: reading the space isn't a visit to its home page. */
const homeKey = (id: string) => `${paths.page(id)}?visit=false`;

function HomeContent({ space, open }: { space: DocSpace; open: Open }) {
  const id = space.home_page_id;
  const q = useDocsQuery<Page>(id ? homeKey(id) : null, undefined, { maxAgeMs: 10_000 });
  const page = q.data;
  const openPage = useCallback((pid: string, anchor?: string) => open(docsRef.page("_", pid, anchor)), [open]);
  // oxlint-disable-next-line react-hooks/exhaustive-deps, react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
  const services = useMemo(() => (id ? makeServices(id, space.key, { openPage, openLink: linkOpener(open) }, page?.images) : undefined), [id, space.key, openPage, page?.images]);
  if (!id) return <DocsEmpty title="This space has no home page yet">Its pages are listed beside this.</DocsEmpty>;
  // The page view paints at once from what is here, then refetches (so the visit counts).
  const seed = () => {
    if (page && !cache.peek(paths.page(id))) cache.set(paths.page(id), page);
    cache.invalidate(new RegExp(`^${paths.page(id)}$`));
  };
  return (
    <section className="dv-home-doc" aria-label="Home page">
      <div className="dv-home-doc-head">
        <h2 className="dv-h2">{titleOf(page?.title ?? space.home_page?.title)}</h2>
        {page?.edited_at && <span className="dv-note">Updated <Ago ts={page.edited_at} /></span>}
        <span className="dv-head-grow" />
        <DocsLink to={docsRef.page(space.key, id)} open={open} onOpen={seed} className="btn">
          <ExternalLink aria-hidden /> Open page
        </DocsLink>
      </div>
      {page ? <StaticDoc doc={page.content} pageId={id} services={services} /> : q.error ? <p className="dv-note">The home page is restricted to some people. Its sibling pages are listed beside this.</p> : <Skeleton rows={6} />}
    </section>
  );
}

// ---------- the pages beside it ----------

const countWords = (n: number) => `${n} ${n === 1 ? "page" : "pages"} inside`;

function TopPages({ space, open }: { space: DocSpace; open: Open }) {
  const tree = useTree(space.key);
  const [all, setAll] = useState(false);
  const rows = useMemo(() => {
    if (!tree.index) return [];
    const top = childrenOf(tree.index, null).filter((n) => n.id !== space.home_page_id);
    return top.length || !space.home_page_id ? top : childrenOf(tree.index, space.home_page_id);
  }, [tree.index, space.home_page_id]);
  const shown = all ? rows : rows.slice(0, PAGES_CAP);
  return (
    <Section title="Pages" aside={rows.length > 0 && <span className="dv-count">{rows.length}</span>}>
      {!tree.index && (tree.error ? <p className="dv-note">Couldn't load the pages.</p> : <Skeleton rows={4} />)}
      {tree.index && !rows.length && <p className="dv-note">No other pages yet.</p>}
      <ul className="dv-rows">
        {shown.map((n) => <TreeRow key={n.id} node={n} space={space.key} open={open} />)}
      </ul>
      {rows.length > PAGES_CAP && (
        <button type="button" className="btn ghost dv-more" aria-expanded={all} onClick={() => setAll((x) => !x)}>
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
    </Section>
  );
}

const TreeRow = memo(function TreeRow({ node, space, open }: { node: TreeNode; space: string; open: Open }) {
  const meta = node.child_count > 0 ? <span title={countWords(node.child_count)} aria-label={countWords(node.child_count)}>{node.child_count}</span> : null;
  return <PageRow page={node} to={docsRef.page(space, node.id)} open={open} meta={meta} />;
});

function RecentHere({ space, open }: { space: DocSpace; open: Open }) {
  const q = useDocsQuery<ListOut<Visit>>(paths.recent({ space: space.key }));
  const items = q.data?.items.slice(0, 8) ?? [];
  if (!items.length) return null;
  return (
    <Section title="Recent in this space">
      <ul className="dv-rows">
        {items.map((p) => <PageRow key={p.id} page={p} to={docsRef.page(space.key, p.id)} open={open} meta={<Ago ts={p.visited_at} />} />)}
      </ul>
    </Section>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
