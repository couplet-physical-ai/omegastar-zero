// The top of a page: its icon (picked from a small emoji grid with edit access) and title (edited in place), then
// one quiet meta line: owner, last update, verified, who else is here, and the room's state when it isn't live.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { formKey, useForm } from "../../../../ui";
import { pageTitle } from "../../rules";
import { withWords } from "../../host/connect";
import { sayError } from "../../data/codeWords";
import { BadgeCheck, CloudOff, Info, Lock, SmilePlus } from "lucide-react";
import { renamePage, updatePage } from "../../data/actions";
import type { LiveDoc } from "../../data/liveDoc";
import type { LiveState } from "../../data/live";
import { atLeast, type Page } from "../../data/types";
import { Ago, Avatar, personLabel, writerLabel } from "../../shell/ui";
import type { DocUser } from "../../shell/editorApi";
import { usePresence, type Present } from "./presence";
import { PresenceRow, whoOf, type CollabApi } from "./PresenceRow";
import { IconPicker } from "./actions/IconPicker";
import { CUT_WHY } from "../../data/codeWords";

export interface PageHeaderProps {
  page: Page;
  live: LiveDoc | null;
  state: LiveState | null;
  me: DocUser;
  /** One quiet line under the meta ("Docs is updating: this page is read-only for a few minutes"). */
  notice?: string;
  /** Gets the element the editor's toolbar renders into (DocEditor `toolbarSlot`): under the meta, sticky
   *  under the action row. Without it no slot is drawn. */
  toolbarSlotRef?(el: HTMLDivElement | null): void;
  /** The editor's code failed to load: the room says so instead of holding an empty band. */
  editorFailed?: boolean;
  /** Under the meta: why the room went read-only, and edits it never took (RoomLine). */
  roomLine?: ReactNode;
  /** The editor locked itself (content it cannot show): no toolbar is coming. */
  locked?: boolean;
  /** Jump to and follow others' carets (the live editor's API; null for static readers). */
  collab?: CollabApi | null;
  /** The awareness client this window follows (the editor's onFollowChange), and how the header starts or stops it. */
  following?: number | null;
  onFollow?(client: number | null): void;
}

export function PageHeader({ page, live, state, me, notice, toolbarSlotRef, editorFailed = false, roomLine, locked = false, collab = null, following = null, onFollow }: PageHeaderProps) {
  const slot = useToolbarSlot(toolbarSlotRef);
  // An editable editor always draws its toolbar here, so the room is held from the first paint and given back only
  // on a definite signal: read-only (Docs updating, the server's word) or the editor's code failing to load.
  const canEdit = atLeast(page.my_level, "edit");
  const reserve = canEdit && !notice && !locked && !state?.readOnly;
  const others = usePresence(live?.provider.awareness ?? null, me.id);
  const followed = following === null ? null : (others.find((p) => p.client === following) ?? null);
  return (
    <>
      <Head page={page} live={live} state={state} notice={notice} roomLine={roomLine} collab={collab} following={following} onFollow={onFollow} others={others} />
      {toolbarSlotRef && canEdit && !editorFailed && <div className={`dx-toolbar-slot${reserve ? " is-edit" : ""}`} ref={slot.ref} />}
      {canEdit && editorFailed && reserve && <EditorFailed />}
      {followed && <p className="dx-following" role="status">Following {whoOf(followed)} · Esc to stop</p>}
    </>
  );
}

/** In the toolbar's place when the editor's code didn't load: the page stays readable, editing needs a reload. */
function EditorFailed() {
  return (
    <p className="dx-toolbar-slot is-edit dx-editor-failed" role="status">
      <CloudOff size={14} aria-hidden />
      <span>Editing didn't load. The page is shown read-only.</span>
      <button type="button" className="btn ghost" onClick={() => location.reload()}>Reload</button>
    </p>
  );
}

/** Hands the slot to the page and watches whether the editor's toolbar is rendered into it. */
function useToolbarSlot(onSlot: PageHeaderProps["toolbarSlotRef"]) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [filled, setFilled] = useState(false);
  const report = useRef(onSlot);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  report.current = onSlot;
  const ref = useCallback((x: HTMLDivElement | null) => {
    setEl(x);
    report.current?.(x);
  }, []);
  useEffect(() => {
    if (!el) return;
    const check = () => setFilled(el.childElementCount > 0);
    check();
    const watch = new MutationObserver(check);
    watch.observe(el, { childList: true });
    return () => watch.disconnect();
  }, [el]);
  return { ref, filled };
}

type HeadProps = Omit<PageHeaderProps, "toolbarSlotRef" | "editorFailed" | "locked" | "me"> & { others: Present[] };

