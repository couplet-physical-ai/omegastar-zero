// The details of one file or folder: facts, sharing, comments and versions, as tabs.
// The file page shows it beside the preview; the folder list opens it in a drawer.
import { useState } from "react";

import { useLoad } from "../../shell/useLoad";
import { Button, Drawer, Skeleton, Tabs, useToast } from "../../ui";
import { driveApi, errorText } from "./api";
import { Comments } from "./Comments";
import { fileType, formatBytes, formatDateTime, formatWhen, TYPE_WORDS } from "./format";
import { changedLine, Confirm, download, ErrorLine } from "./parts";
import { SharePanel } from "./ShareDialog";
import { useDrive } from "./state";
import type { DriveItem, DriveVersion } from "./types";

export type DetailsTab = "details" | "sharing" | "comments" | "versions";

function Facts({ item }: { item: DriveItem }) {
  const { drives } = useDrive();
  const drive = drives.find((one) => one.id === item.drive_id);
  const rows: [string, string][] = [
    ["Kind", item.handover ? "Folder handed over to you" : TYPE_WORDS[fileType(item)]],
    ["Size", formatBytes(item.size)],
    ["Where", [drive?.name ?? "Shared with you", ...item.path.split("/").filter(Boolean).slice(0, -1)].join(" / ")],
    ["Changed", changedLine(item, formatDateTime(item.modified_at))],
    ["Shared", item.shared ? "Yes" : "No"],
  ];
  return (
    <div className="drive-stack">
      {item.handover ? (
        <p className="drive-note">
          {item.handover.from_name} left, and their files came to you. Copy what you need into your drive. Deleting this folder deletes their files for good.
        </p>
      ) : null}
      <dl className="drive-kv">
        {rows.map(([key, value]) => (
          <div key={key} className="drive-kv__row">
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Versions({ item, onRestored }: { item: DriveItem; onRestored: (item: DriveItem) => void }) {
  const { version } = useDrive();
  const toast = useToast();
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => driveApi.versions(item.id), `${item.id}/${item.etag ?? ""}/${version}/${round}`);
  const [restoring, setRestoring] = useState<DriveVersion | null>(null);
  const list = loaded.data?.items ?? [];
  const get = async (one: DriveVersion) => {
    try {
      await download(item, one.id);
    } catch (failure) {
      toast({ message: "The download did not start", hint: errorText(failure), tone: "error" });
    }
  };
  return (
    <div className="drive-stack">
      <p className="drive-muted drive-small">Each save keeps the content before it. Restoring a version keeps the current content as a version too.</p>
      <ol className="drive-versions">
        <li className="drive-version">
          <span className="drive-version__when">
            <span className="drive-name">Current</span>
            <span className="drive-muted drive-small">{changedLine(item, formatWhen(item.modified_at))} · {formatBytes(item.size)}</span>
          </span>
        </li>
        {list.map((one) => (
          <li key={one.id} className="drive-version">
            <span className="drive-version__when">
              <time dateTime={one.modified_at ?? undefined} className="drive-name">
                {formatDateTime(one.modified_at)}
              </time>
              <span className="drive-muted drive-small">
                {one.modified_by ? `${one.modified_by} · ` : ""}
                {formatBytes(one.size)}
              </span>
            </span>
            <span className="drive-version__actions">
              <Button size="sm" variant="ghost" icon="download" onClick={() => void get(one)} aria-label={`Download the version of ${formatDateTime(one.modified_at)}`}>
                Download
              </Button>
              {item.can_edit ? (
                <Button size="sm" onClick={() => setRestoring(one)} aria-label={`Restore the version of ${formatDateTime(one.modified_at)}`}>
                  Restore
                </Button>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
      {/* The current file is above whatever the list says; a refusal is said plainly, without a retry that cannot help. */}
      {loaded.error && !loaded.data ? (
        loaded.error.status === 403 ? (
          <p className="drive-muted" data-versions-denied="true">
            You cannot see earlier versions of this file.
          </p>
        ) : (
          <ErrorLine onRetry={loaded.reload}>Earlier versions did not load. {errorText(loaded.error)}</ErrorLine>
        )
      ) : null}
      {!loaded.data && !loaded.error ? <Skeleton height={28} /> : null}
      {loaded.data && !list.length ? <p className="drive-muted">No earlier versions yet. Each time the file is saved or replaced, the version before it shows here.</p> : null}
      {restoring ? (
        <Confirm
          title="Restore this version?"
          confirm="Restore"
          onClose={() => setRestoring(null)}
          onConfirm={async () => {
            const restored = await driveApi.restoreVersion(item.id, restoring.id);
            setRestoring(null);
            setRound((n) => n + 1);
            toast({ message: `${item.name} is back to the version of ${formatDateTime(restoring.modified_at)}`, tone: "ok" });
            onRestored(restored);
          }}
        >
          <p>{item.name} goes back to how it was on {formatDateTime(restoring.modified_at)}. The current content stays as a version.</p>
        </Confirm>
      ) : null}
    </div>
  );
}

export function DetailsPanel({ item, tab, onTab, onChanged }: { item: DriveItem; tab: DetailsTab; onTab: (tab: DetailsTab) => void; onChanged: (item: DriveItem) => void }) {
  const tabs = [
    { id: "details", label: "Details" },
    { id: "sharing", label: "Sharing" },
    { id: "comments", label: "Comments" },
    ...(item.kind === "file" ? [{ id: "versions", label: "Versions" }] : []),
  ];
  const current = tabs.some((one) => one.id === tab) ? tab : "details";
  return (
    <div className="drive-details">
      <Tabs label={`About ${item.name}`} tabs={tabs} value={current} onChange={(next) => onTab(next as DetailsTab)} />
      <div className="drive-details__body" role="tabpanel" aria-label={tabs.find((one) => one.id === current)?.label}>
        {current === "details" ? <Facts item={item} /> : null}
        {current === "sharing" ? <SharePanel item={item} /> : null}
        {current === "comments" ? <Comments item={item} /> : null}
        {current === "versions" ? <Versions item={item} onRestored={onChanged} /> : null}
      </div>
    </div>
  );
}

/** The details in a drawer at the right edge, from a folder list. */
export function DetailsDrawer({ item, tab, onClose, onChanged }: { item: DriveItem; tab: DetailsTab; onClose: () => void; onChanged: (item: DriveItem) => void }) {
  const [current, setCurrent] = useState<DetailsTab>(tab);
  return (
    <Drawer open onClose={onClose} title={item.name}>
      <DetailsPanel item={item} tab={current} onTab={setCurrent} onChanged={onChanged} />
    </Drawer>
  );
}
