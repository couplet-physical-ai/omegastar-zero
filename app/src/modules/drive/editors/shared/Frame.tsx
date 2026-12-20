// A file open in its in-app editor, full width under one slim OMZ toolbar with the editor below. The toolbar holds
// Close, the name, the Saved word, the editor's own actions, who is here, Comments, Share and the file menu. What
// happens beside the editor (the room, seeding, snapshots, keeping both) is session.ts.
import "./frame.css";

import { Component, type ErrorInfo, memo, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { usePresence } from "../../../../live/presence";
import { Link, useRouter } from "../../../../shell/router";
import { useSession } from "../../../../shell/session";
import { Badge, Button, cx, IconButton, type MenuEntry, Sheet, useToast } from "../../../../ui";
import { useItemActions } from "../../actions";
import { driveApi, errorText, isCode, PERSONAL } from "../../api";
import { Comments } from "../../Comments";
import { DetailsDrawer } from "../../Details";
import type { DriveEditor } from "../../editors";
import { Actions, download, ErrorLine, FileIcon } from "../../parts";
import { paths } from "../../routes";
import { ShareDialog } from "../../ShareDialog";
import { useDrive } from "../../state";
import type { DriveItem } from "../../types";
import { freeName } from "./files";
import { FirstView, type Stalled } from "./FirstView";
import { type Refusal, useRefusal } from "./refusal";
import { type FileSession, LEAVE_WAIT_MS, useFileSession } from "./session";
import { Faces, GONE_WORDS, RoomSavedWord } from "./Status";
import { markOpen } from "./timing";
import { EditorTools } from "./Toolbar";
import type { OfficeEditorProps, ToolbarAction } from "./types";

export interface FrameProps {
  item: DriveItem;
  editor: DriveEditor;
  /** Where Close goes: the file's folder. */
  back: { to: string; label: string };
  /** The file as the server has it now (after a snapshot, a rename, a restore). */
  onItem(item: DriveItem): void;
}

/** An editor that threw: the file stays reachable through Download. */
class EditorBoundary extends Component<{ children: ReactNode; onDownload: () => void }, { error: unknown }> {
  override state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error("The editor stopped") };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("drive editor", error, info.componentStack);
  }
  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="dfr-message">
        <ErrorLine>This file could not be opened in the editor. {errorText(this.state.error)}</ErrorLine>
        <div>
          <Button icon="download" onClick={this.props.onDownload}>
            Download
          </Button>
        </div>
      </div>
    );
  }
}

interface BodyProps {
  item: DriveItem;
  editor: DriveEditor;
  session: FileSession;
  /** The server answers for the file but does not let its room in (refusal.ts). */
  refusal: Refusal | null;
  /** The room has synced and holds the file (or this window fills it, or only views it): the editor may join it. */
  synced: boolean;
  usable(): void;
  readOnly: boolean;
  compact: boolean;
  setToolbar(actions: readonly ToolbarAction[]): void;
  onDownload(): void;
}

/**
 * Starts loading an editor's code (the chunk its lazy component loads) and what else it needs to open a file.
 * A failure shows when the editor mounts.
 */
function preloadOnce(editor: DriveEditor, itemId: string): void {
  void editor.preload?.().then(
    () => markOpen("code", itemId),
    () => undefined,
  );
  editor.warm?.();
}

// The server sees every change in the room; the editor's word adds nothing.
const noChange = () => undefined;

/** The editor, rendered again only when its props changed (a toolbar change or the room's state leaves it alone). */
const EditorSlot = memo(function EditorSlot({ component: Editor, ...props }: OfficeEditorProps & { component: DriveEditor["component"] }) {
  // The editor's code is in once it renders (an editor without `preload` says so only here).
  useEffect(() => markOpen("code", props.item.id), [props.item.id]);
  return <Editor {...props} />;
});

/** What the bar shows of an editor's actions: everything but their `run`. */
function toolSignature(actions: readonly ToolbarAction[]): string {
  const one = (action: ToolbarAction): unknown[] => [action.id, action.label, action.icon, action.active, action.disabled, action.group, action.secondary, action.role, Boolean(action.run), action.menu?.map(one)];
  return JSON.stringify(actions.map(one));
}

/** Every action and menu choice by its path of ids, so the bar's buttons run the editor's latest `run`. */
function runsOf(actions: readonly ToolbarAction[], prefix = "", into = new Map<string, () => void>()): Map<string, () => void> {
  for (const action of actions) {
    const path = `${prefix}${action.id}`;
    if (action.run) into.set(path, action.run);
    if (action.menu) runsOf(action.menu, `${path}/`, into);
  }
  return into;
}