function Head({ page, live, state, notice, roomLine, collab = null, following = null, onFollow, others }: HeadProps) {
  return (
    <header className="dx-head">
      <PageIcon page={page} />
      <TitleField page={page} />
      {page.cut && <CutLine />}
      <div className="dx-meta">
        {page.owner && (
          <span className="dx-meta-item" title={page.owner.email}>
            <Avatar person={page.owner} size={18} />
            <span>{personLabel(page.owner)}</span>
          </span>
        )}
        <span className="dx-meta-item">
          Updated <Ago ts={page.edited_at} />
          {page.updated_by_agent && !page.updated_by ? <> by {writerLabel(null, page.updated_by_agent)}</> : page.updated_by && page.updated_by.id !== page.owner?.id && <> by {personLabel(page.updated_by)}</>}
        </span>
        {page.verified && (
          <span className="dx-meta-item dx-verified" title={`Verified by ${personLabel(page.verified.by)}`}>
            <BadgeCheck size={14} aria-hidden /> Verified <Ago ts={page.verified.at} />
          </span>
        )}
        {(page.restricted || page.inherited_restriction) && (
          <span className="dx-meta-item" title={page.inherited_restriction ? `Restricted by ${page.inherited_restriction.title}` : "Only some people can see this page"}>
            <Lock size={13} aria-hidden /> Restricted
          </span>
        )}
        <LiveWord state={state} level={page.my_level} />
        {live?.keptSent() && <span className="dx-meta-item">Changes kept on this computer were sent</span>}
        <PresenceRow others={others} api={collab} following={following} onFollow={(c) => onFollow?.(c)} />
      </div>
      {notice && (
        <p className="dx-notice" role="status">
          <Info size={14} aria-hidden /> {notice}
        </p>
      )}
      {roomLine}
    </header>
  );
}

