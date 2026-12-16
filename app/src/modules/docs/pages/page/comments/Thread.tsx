// One thread: its quote (inline threads), the root and its replies, reactions, and a reply box that stays one
// quiet line until focused. Resolve/Reopen for commenters; Edit for authors; Delete for authors and page admins.

import { memo, useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { AlertCircle, Check, MoreHorizontal, RotateCcw, SmilePlus } from "lucide-react";
import { formKey } from "../../../../../ui";
import { IconButton, MenuButton, when, type MenuItemDef } from "../../../host/human";
import { Ago, personLabel, WriterMark, writerLabel } from "../../../shell/ui";
import { CommentBody, resolvedName } from "./CommentBody";
import { bodyToDraft } from "./body";
import { Composer, type ComposerDraft } from "./Composer";
import { cx, useCommentsCtx } from "./ctx";
import { deleteComment, editComment, errorWords, postComment, setResolved, toggleReaction, type Row } from "./model";
import { ReactionPicker, Reactions } from "./Reactions";
import { usePageUi } from "./store";

/** Clicks on these do their own thing; anywhere else in a thread picks it. */
const INTERACTIVE = "button, a, textarea, input, [role='menu'], [role='listbox'], .h-confirm";

export const Thread = memo(function Thread({ t, active }: { t: Row; active: boolean }) {
  const ctx = useCommentsCtx();
  const ref = useCallback((el: HTMLElement | null) => ctx.register(t.thread_id, el), [ctx, t.thread_id]);
  const pick = (e: MouseEvent) => {
    if (!(e.target as HTMLElement).closest(INTERACTIVE)) ctx.activate(t.thread_id);
  };
  // Described by its first comment as drawn (mention names resolved), never body_text (stored labels can say anyone).
  const first = t.deleted ? ": a deleted comment" : "";
  return (
    <article
      ref={ref}
      tabIndex={-1}
      className={cx("cm-thread", active && "active", !!t.resolved && "resolved")}
      data-thread={t.thread_id}
      aria-label={`${t.kind === "inline" ? "Comment on text" : "Comment"} by ${writerLabel(t.author, t.author ? null : t.agent)}${first}`}
      aria-describedby={t.deleted ? undefined : `cmb-${t.id}`}
      aria-current={active || undefined}
      onClick={pick}
    >
      {t.kind === "inline" && <Quote t={t} pageId={ctx.pageId} onPick={() => ctx.activate(t.thread_id)} />}
      {t.resolved && <ResolvedLine t={t} />}
      <Item c={t} root={t} />
      {(t.replies ?? []).map((r) => <Item key={r.id} c={r} root={t} />)}
      {ctx.canComment && !t.resolved && !t.pending && (
        <Composer
          draftKey={formKey("docs", "comment", ctx.pageId, "reply", t.thread_id)}
          collapsed
          className="cm-reply"
          label={`Reply to ${writerLabel(t.author, t.author ? null : t.agent)}`}
          placeholder="Reply…"
          submitLabel="Reply"
          onSubmit={(d) => postComment(ctx.pageId, { kind: t.kind, body: d.body, text: d.text, parent: t }, ctx.me)}
        />
      )}
    </article>
  );
});

function Quote({ t, pageId, onPick }: { t: Row; pageId: string; onPick(): void }) {
  if (usePageUi(pageId).orphans.has(t.thread_id)) return <p className="cm-orphan">The text this was about was removed</p>;
  return (
    <button type="button" className="cm-quote" title="Show in the page" onClick={onPick}>
      {t.anchor?.quote || "Selected text"}
    </button>
  );
}

function ResolvedLine({ t }: { t: Row }) {
  return (
    <p className="cm-resolved-line">
      <Check size={13} aria-hidden className="cm-ok" />
      <span className="cm-ok">Resolved</span>
      {t.resolved?.by && <span>by {personLabel(t.resolved.by)}</span>}
      <Ago ts={t.resolved?.at} />
    </p>
  );
}

/** One comment: who, when, the body (or its editor), reactions, and what you may do with it. */
const Item = memo(function Item({ c, root }: { c: Row; root: Row }) {
  const ctx = useCommentsCtx();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [picking, setPicking] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isRoot = c.id === root.id;
  const mine = !!ctx.me && c.author?.id === ctx.me.id;
  const settled = !c.pending && !c.deleted;
  const run = (p: Promise<unknown>) => {
    setErr(null);
    p.catch((e) => setErr(errorWords(e)));
  };
  const react = (emoji: string) => run(toggleReaction(ctx.pageId, c, emoji));
  const save = async (d: ComposerDraft) => {
    await editComment(ctx.pageId, c.id, d.body, d.text);
    setEditing(false);
  };
  const menu: MenuItemDef[] = [
    ...(mine ? [{ key: "edit", label: "Edit", onSelect: () => setEditing(true) }] : []),
    ...(mine || ctx.isAdmin ? [{ key: "delete", label: "Delete", danger: true, onSelect: () => setConfirming(true) }] : []),
  ];
  return (
    <div className={cx("cm-item", !isRoot && "reply", c.pending && "pending")} data-comment={c.id}>
      <div className="cm-meta">
        <WriterMark person={c.author} agent={c.agent} size={isRoot ? 24 : 20} />
        <Who c={c} />
        {settled && ctx.canComment && (
          <span className="cm-acts">
            <IconButton icon={SmilePlus} label="Add a reaction" size={14} onClick={() => setPicking((x) => !x)} pressed={picking} />
            {isRoot && <ResolveButton t={root} onRun={run} />}
            {menu.length > 0 && <MenuButton label="More actions" button={<MoreHorizontal size={15} aria-hidden />} buttonClass="btn ghost icon" align="end" items={menu} />}
          </span>
        )}
        {picking && <ReactionPicker onPick={(e) => (setPicking(false), react(e))} onClose={() => setPicking(false)} />}
      </div>
      {editing ? <EditBox c={c} pageId={ctx.pageId} onSave={save} onCancel={() => setEditing(false)} /> : c.deleted ? <p className="cm-deleted">This comment was deleted</p> : <CommentBody body={c.body} text={c.body_text} id={`cmb-${c.id}`} />}
      {!c.deleted && c.reactions.length > 0 && <Reactions list={c.reactions} canReact={ctx.canComment && !c.pending} onToggle={react} />}
      {confirming && <ConfirmDelete onYes={() => (setConfirming(false), run(deleteComment(ctx.pageId, c.id)))} onNo={() => setConfirming(false)} />}
      {err && (
        <p className="cm-error" role="alert">
          <AlertCircle size={13} aria-hidden />
          <span>{err}</span>
        </p>
      )}
    </div>
  );
});

function Who({ c }: { c: Row }) {
  return (
    <span className="cm-who">
      <span className="cm-name" title={writerLabel(c.author, c.author ? null : c.agent)}>{writerLabel(c.author, c.author ? null : c.agent)}</span>
      <span className="cm-when">
        {c.pending ? <span>Sending…</span> : <Ago ts={c.created_at} />}
        {c.agent && c.author && <span className="cm-via">via {c.agent.name}</span>}
        {c.edited_at && !c.deleted && <span className="cm-edited" title={`Edited ${when(c.edited_at).abs}`}>edited</span>}
      </span>
    </span>
  );
}

function ResolveButton({ t, onRun }: { t: Row; onRun(p: Promise<unknown>): void }) {
  const ctx = useCommentsCtx();
  const on = !t.resolved;
  return <IconButton icon={on ? Check : RotateCcw} label={on ? "Resolve" : "Reopen"} size={14} onClick={() => onRun(setResolved(ctx.pageId, t, on, ctx.me))} />;
}

function EditBox({ c, pageId, onSave, onCancel }: { c: Row; pageId: string; onSave(d: ComposerDraft): Promise<void>; onCancel(): void }) {
  const [draft] = useState(() => bodyToDraft(c.body, c.body_text, resolvedName));
  return (
    <Composer
      draftKey={formKey("docs", "comment", pageId, "edit", c.id)}
      autoFocus
      clearOnSend={false}
      label="Edit comment"
      placeholder="Write a comment…"
      submitLabel="Save"
      initialText={draft.text}
      initialMentions={draft.mentions}
      onSubmit={onSave}
      onCancel={onCancel}
    />
  );
}

/** "Delete this comment?" in place: focus on Delete, Escape or Cancel keeps it. */
function ConfirmDelete({ onYes, onNo }: { onYes(): void; onNo(): void }) {
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => yes.current?.focus(), []);
  return (
    <span className="h-confirm cm-confirm" role="group" aria-label="Delete this comment?" onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), e.stopPropagation(), onNo())}>
      <span className="h-confirm-q">Delete this comment?</span>
      <button ref={yes} type="button" className="btn danger solid" onClick={onYes}>Delete</button>
      <button type="button" className="btn ghost" onClick={onNo}>Cancel</button>
    </span>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
