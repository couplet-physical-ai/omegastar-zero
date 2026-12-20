import { memo, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";

import { type FieldBinding, FieldError, FormStatus, formKey, useForm, useToast } from "../../ui";
import { QUICK, emojiChar } from "./emoji";
import { EmojiPicker } from "./EmojiPicker";
import { RenderedHtml } from "./Rendered";
import { parseNarrowHash, type View } from "./narrow";
import type { EditPolicy } from "./reducer";
import { ActionSheet, Avatar, EmojiGlyph, Icon, type SheetAction, enterSends, formatTime, useLongPress, useReturnAddsLine } from "./parts";
import { editRules } from "./rules";
import { avatarUrl, sanitizeHtml, type RewriteOptions } from "./sanitize";
import type { Message, Reaction, User } from "./zulip";

export interface MessageActions {
  react(message: Message, emojiName: string): void;
  openThread(streamId: number, topic: string): void;
  edit(id: number, content: string): Promise<void>;
  rawContent(id: number): Promise<string>;
  askDelete(message: Message): void;
  showProfile(userId: number, anchor: DOMRect): void;
  navigate(view: View, topic?: string): void;
}

interface Props {
  message: Message;
  grouped: boolean;
  me: number;
  users: Record<number, User>;
  realmEmoji: Record<string, string>;
  rewrite: RewriteOptions;
  inThread: boolean;
  actions: MessageActions;
  /** The realm's edit rules; leave it out when anything may be edited. */
  editPolicy?: EditPolicy;
}

interface ReactionGroup {
  name: string;
  code: string;
  type: string;
  users: number[];
}

/** The words of a rendered message, line breaks kept, for Copy text. */
export function messageText(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${sanitizeHtml(html)}</body>`, "text/html");
  return (doc.body.textContent ?? "").trim();
}

/** True while a message sent at `sentSeconds` is inside the realm's edit window; a null, missing or 0 limit means no limit. */
export function canEditByTime(sentSeconds: number, nowSeconds: number, limitSeconds: number | null | undefined): boolean {
  if (limitSeconds === null || limitSeconds === undefined || limitSeconds <= 0) return true;
  return nowSeconds - sentSeconds <= limitSeconds;
}

/** True when the realm still lets the sender edit this message's text. */
export function canEditMessage(message: Message, nowSeconds: number, policy: EditPolicy | undefined): boolean {
  if (!policy) return true;
  return policy.allowed && canEditByTime(message.timestamp, nowSeconds, policy.limitSeconds);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Reactions offered first in a phone's message actions. */
const SHEET_REACTIONS = QUICK.slice(0, 6);

export function groupReactions(reactions: Reaction[]): ReactionGroup[] {
  const groups: ReactionGroup[] = [];
  for (const r of reactions) {
    const g = groups.find((x) => x.name === r.emoji_name);
    if (g) g.users.push(r.user_id);
    else groups.push({ name: r.emoji_name, code: r.emoji_code, type: r.reaction_type, users: [r.user_id] });
  }
  return groups;
}

function MessageItemImpl({ message, grouped, me, users, realmEmoji, rewrite, inThread, actions, editPolicy }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const [picker, setPicker] = useState<DOMRect | null>(null);
  const [sheet, setSheet] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const hold = useLongPress(() => setSheet(true));
  const row = useRef<HTMLDivElement>(null);
  const html = useMemo(() => sanitizeHtml(message.content, rewrite), [message.content, rewrite]);
  const sender = users[message.sender_id];
  const name = sender?.full_name || message.sender_full_name;
  const avatar = avatarUrl(sender?.avatar_url ?? message.avatar_url, rewrite);
  const mine = message.sender_id === me;
  const editable = mine && canEditMessage(message, nowSeconds(), editPolicy);

  const onBodyClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const mention = target.closest<HTMLElement>(".user-mention[data-user-id]");
    if (mention) {
      const id = Number(mention.dataset.userId);
      if (Number.isFinite(id)) actions.showProfile(id, mention.getBoundingClientRect());
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a[href^='#narrow']");
    if (link) {
      event.preventDefault();
      const parsed = parseNarrowHash(link.getAttribute("href") ?? "");
      if (parsed) {
        if (parsed.view.kind === "dm") {
          const ids = parsed.view.userIds.filter((id) => id !== me);
          actions.navigate({ kind: "dm", userIds: ids.length ? ids : [me] });
        } else actions.navigate(parsed.view, parsed.topic);
      }
    }
  };

  const startEdit = async () => {
    setError("");
    if (!canEditMessage(message, nowSeconds(), editPolicy)) {
      setError("The time limit for editing this message has passed.");
      return;
    }
    try {
      setEditing(await actions.rawContent(message.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const profile = (event: MouseEvent<HTMLElement>) => actions.showProfile(message.sender_id, event.currentTarget.getBoundingClientRect());
  const reactionGroups = groupReactions(message.reactions);

  const sheetActions: SheetAction[] = [
    { label: "Add reaction", icon: "smile", onSelect: () => setPicker(row.current?.getBoundingClientRect() ?? new DOMRect()) },
    ...(!inThread && message.type === "stream" && message.stream_id !== undefined
      ? [{ label: "Reply in thread", icon: "thread", onSelect: () => actions.openThread(message.stream_id ?? 0, message.subject) }]
      : []),
    {
      label: "Copy text",
      icon: "copy",
      onSelect: () =>
        void navigator.clipboard.writeText(messageText(message.content)).then(
          () => toast({ message: "Copied", tone: "ok" }),
          () => toast({ message: "Could not copy the text", tone: "error" }),
        ),
    },
    ...(mine
      ? [
          ...(editable ? [{ label: "Edit message", icon: "edit", onSelect: () => void startEdit() }] : []),
          { label: "Delete message", icon: "trash", onSelect: () => actions.askDelete(message), danger: true },
        ]
      : []),
  ];

  return (
    <>
      <div className={`chat-msg${grouped ? " grouped" : ""}${picker || sheet ? " active" : ""}`} data-message-id={message.id} ref={row} {...(editing === null ? hold : {})}>
        <div className="chat-msg-gutter">
          {grouped ? (
            <span className="chat-msg-hovertime">{formatTime(message.timestamp)}</span>
          ) : (
            <button type="button" className="chat-plain" onClick={profile}>
              <span className="ui-visually-hidden">Profile of {name}</span>
              <span aria-hidden="true">
                <Avatar name={name} url={avatar} size={36} />
              </span>
            </button>
          )}
        </div>
        <div className="chat-msg-main">
          {grouped ? null : (
            <div className="chat-msg-head">
              <button type="button" className="chat-plain chat-msg-name" onClick={profile}>
                {name}
              </button>
              <time className="chat-msg-time" dateTime={new Date(message.timestamp * 1000).toISOString()}>
                {formatTime(message.timestamp)}
              </time>
            </div>
          )}
          {editing !== null ? (
            <EditMessage id={message.id} initial={editing} onSave={(content) => actions.edit(message.id, content)} onDone={() => setEditing(null)} />
          ) : (
            <RenderedHtml html={html} onClick={onBodyClick} />
          )}
          {message.last_edit_timestamp && editing === null ? <span className="chat-msg-edited">(edited)</span> : null}
          {error ? <p className="chat-error-text">{error}</p> : null}
          {reactionGroups.length ? (
            <div className="chat-reactions">
              {reactionGroups.map((g) => {
                const reacted = g.users.includes(me);
                const who = g.users.map((id) => (id === me ? "You" : (users[id]?.full_name ?? "Someone"))).join(", ");
                return (
                  <button
                    type="button"
                    key={g.name}
                    className={`chat-reaction${reacted ? " mine" : ""}`}
                    aria-pressed={reacted}
                    title={`${who} reacted with :${g.name}:`}
                    onClick={() => actions.react(message, g.name)}
                  >
                    <EmojiGlyph code={g.type === "unicode_emoji" ? g.code : undefined} name={g.name} realmUrl={g.type === "realm_emoji" ? realmEmoji[g.name] : undefined} />
                    <span>{g.users.length}</span>
                  </button>
                );
              })}
              <button type="button" className="chat-reaction add" onClick={(e) => setPicker(e.currentTarget.getBoundingClientRect())} aria-label="Add reaction">
                <Icon name="smile" size={14} />
              </button>
            </div>
          ) : null}
        </div>
        <div className="chat-msg-tools" role="toolbar" aria-label="Message actions">
          <button type="button" className="chat-icon-btn" title="Add reaction" aria-label="Add reaction" onClick={(e) => setPicker(e.currentTarget.getBoundingClientRect())}>
            <Icon name="smile" />
          </button>
          {!inThread && message.type === "stream" && message.stream_id !== undefined ? (
            <button
              type="button"
              className="chat-icon-btn"
              title="Reply in thread"
              aria-label="Reply in thread"
              onClick={() => actions.openThread(message.stream_id ?? 0, message.subject)}
            >
              <Icon name="thread" />
            </button>
          ) : null}
          {mine ? (
            <>
              {editable ? (
                <button type="button" className="chat-icon-btn" title="Edit" aria-label="Edit message" onClick={() => void startEdit()}>
                  <Icon name="edit" />
                </button>
              ) : null}
              <button type="button" className="chat-icon-btn" title="Delete" aria-label="Delete message" onClick={() => actions.askDelete(message)}>
                <Icon name="trash" />
              </button>
            </>
          ) : null}
        </div>
      </div>
      {picker ? (
        <EmojiPicker
          anchor={picker}
          realmEmoji={realmEmoji}
          onClose={() => setPicker(null)}
          onPick={(e) => {
            setPicker(null);
            actions.react(message, e);
          }}
        />
      ) : null}
      {sheet ? (
        <ActionSheet title={mine ? "Your message" : `Message from ${name}`} actions={sheetActions} onClose={() => setSheet(false)}>
          <div className="chat-sheet-reactions" role="group" aria-label="React">
            {SHEET_REACTIONS.map((e) => {
              const reacted = message.reactions.some((r) => r.emoji_name === e.name && r.user_id === me);
              return (
                <button
                  type="button"
                  key={e.name}
                  className={`chat-sheet-reaction${reacted ? " mine" : ""}`}
                  aria-label={`React with :${e.name}:`}
                  aria-pressed={reacted}
                  onClick={() => {
                    setSheet(false);
                    actions.react(message, e.name);
                  }}
                >
                  {emojiChar(e.code)}
                </button>
              );
            })}
          </div>
        </ActionSheet>
      ) : null}
    </>
  );
}

/** The message's text in a small form; the unsaved edit is a draft per message until it is saved or cancelled. */
function EditMessage({ id, initial, onSave, onDone }: { id: number; initial: string; onSave(content: string): Promise<void>; onDone(): void }) {
  const form = useForm({
    formKey: formKey("chat", "edit", id),
    initial: { content: initial },
    rules: editRules,
    onSubmit: (values: { content: string }) => onSave(values.content),
    onSuccess: onDone,
  });
  const content = form.input("content");
  const cancel = () => {
    form.discard();
    onDone();
  };
  const returnAddsLine = useReturnAddsLine();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") cancel();
    if (enterSends(event, returnAddsLine)) {
      event.preventDefault();
      void form.submit();
    }
  };
  return (
    <form {...form.formProps} className="chat-msg-edit">
      <FormStatus form={form} summary="never" />
      <textarea
        {...content}
        autoFocus
        rows={Math.min(10, form.values.content.split("\n").length + 1)}
        onKeyDown={onKeyDown}
        enterKeyHint={returnAddsLine ? "enter" : "done"}
        aria-label="Edit message"
      />
      {form.errors.content ? (
        <p className="chat-error-text">
          <FieldError field={form.field("content") as FieldBinding} />
        </p>
      ) : null}
      <div className="chat-msg-edit-actions">
        <button type="button" className="ui-btn" onClick={cancel} disabled={form.submitting}>
          Cancel
        </button>
        <button type="submit" className="ui-btn ui-btn--primary" disabled={form.submitting}>
          Save
        </button>
      </div>
    </form>
  );
}

export const MessageItem = memo(MessageItemImpl);