/** The page's emoji; with edit access a click (or "Add icon" on hover) opens the picker. */
function PageIcon({ page }: { page: Page }) {
  const [picking, setPicking] = useState(false);
  const [failed, setFailed] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  if (!atLeast(page.my_level, "edit")) return page.icon ? <div className="dx-head-icon" aria-hidden>{page.icon}</div> : null;
  const set = (icon: string) => {
    setPicking(false);
    setFailed(false);
    btn.current?.focus();
    if (icon !== (page.icon ?? "")) void updatePage(page.space_key, page.id, { icon }).catch(() => setFailed(true));
  };
  const close = () => {
    setPicking(false);
    btn.current?.focus();
  };
  return (
    <div className={`dx-head-iconbox${page.icon ? "" : " is-empty"}`}>
      {page.icon ? (
        <button ref={btn} type="button" className="dx-head-icon dx-head-icon-btn" aria-label="Change icon" aria-haspopup="dialog" aria-expanded={picking} title="Change icon" onClick={() => setPicking(!picking)}>
          {page.icon}
        </button>
      ) : (
        <button ref={btn} type="button" className="btn ghost dx-add-icon" aria-haspopup="dialog" aria-expanded={picking} onClick={() => setPicking(!picking)}>
          <SmilePlus size={14} aria-hidden /> Add icon
        </button>
      )}
      {picking && <IconPicker value={page.icon} onPick={set} onRemove={() => set("")} onClose={close} />}
      {failed && <span className="dx-icon-failed" role="status">Couldn't change the icon. Try again.</span>}
    </div>
  );
}

/** A page over the server's read limits (Page.cut): said once under the title, before anything is refused. */
function CutLine() {
  return <p className="dx-cut-line">{CUT_WHY}: it can't be copied, versioned, restored or made into a template, and exports stop where the readable part ends.</p>;
}

/** Only what's worth saying: offline (edits kept here), read-only, or the page gone. */
const SAVING_WORD = { pending: "Saving", saved: "Saved", behind: "Not saved, reconnecting", lost: "Not saved", unknown: "Not confirmed" } as const;

export type RoomWord = "level" | "gone" | "busy" | "notSaved" | "saving" | "offline";

/** Which word the meta row says, first match wins: what needs the person to act (their level, a shut room, too many
 *  tabs) before "Not saved", which holds through a retry's drops; then the save word; then plain offline. */
export function roomWord(state: LiveState | null, level: Page["my_level"]): RoomWord {
  if (!atLeast(level, "edit")) return "level";
  if (state?.status === "gone") return "gone";
  if (state?.busy) return "busy";
  if (state?.refused !== undefined) return "notSaved";
  if (state?.readOnly) return "level";
  if (state?.saving === "behind" || state?.saving === "lost") return "notSaved";
  return !state || state.status === "live" || state.status === "connecting" ? "saving" : "offline";
}

function LiveWord({ state, level }: { state: LiveState | null; level: Page["my_level"] }) {
  const word = roomWord(state, level);
  if (word === "level") return <span className="dx-meta-item">{level === "comment" ? "You can comment" : "View only"}</span>;
  if (word === "gone") return null;
  if (word === "busy") return <TooManyTabs unsent={!!state?.unsent} />;
  if (word === "notSaved" || word === "saving") return <SavingWord state={state} />;
  return (
    <span className="dx-meta-item dx-offline" title="Your edits are kept on this computer and sync when the connection is back.">
      <CloudOff size={13} aria-hidden /> Offline{state?.unsent ? ", edits saved here" : ""}
    </span>
  );
}

const TOO_MANY_TIP = "This page is open in 16 of your tabs or windows, the most Omega Star keeps live at once. Close one and this tab connects again by itself; edits made here are kept until then.";

/** The 17th tab of one person on a page (4429): why it isn't live, and that it comes back on its own. */
function TooManyTabs({ unsent }: { unsent: boolean }) {
  return (
    <span className="dx-meta-item dx-offline" role="status" title={TOO_MANY_TIP}>
      <CloudOff size={13} aria-hidden /> Open in too many tabs{unsent ? ", edits kept here" : ""}
    </span>
  );
}

const NOT_SAVED_TIP = "The server hasn't stored your latest edits. Omega Star keeps sending them; they're kept on this computer meanwhile.";
const UNCONFIRMED_TIP = "This Omega Star server doesn't confirm what it stores, so Docs can't say your edits are saved. They're kept on this computer.";
const NO_NETWORK_TIP = "No connection; kept on this computer. They're sent when the connection is back.";
/** The browser itself says there is no network (the word stays "Not saved"; only the hover says why). */
const noNetwork = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** Saved only once the room confirmed it (data/saved.ts), never because a socket is open. */
function SavingWord({ state }: { state: LiveState | null }) {
  const s = state?.saving;
  if (!s) return null;
  const bad = s === "behind" || s === "lost";
  const tip = bad ? (noNetwork() ? NO_NETWORK_TIP : NOT_SAVED_TIP) : s === "unknown" ? UNCONFIRMED_TIP : undefined;
  return (
    <span className={`dx-meta-item${bad ? " dx-offline" : ""}`} role="status" title={tip}>
      {bad && <CloudOff size={13} aria-hidden />} {SAVING_WORD[s]}
    </span>
  );
}

function TitleField({ page }: { page: Page }) {
  if (!atLeast(page.my_level, "edit")) return <h1 className="dx-title">{page.title || "Untitled"}</h1>;
  return <EditTitle page={page} />;
}

/** The title, edited in place: saved on Enter or leaving it. A refused rename keeps what was typed, with why under it. */
function EditTitle({ page }: { page: Page }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const focused = useRef(false);
  const form = useForm({
    formKey: formKey("docs", "title", page.id),
    initial: { title: page.title },
    rules: { title: pageTitle },
    serverCodes: { docs_text_too_long: "title" },
    onSubmit: async ({ title }: { title: string }) => {
      try {
        return await renamePage(page.space_key, page.id, title.trim());
      } catch (e) {
        throw withWords(e, sayError(e, "The title wasn't saved. Try again."));
      }
    },
    onSuccess: (saved) => form.reset({ title: saved.title }),
  });
  const title = form.field("title");
  const draft = title.value;
  // A rename from elsewhere shows, unless this one is being typed or sent.
  const seen = useRef(page.title);
  useEffect(() => {
    if (seen.current === page.title) return;
    seen.current = page.title;
    if (!focused.current && !form.submitting && !form.errors.title && !form.message) form.reset({ title: page.title });
  });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  useEffect(() => fit(ref.current), [draft]);
  useRefit(ref, true);
  const save = () => {
    if (draft.trim() === page.title || form.submitting) return;
    void form.submit();
  };
  const key = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      save();
      // Into the body (the live editor's content root; never the static copy).
      document.querySelector<HTMLElement>(".dx-page .os-doc-body[contenteditable='true']")?.focus();
    }
    if (e.key === "Escape") {
      form.reset({ title: page.title });
      e.currentTarget.blur();
    }
  };
  const error = title.error ?? form.message;
  return (
    <>
      <textarea
        ref={ref}
        id={title.id}
        name={title.name}
        className="dx-title dx-title-edit"
        value={draft}
        rows={1}
        placeholder="Untitled"
        aria-label="Page title"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${title.id}-error` : undefined}
        spellCheck
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          save();
        }}
        onChange={(e) => title.onChange(e.target.value.replace(/\n/g, " "))}
        onKeyDown={key}
      />
      {error && (
        <p className="dx-title-error ui-field__error" id={`${title.id}-error`} role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** The title's height follows its width: a first measure taken while the column was narrower (or before the web
 *  font) left a two-line box under a one-line title. Width changes and the font arriving fit it again. */
function useRefit(ref: RefObject<HTMLTextAreaElement | null>, on: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    let width = el.clientWidth;
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => el.clientWidth !== width && ((width = el.clientWidth), fit(el)));
    ro?.observe(el);
    void document.fonts?.ready.then(() => fit(el));
    return () => ro?.disconnect();
  }, [ref, on]);
}

function fit(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
