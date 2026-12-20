// Search by name and by the text inside files, and "Shared with me".
import { useState, useSyncExternalStore } from "react";

import { useLoad } from "../../shell/useLoad";
import { EmptyState, Skeleton, Switch } from "../../ui";
import { useItemActions } from "./actions";
import { driveApi, errorText } from "./api";
import { formatWhen } from "./format";
import { ItemList, useViewMode } from "./ItemList";
import { ViewToggle } from "./Browser";
import { ErrorLine } from "./parts";
import { useDrive } from "./state";
import type { DriveItem } from "./types";

const subscribe = (onChange: () => void) => {
  window.addEventListener("popstate", onChange);
  return () => window.removeEventListener("popstate", onChange);
};

/** A query parameter of the address, following navigation. */
export function useQueryParam(name: string): string {
  return useSyncExternalStore(
    subscribe,
    () => new URLSearchParams(window.location.search).get(name) ?? "",
    () => "",
  );
}

/** "My drive / Projects", where an item is. */
function useWhere(): (item: DriveItem) => string {
  const { drives } = useDrive();
  return (item) => {
    const drive = drives.find((one) => one.id === item.drive_id);
    const folders = item.path.split("/").filter(Boolean).slice(0, -1);
    return [drive?.name ?? "Shared with you", ...folders].join(" / ");
  };
}

/** `/drive/search?q=`. */
export function Search() {
  const q = useQueryParam("q").trim();
  const { version } = useDrive();
  const [view, setView] = useViewMode();
  const [content, setContent] = useState(true);
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => (q ? driveApi.search(q, { content }) : Promise.resolve({ items: [], next_cursor: null })), `${q}/${content}/${version}/${round}`);
  const actions = useItemActions(() => setRound((n) => n + 1));
  const where = useWhere();
  const hits = loaded.data?.items ?? [];
  const snippets = new Map(hits.map((hit) => [hit.item.id, hit.snippet]));
  return (
    <div className="drive-body">
      <div className="drive-bar">
        <h2 className="drive-title">{q ? `Results for “${q}”` : "Search"}</h2>
        <div className="drive-bar__tools">
          <span className="drive-switch">
            <Switch checked={content} onChange={setContent} label="Search inside files" id="drive-search-content" />
            <label htmlFor="drive-search-content">Inside files</label>
          </span>
          <ViewToggle view={view} onView={setView} />
        </div>
      </div>
      {!q ? <EmptyState icon="search" title="Search your files" body="Type a name, or words inside a file, in the search field." /> : null}
      {q && loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>{errorText(loaded.error)}</ErrorLine> : null}
      {q && loaded.loading && !hits.length ? (
        <div className="drive-skeleton" aria-busy="true" aria-label="Searching">
          <Skeleton height={30} />
          <Skeleton height={30} />
        </div>
      ) : null}
      {q && loaded.data && !loaded.loading && !hits.length ? (
        <EmptyState icon="search" title={`Nothing matches “${q}”`} body={content ? "Try other words, or part of a file name." : "Turn on Inside files to look in the text of files too."} />
      ) : null}
      {hits.length ? (
        <ItemList
          items={hits.map((hit) => hit.item)}
          view={view}
          actions={actions}
          keepOrder
          label={`Results for ${q}`}
          second={(item) => {
            const snippet = snippets.get(item.id);
            return snippet ? `${where(item)} · “${snippet}”` : where(item);
          }}
        />
      ) : null}
      {actions.dialogs}
    </div>
  );
}

/** `/drive/shared`: what others shared with the person, newest first. */
export function SharedWithMe() {
  const { version } = useDrive();
  const [view, setView] = useViewMode();
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => driveApi.shared(), `${version}/${round}`);
  const actions = useItemActions(() => setRound((n) => n + 1));
  const rows = loaded.data?.items ?? [];
  const meta = new Map(rows.map((row) => [row.item.id, row]));
  return (
    <div className="drive-body">
      <div className="drive-bar">
        <h2 className="drive-title">Shared with me</h2>
        <div className="drive-bar__tools">
          <ViewToggle view={view} onView={setView} />
        </div>
      </div>
      {loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>{errorText(loaded.error)}</ErrorLine> : null}
      {!loaded.data && !loaded.error ? <Skeleton height={30} /> : null}
      {loaded.data && !rows.length ? <EmptyState icon="people" title="Nothing shared with you yet" body="Files and folders people share with you show here." /> : null}
      {rows.length ? (
        <ItemList
          items={rows.map((row) => row.item)}
          view={view}
          actions={actions}
          keepOrder
          label="Shared with me"
          second={(item) => {
            const row = meta.get(item.id);
            return row?.shared_by ? `Shared by ${row.shared_by}${row.shared_at ? `, ${formatWhen(row.shared_at)}` : ""}` : null;
          }}
        />
      ) : null}
      {actions.dialogs}
    </div>
  );
}
