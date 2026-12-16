// The column's lists: Starred and Recent pages, and the space's Pages (the tree, with New page when you can edit).

import { useMemo, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { routeMissing, useDocsQuery, useRecent, type QueryState } from "../../data/hooks";
import { paths } from "../../data/client";
import { createPage } from "../../data/actions";
import { savedAnyway } from "../../data/codeWords";
import { atLeast, type Level, type ListOut, type PageSummary, type StarredItem } from "../../data/types";
import { docsRef } from "../nav";
import { problemKind, Skeleton } from "../ui";
import { PageTree } from "./tree/PageTree";
import { startNewPage } from "./tree/newPage";
import type { Here, Open } from "./here";
import { PageRow } from "./Rows";
import { Section, SectionNote } from "./Section";

export const RECENT_ROWS = 8;

/** Space names by key (for "in Engineering" notes), never the raw key. */
export type SpaceNames = ReadonlyMap<string, string>;

/** Still rows on a cold first load; a quiet line when a list can't load and nothing is saved; else nothing. */
// oxlint-disable-next-line eslint/no-shadow -- the inner name is the same thing, as in the Folio source
function listState(q: QueryState<unknown>, empty: boolean, words: string, rows = 2): ReactNode {
  if (q.loading) return <Skeleton rows={rows} className="docs-skel" />;
  if (q.error && q.data === undefined) {
    if (problemKind(q.error) === "offline") return <SectionNote>Not saved for offline use yet.</SectionNote>;
    return (
      <SectionNote>
        Couldn't load this list.{" "}
        <button type="button" className="docs-link" onClick={() => void q.refresh()}>
          Try again
        </button>
      </SectionNote>
    );
  }
  return empty ? <SectionNote>{words}</SectionNote> : null;
}

interface ListProps {
  here: Here;
  space: string | null;
  names: SpaceNames;
  onOpen: Open;
}

// The page in front wears the sheet in the tree (its own space's), so here it is lit in words only.
function rows(pages: PageSummary[], { here, space, names, onOpen }: ListProps) {
  const front = (p: PageSummary) => here.kind === "docs.page" && here.pg === p.id;
  return pages.map((p) => (
    <PageRow
      key={p.id}
      id={p.id}
      space={p.space_key}
      title={p.title}
      icon={p.icon}
      restricted={p.restricted}
      note={p.space_key !== space ? (p.space_name ?? names.get(p.space_key) ?? null) : null}
      on={front(p) && p.space_key !== space}
      via={front(p) && p.space_key === space}
      onOpen={onOpen}
    />
  ));
}

export function StarredSection(props: ListProps) {
  // GET /starred answers StarredItem rows (pages and spaces); the column lists the pages.
  const q = useDocsQuery<ListOut<StarredItem>>(paths.starred(), undefined, { persist: true });
  const pages = useMemo(() => (q.data?.items ?? []).flatMap((i) => (i.kind === "page" && i.page ? [i.page] : [])), [q.data]);
  if (routeMissing(q)) return null;
  return (
    <Section id="starred" title="Starred">
      {listState(q, pages.length === 0, "Star a page to keep it here.") ?? rows(pages, props)}
    </Section>
  );
}

export function RecentSection(props: ListProps) {
  const q = useRecent();
  const pages = useMemo(() => (q.data?.items ?? []).slice(0, RECENT_ROWS), [q.data]);
  if (routeMissing(q)) return null;
  return (
    <Section id="recent" title="Recent">
      {listState(q, pages.length === 0, "Pages you open show up here.", 3) ?? rows(pages, props)}
    </Section>
  );
}

function NewPageButton({ space, spaceName, onOpen, onFail }: { space: string; spaceName: string; onOpen: Open; onFail(words: string | null): void }) {
  const [busy, setBusy] = useState(false);
  const make = () => {
    // The tree shown below makes it inline (named in place, then opened); folded away, it is made and opened here.
    if (busy || startNewPage(space, null)) return;
    setBusy(true);
    onFail(null);
    createPage({ space, parent: null })
      .then((p) => onOpen(docsRef.page(space, p.id)))
      .catch((e: Error) => onFail(savedAnyway(e) ? null : `Couldn't make a page: ${e.message.replace(/\.$/, "")}.`))
      .finally(() => setBusy(false));
  };
  return (
    <button type="button" className="side-icon-btn docs-sec-add" aria-label={`New page in ${spaceName}`} title="New page" disabled={busy} onClick={make}>
      <Plus size={14} aria-hidden />
    </button>
  );
}

export function PagesSection({ space, spaceName, level, currentPageId, onOpen }: { space: string; spaceName: string; level: Level | null; currentPageId: string | null; onOpen: Open }) {
  const [failed, setFailed] = useState<string | null>(null);
  const add = atLeast(level, "edit") ? <NewPageButton space={space} spaceName={spaceName} onOpen={onOpen} onFail={setFailed} /> : null;
  return (
    <Section id="pages" title="Pages" action={add}>
      {failed && <SectionNote>{failed}</SectionNote>}
      <PageTree spaceKey={space} currentPageId={currentPageId} onOpen={onOpen} />
    </Section>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