/** The actions as the bar keeps them: each `run` calls the latest one the editor gave for that action. */
function routed(actions: readonly ToolbarAction[], runs: { current: Map<string, () => void> }, prefix = ""): ToolbarAction[] {
  return actions.map((action) => {
    const path = `${prefix}${action.id}`;
    const run = action.run ? () => runs.current.get(path)?.() : undefined;
    return { ...action, run, menu: action.menu ? routed(action.menu, runs, `${path}/`) : undefined };
  });
}

/**
 * The key an early editor mounts under: the same while the room names its first document, a new one when the room
 * opens again or holds another document.
 */
function useDocKey(opening: number, epoch: string | null): string {
  const [first, setFirst] = useState<{ opening: number; epoch: string | null }>({ opening, epoch });
  const next = first.opening !== opening || (first.epoch === null && epoch !== null) ? { opening, epoch } : first;
  if (next !== first) setFirst(next);
  return `${opening}/${epoch === null || epoch === next.epoch ? "first" : epoch}`;
}

/** Why a file that has not opened is stuck, in plain words: its room refused, or shut before it synced. */
function stalledBy(refusal: Refusal | null, gone: number | null): Stalled | null {
  if (refusal?.at) {
    const there = `${refusal.at}${window.location.pathname}${window.location.search}`;
    return {
      why: "address",
      busy: false,
      words: (
        <>
          This file can&apos;t open from this address. Open the server at <a href={there}>{refusal.at}</a>.
        </>
      ),
    };
  }
  if (refusal) return { why: "refused", busy: true, words: "The server refused this file's live connection. Trying again." };
  const shut = gone === null ? undefined : GONE_WORDS[gone];
  return shut ? { why: "shut", busy: false, words: shut } : null;
}

/** The editor, or why it is not there yet. */
function EditorBody({ item, editor, session, refusal, synced, usable, readOnly, compact, setToolbar, onDownload }: BodyProps) {
  const { room, loaded, loadError } = session;
  const stalled = synced ? null : stalledBy(refusal, room.state?.gone ?? null);
  const earlyKey = useDocKey(room.opening, room.facts.epoch);
  // Before the editor's own effects, which may say it is usable in the same commit.
  useLayoutEffect(() => {
    if (synced) markOpen("synced", item.id);
  }, [synced, item.id]);
  if (loadError && !session.bytes) {
    return (
      <div className="dfr-message">
        <ErrorLine onRetry={session.retryLoad}>The file did not load. {errorText(loadError)}</ErrorLine>
      </div>
    );
  }
  // The file's first view until the editor can show the file, never a bare spinner.
  const first = <FirstView item={item} label={session.waitingForSeed && room.ready ? "Waiting for the file to open" : "Opening the file"} stalled={stalled} />;
  if (editor.opensEarly) {
    // An editor that opens early parses the file beside the room's sync, under the first view until it may join.
    if (!room.live || !session.bytes) return first;
    return (
      <EditorBoundary key={earlyKey} onDownload={onDownload}>
        <Suspense fallback={first}>
          <div className={cx("dfr-early", !synced && "dfr-early--waiting")}>
            <div className="dfr-early__editor">
              <EditorSlot
                component={editor.component}
                item={item}
                bytes={session.bytes}
                doc={room.live.doc}
                awareness={room.live.provider.awareness}
                synced={synced}
                seeder={synced && session.seeder}
                seeded={session.seeded}
                usable={usable}
                readOnly={readOnly}
                compact={compact}
                setApi={session.setApi}
                setToolbar={setToolbar}
                onChange={noChange}
              />
            </div>
            {synced ? null : first}
          </div>
        </Suspense>
      </EditorBoundary>
    );
  }
  if (!synced || !room.live || !loaded) return first;
  return (
    <EditorBoundary key={`${room.opening}/${room.facts.epoch}`} onDownload={onDownload}>
      <Suspense fallback={<FirstView item={item} label="Opening the file" />}>
        <EditorSlot
          component={editor.component}
          item={item}
          bytes={loaded}
          doc={room.live.doc}
          awareness={room.live.provider.awareness}
          seeder={session.seeder}
          seeded={session.seeded}
          usable={usable}
          readOnly={readOnly}
          compact={compact}
          setApi={session.setApi}
          setToolbar={setToolbar}
          onChange={noChange}
        />
      </Suspense>
    </EditorBoundary>
  );
}

