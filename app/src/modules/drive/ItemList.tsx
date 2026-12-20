// Files and folders as a list (name, changed, size) or as a grid of thumbnails. Folders come first either way. A row
// opens its item: a file with an in-app editor straight into it; pointing at the row starts loading that editor.
// Once the list has painted, the code of the editors its files open in loads while the browser is idle.
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { cx, Icon } from "../../ui";
import { type ItemActions, openPath } from "./actions";
import { preloadCode, preloadEditor } from "./editors";
import "./editors/index";
import { formatBytes, formatDateTime, formatWhen } from "./format";
import { Actions, FileIcon, Thumb } from "./parts";
import { whenIdle } from "./idle";
import type { DriveItem } from "./types";

export type ViewMode = "list" | "grid";
type SortKey = "name" | "modified" | "size";

const VIEW_KEY = "omz.drive.view";

/** The list or grid choice, kept on this device. */
export function useViewMode(): [ViewMode, (mode: ViewMode) => void] {
  const [mode, setMode] = useState<ViewMode>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "grid" ? "grid" : "list";
    } catch {
      return "list";
    }
  });
  const set = (next: ViewMode) => {
    setMode(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Private windows may refuse storage; the choice then lasts for this page.
    }
  };
  return [mode, set];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Folders first, then by `key`; hand-over folders stay on top as the server puts them. */
export function sortItems(items: readonly DriveItem[], key: SortKey, ascending: boolean): DriveItem[] {
  const sign = ascending ? 1 : -1;
  return items.toSorted((a, b) => {
    if (Boolean(a.handover) !== Boolean(b.handover)) return a.handover ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    if (key === "modified") return sign * ((Date.parse(a.modified_at ?? "") || 0) - (Date.parse(b.modified_at ?? "") || 0)) || collator.compare(a.name, b.name);
    if (key === "size") return sign * (a.size - b.size) || collator.compare(a.name, b.name);
    return sign * collator.compare(a.name, b.name);
  });
}

export interface ItemListProps {
  items: readonly DriveItem[];
  view: ViewMode;
  actions: ItemActions;
  /** A second line under the name: where a search hit is, who shared it. */
  second?: (item: DriveItem) => ReactNode;
  /** Keep the order given (search hits by relevance, shared items by date) instead of sorting by name. */
  keepOrder?: boolean;
  /** Accessible name of the list. */
  label: string;
}

function SortHeader({ id, label, sort, onSort, align }: { id: SortKey; label: string; sort: { key: SortKey; ascending: boolean } | null; onSort: (key: SortKey) => void; align?: "right" }) {
  const active = sort?.key === id;
  return (
    <th scope="col" aria-sort={active ? (sort.ascending ? "ascending" : "descending") : undefined} className={cx(align === "right" && "drive-right")}>
      <button type="button" className="drive-sort" onClick={() => onSort(id)}>
        {label}
        {active ? <Icon name={sort.ascending ? "arrowUp" : "arrowDown"} size={12} /> : null}
      </button>
    </th>
  );
}

function Name({ item, second }: { item: DriveItem; second?: ReactNode }) {
  return (
    <span className="drive-namecell">
      <FileIcon item={item} />
      <span className="drive-namecell__text">
        <span className="drive-namecell__line">
          <Link to={openPath(item)} className="drive-namecell__link" title={item.name}>
            {item.name}
          </Link>
          {item.shared ? (
            <span className="drive-shared-mark" title="Shared" aria-label="Shared">
              <Icon name="people" size={13} />
            </span>
          ) : null}
        </span>
        {item.handover ? <span className="drive-muted drive-small">From {item.handover.from_name}, who left</span> : null}
        {second ? <span className="drive-muted drive-small drive-second">{second}</span> : null}
        <span className="drive-muted drive-small drive-phone-meta">
          {[formatWhen(item.modified_at), item.kind === "file" ? formatBytes(item.size) : null].filter(Boolean).join(" · ")}
        </span>
      </span>
    </span>
  );
}

export function ItemList({ items, view, actions, second, keepOrder = false, label }: ItemListProps) {
  const { navigate } = useRouter();
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean } | null>(keepOrder ? null : { key: "name", ascending: true });
  const sorted = useMemo(() => (sort ? sortItems(items, sort.key, sort.ascending) : [...items]), [items, sort]);
  // Effects run after the list painted; its editors' code (never a file's content) loads when the browser is idle.
  useEffect(() => whenIdle(() => preloadCode(items)), [items]);
  const onSort = (key: SortKey) => setSort((was) => (was?.key === key ? { key, ascending: !was.ascending } : { key, ascending: key === "name" }));
  const openRow = (event: { target: EventTarget }, item: DriveItem) => {
    const target = event.target as HTMLElement;
    if (target.closest("a, button, [role=menu], dialog")) return;
    navigate(openPath(item));
  };

  if (view === "grid") {
    return (
      <ul className="drive-grid" aria-label={label}>
        {sorted.map((item) => (
          <li key={item.id} className="drive-card" onClick={(event) => openRow(event, item)} onPointerEnter={() => preloadEditor(item)} onFocus={() => preloadEditor(item)}>
            <span className="drive-card__thumb">{item.kind === "file" ? <Thumb item={item} /> : <span className="drive-thumb drive-thumb--icon"><FileIcon item={item} size={36} /></span>}</span>
            <span className="drive-card__foot">
              <Name item={item} second={second?.(item)} />
              <Actions label={`Actions for ${item.name}`} title={item.name} entries={actions.entries(item, { open: true })} />
            </span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <table className="drive-table" aria-label={label}>
      <thead>
        <tr>
          <SortHeader id="name" label="Name" sort={sort} onSort={onSort} />
          <SortHeader id="modified" label="Changed" sort={sort} onSort={onSort} />
          <SortHeader id="size" label="Size" sort={sort} onSort={onSort} align="right" />
          <th scope="col">
            <span className="drive-sr">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((item) => (
          <tr key={item.id} className="drive-row" onClick={(event) => openRow(event, item)} onPointerEnter={() => preloadEditor(item)} onFocus={() => preloadEditor(item)}>
            <td className="drive-cell-name">
              <Name item={item} second={second?.(item)} />
            </td>
            <td className="drive-cell-changed">
              <time dateTime={item.modified_at ?? undefined} title={formatDateTime(item.modified_at)}>
                {formatWhen(item.modified_at)}
              </time>
              {item.modified_by ? <span className="drive-muted"> · {item.modified_by}</span> : null}
            </td>
            <td className="drive-cell-size drive-right">{item.kind === "file" || item.size ? formatBytes(item.size) : "—"}</td>
            <td className="drive-cell-actions">
              <Actions label={`Actions for ${item.name}`} title={item.name} entries={actions.entries(item, { open: true })} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
