// `/drive/items/<id>`: a folder opens its list; a file with an in-app editor opens straight into it (editors/shared),
// any other file opens its preview beside its details.
import { useEffect, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Button, Skeleton, Spinner, useToast } from "../../ui";
import { holds } from "../../ui/form/create";
import { useItemActions } from "./actions";
import { driveApi, earlyKey, errorText, takeEarly } from "./api";
import { type DetailsTab, DetailsPanel } from "./Details";
import { editorFor, forgetItem, knownItem, startOpen } from "./editors";
import "./editors/index";
import { EditorFrame } from "./editors/shared/Frame";
import { markOpen } from "./editors/shared/timing";
import { download, Actions, ErrorLine } from "./parts";
import { Preview } from "./Preview";
import { paths } from "./routes";
import { useDrive } from "./state";
import type { DriveItem } from "./types";

/** Whether `a` is at least as new as `b` (by its change time): the editor's report wins until a read catches up. */
function newer(a: DriveItem, b: DriveItem | null): boolean {
  if (!b) return true;
  return (Date.parse(a.modified_at ?? "") || 0) >= (Date.parse(b.modified_at ?? "") || 0);
}

const sameItem = (a: DriveItem, b: DriveItem): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The same object while the file reads the same, so a read that changed nothing renders nothing new below. */
function useSameItem(item: DriveItem | null): DriveItem | null {
  const [kept, setKept] = useState(item);
  const same = item !== null && kept !== null && (item === kept || sameItem(item, kept));
  if (item !== kept && !same) setKept(item);
  return same ? kept : item;
}

/** Where the back link goes and what it says: the folder the file is in. */
function parentOf(item: DriveItem, driveName: string | null): { to: string; label: string } {
  const folders = item.path.split("/").filter(Boolean).slice(0, -1);
  const label = folders.at(-1) ?? driveName ?? "Shared with me";
  if (!item.parent_id || (!driveName && !folders.length)) return { to: driveName ? paths.folder(item.drive_id) : paths.shared(), label };
  return { to: paths.folder(item.drive_id, item.parent_id), label };
}

/**
 * Starts opening the file at a direct link (`id`) beside the page's readiness probe; null at any other page.
 * FileView then takes what was started.
 */
export function useOpenEarly(id: string | null): void {
  const { me } = useSession();
  const write = holds(me.permissions, me.roles, "drive:write");
  useEffect(() => {
    if (id !== null) startOpen(id, { id: me.id, write });
  }, [id, me.id, write]);
}

export function FileView({ id }: { id: string }) {
  const { drives, personal, version, can, changed, phone } = useDrive();
  const { navigate } = useRouter();
  const toast = useToast();
  const [round, setRound] = useState(0);
  const [tab, setTab] = useState<DetailsTab>("details");
  useState(() => markOpen("open", id));
  const loaded = useLoad(
    () =>
      takeEarly(earlyKey.item(id), () => driveApi.item(id)).then((read) => {
        markOpen("item", id);
        return read;
      }),
    `${id}/${version}/${round}`,
  );
  /** The file as the editor last reported it (a snapshot's new version, a rename), until the next read agrees. */
  const [latest, setLatest] = useState<DriveItem | null>(null);
  const read = loaded.data?.id === id ? loaded.data : null;
  // A file its row showed opens into its editor at once, beside this read; a refusal (404, 403) takes it back.
  const refused = !read && loaded.error !== null && loaded.error.status !== 0;
  const known = read || refused ? null : knownItem(id);
  const opened = useSameItem(read ?? (known && editorFor(known) ? known : null));
  useEffect(() => {
    if (refused) forgetItem(id);
  }, [refused, id]);
  const item = latest?.id === id && (!opened || opened.etag !== latest.etag || opened.name !== latest.name) && newer(latest, opened) ? latest : opened;
  const drive = item ? drives.find((one) => one.id === item.drive_id) : undefined;
  const driveName = drive ? drive.name : null;
  const back = item ? parentOf(item, driveName) : null;
  const actions = useItemActions((changedItem, kind) => {
    if (kind === "delete" && back) navigate(back.to);
    else if (kind === "move" && changedItem && changedItem.id !== id) navigate(paths.item(changedItem.id), { replace: true });
    else setRound((n) => n + 1);
  });

  useEffect(() => {
    if (item?.kind === "folder") navigate(paths.folder(item.drive_id === personal?.id && !item.parent_id ? "personal" : item.drive_id, item.parent_id ? item.id : null), { replace: true });
  }, [item, navigate, personal]);

  if (!item) {
    if (loaded.error) {
      return (
        <div className="drive-body">
          <ErrorLine onRetry={loaded.reload}>{loaded.error.status === 404 ? "This file is not there, or you cannot open it." : `The file did not load. ${errorText(loaded.error)}`}</ErrorLine>
          <div>
            <Button onClick={() => navigate(paths.mine())}>Go to My drive</Button>
          </div>
        </div>
      );
    }
    return (
      <div className="drive-body" aria-busy="true">
        <p className="drive-muted drive-small">Opening…</p>
        <Skeleton height={22} width={260} />
        <Skeleton height={400} />
      </div>
    );
  }
  if (item.kind === "folder") return <Spinner label="Opening the folder" />;

  const editor = editorFor(item);
  if (editor) {
    return <EditorFrame key={item.id} item={item} editor={editor} back={back ?? { to: paths.mine(), label: "My drive" }} onItem={setLatest} />;
  }
  const get = () => void download(item).catch((failure: unknown) => toast({ message: "The download did not start", hint: errorText(failure), tone: "error" }));
  return (
    <div className="drive-body drive-file">
      <div className="drive-bar drive-file__bar">
        <div className="drive-file__title">
          {back ? (
            <Link to={back.to} className="drive-back">
              ‹ {back.label}
            </Link>
          ) : null}
          <h2 className="drive-title drive-file__name">{item.name}</h2>
        </div>
        <div className="drive-bar__tools">
          <Button size="sm" icon="download" onClick={get}>
            Download
          </Button>
          {item.can_share && can.write ? (
            <Button size="sm" icon="people" onClick={() => (phone ? actions.start("share", item) : setTab("sharing"))}>
              Share
            </Button>
          ) : null}
          <Actions label={`More for ${item.name}`} title={item.name} variant="default" entries={actions.entries(item, { details: false }).filter((entry) => !("label" in entry) || !entry.label.startsWith("Download"))} />
        </div>
      </div>
      <div className="drive-file__layout">
        <section className="drive-file__preview" aria-label="Preview">
          <Preview item={item} />
        </section>
        <aside className="drive-file__side" aria-label="About this file">
          <DetailsPanel
            item={item}
            tab={tab}
            onTab={setTab}
            onChanged={() => {
              setRound((n) => n + 1);
              changed();
            }}
          />
        </aside>
      </div>
      {actions.dialogs}
    </div>
  );
}