export function EditorFrame({ item, editor, back, onItem }: FrameProps) {
  const { me } = useSession();
  const { can, phone, changed, personal } = useDrive();
  const { navigate } = useRouter();
  const toast = useToast();
  // The editor's code starts loading now, beside the room and the file's content (session.ts), not after them.
  useState(() => preloadOnce(editor, item.id));
  const canEdit = item.can_edit && can.write && editor.edits;
  const session = useFileSession({ item, me, canEdit, onItem, changed });
  const { room } = session;
  const refusal = useRefusal(item.id);
  const synced = session.mountable && room.live !== null && session.loaded !== null && room.facts.epoch !== null;
  const usable = useCallback(() => markOpen("usable", item.id), [item.id]);
  // For an editor that does not call `usable`: its first toolbar after the room synced.
  const open = useRef({ id: item.id, synced });
  useLayoutEffect(() => {
    open.current = { id: item.id, synced };
  });
  const people = usePresence(room.live?.provider.awareness ?? null, me.id);

  const [actions, setActions] = useState<readonly ToolbarAction[]>([]);
  // Editors hand over their actions on every selection; the bar renders again only when what it shows changed.
  const runs = useRef(new Map<string, () => void>());
  const shown = useRef("");
  const setToolbar = useCallback((next: readonly ToolbarAction[]) => {
    if (next.length && open.current.synced) markOpen("usable", open.current.id);
    runs.current = runsOf(next);
    const signature = toolSignature(next);
    if (signature === shown.current) return;
    shown.current = signature;
    setActions(routed(next, runs));
  }, []);
  const [comments, setComments] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [history, setHistory] = useState(false);
  const [leaving, setLeaving] = useState(false);

  /** Before Close, Download and Make a copy: the room's changes into the file, as far as they get. */
  const flush = async () => {
    if (canEdit && room.facts.dirty) await session.save(LEAVE_WAIT_MS);
  };

  const close = async () => {
    setLeaving(true);
    await flush();
    navigate(back.to);
  };

  const itemActions = useItemActions((next, kind) => {
    if (kind === "delete") navigate(back.to);
    else if (next && next.id !== item.id) navigate(paths.item(next.id), { replace: true });
    else if (next) onItem(next);
  });

  const makeCopy = async () => {
    await flush();
    try {
      const parentId = item.parent_id ?? personal?.root_id ?? null;
      const driveId = item.parent_id ? item.drive_id : (personal?.id ?? PERSONAL);
      if (!parentId) throw new Error("There is no folder to put the copy in.");
      const siblings = await driveApi.items(driveId, parentId).then(
        (page) => page.items.map((one) => one.name),
        () => [] as string[],
      );
      const made = await driveApi.copy(item.id, parentId, driveId, freeName(`Copy of ${item.name}`, siblings));
      changed();
      toast({ message: `Made ${made.name}`, tone: "ok" });
      navigate(paths.item(made.id));
    } catch (error) {
      if (isCode(error, "already_exists")) toast({ message: "A file with that name is already there", tone: "error" });
      else toast({ message: "The copy was not made", hint: errorText(error), tone: "error" });
    }
  };

  const get = async () => {
    await flush();
    try {
      await download(item);
    } catch (error) {
      toast({ message: "The download did not start", hint: errorText(error), tone: "error" });
    }
  };

  const saveVersion = async () => {
    const result = await session.save(30_000, true);
    if (result === "unready") toast({ message: "The file is still opening. Try again in a moment.", tone: "warn" });
    else if (result === "busy") toast({ message: "Still saving the version", tone: "warn" });
    else if (result?.saved) toast({ message: "Version saved", tone: "ok" });
  };

  const menu: MenuEntry[] = [
    // The file's own comments in OMZ, for every type; a document that keeps comments inside it has those on Comments.
    { label: "File comments", icon: "chat", onSelect: () => setComments(true) },
    { kind: "separator" },
    { label: "Download", icon: "download", onSelect: () => void get() },
    {
      label: "Version history",
      icon: "clock",
      onSelect: () => {
        setHistory(true);
        // The Current row shows the file as it is now, not as it was when the editor opened.
        void session.refresh();
      },
    },
  ];
  if (canEdit) menu.push({ label: "Save version now", icon: "check", onSelect: () => void saveVersion() });
  const changes: MenuEntry[] = [];
  if (item.can_edit && can.write) changes.push({ label: "Rename…", icon: "pencil", onSelect: () => itemActions.start("rename", item) });
  if (item.can_edit && item.can_delete && can.write) changes.push({ label: "Move…", icon: "folder", onSelect: () => itemActions.start("move", item) });
  if (can.write) changes.push({ label: "Make a copy", icon: "copy", onSelect: () => void makeCopy() });
  if (changes.length) menu.push({ kind: "separator" }, ...changes);
  if (item.can_delete && can.write) menu.push({ kind: "separator" }, { label: "Move to trash", icon: "trash", danger: true, onSelect: () => itemActions.start("delete", item) });
  menu.push({ kind: "separator" }, { label: "Close", icon: "close", onSelect: () => void close() });

  const readOnly = !canEdit || !!room.state?.readOnly;
  // An editor whose file keeps its own comments (a .docx) hands the frame its comments action: Comments opens those.
  const own = actions.find((action) => action.role === "comments");
  const tools = own ? actions.filter((action) => action !== own) : actions;
  const count = own ? /\((\d+)\)/.exec(own.label)?.[1] : undefined;
  return (
    <div className={cx("dfr", phone && "dfr--compact")} data-ready={session.api ? "true" : "false"} data-seeded={room.facts.seeded ? "true" : "false"}>
      <header className="dfr-bar">
        <div className="dfr-bar__file">
          <IconButton icon="arrowLeft" size="sm" label={`Close, back to ${back.label}`} onClick={() => void close()} disabled={leaving} />
          <FileIcon item={item} size={18} />
          <h2 className="dfr-name" title={item.name}>
            {item.name}
          </h2>
          {readOnly && room.ready ? <Badge>View</Badge> : null}
          {leaving ? <span className="dfr-status">Saving a version</span> : <RoomSavedWord live={room.live} canEdit={canEdit} refused={refusal !== null} />}
        </div>
        {!phone ? <EditorTools actions={tools} compact={false} label={`${editor.name} tools`} /> : <span className="dfr-bar__gap" />}
        <div className="dfr-bar__people">
          <Faces people={people} compact={phone} />
          {own ? (
            <span className="dfr-comments">
              <IconButton
                icon="chat"
                size="sm"
                label={own.label}
                aria-pressed={Boolean(own.active)}
                disabled={own.disabled}
                className={cx("dfr-tool", own.active && "dfr-tool--on")}
                onClick={() => {
                  setComments(false);
                  own.run?.();
                }}
              />
              {count ? (
                <span className="dfr-comments__count" aria-hidden="true">
                  {count}
                </span>
              ) : null}
            </span>
          ) : (
            <IconButton icon="chat" size="sm" label="Comments" aria-pressed={comments} className={cx("dfr-tool", comments && "dfr-tool--on")} onClick={() => setComments(!comments)} />
          )}
          {item.can_share && can.write ? (
            phone ? (
              <IconButton icon="people" size="sm" label="Share" onClick={() => setSharing(true)} />
            ) : (
              <Button size="sm" variant="primary" icon="people" onClick={() => setSharing(true)}>
                Share
              </Button>
            )
          ) : null}
          <Actions label={`File menu for ${item.name}`} title={item.name} entries={menu} />
        </div>
        {phone && tools.length ? <EditorTools actions={tools} compact label={`${editor.name} tools`} /> : null}
      </header>
      {session.kept ? (
        <p className="dfr-notice" role="status">
          <span>
            This file changed elsewhere. Your edits are in <Link to={paths.item(session.kept.id)}>{session.kept.name}</Link>.
          </span>
          <IconButton icon="close" size="sm" label="Dismiss" onClick={session.clearKept} />
        </p>
      ) : null}
      <div className="dfr-main">
        <section className="dfr-editor" aria-label={item.name}>
          <EditorBody item={item} editor={editor} session={session} refusal={refusal} synced={synced} usable={usable} readOnly={readOnly} compact={phone} setToolbar={setToolbar} onDownload={() => void get()} />
        </section>
        {comments && !phone ? (
          <aside className="dfr-side" aria-label="Comments">
            <div className="dfr-side__head">
              <h3>{own ? "File comments" : "Comments"}</h3>
              <IconButton icon="close" size="sm" label="Close comments" onClick={() => setComments(false)} />
            </div>
            <Comments item={item} />
          </aside>
        ) : null}
      </div>
      {phone ? (
        <Sheet open={comments} onClose={() => setComments(false)} title={own ? "File comments" : "Comments"}>
          <Comments item={item} />
        </Sheet>
      ) : null}
      {sharing ? <ShareDialog item={item} onClose={() => setSharing(false)} /> : null}
      {history ? (
        <DetailsDrawer
          item={item}
          tab="versions"
          onClose={() => setHistory(false)}
          onChanged={(restored) => {
            onItem(restored);
            changed();
          }}
        />
      ) : null}
      {itemActions.dialogs}
    </div>
  );
}
