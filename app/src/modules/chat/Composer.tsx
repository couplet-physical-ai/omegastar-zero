import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { type FieldBinding, FieldError, FormStatus, formKey, useForm } from "../../ui";
import { type Trigger, applyCompletion, findTrigger, matchUsers, mentionMarkup, uploadMarkdown, wrapSelection } from "./autocomplete";
import { EmojiPicker } from "./EmojiPicker";
import { type EmojiCatalog, type EmojiEntry, emojiChar, loadCatalog, searchEmoji } from "./emoji";
import { Avatar, Icon, enterSends, useReturnAddsLine } from "./parts";
import { type ComposeValues, composeRules } from "./rules";
import { avatarUrl, type RewriteOptions } from "./sanitize";
import type { SendTarget } from "./useChat";
import type { User } from "./zulip";

interface Props {
  /** Draft key: drafts are kept per conversation. */
  draftKey: string;
  placeholder: string;
  /** Channel composers ask for a topic; thread and DM composers have a fixed target. */
  topicField?: { streamId: number; initial: string };
  target: SendTarget | null;
  users: User[];
  me: number;
  realmEmoji: Record<string, string>;
  rewrite: RewriteOptions;
  typingText: string;
  onSend(target: SendTarget, content: string): Promise<void>;
  onTyping(target: SendTarget, op: "start" | "stop"): void;
  onUpload(file: File): Promise<string>;
}

type Option = { key: string; label: string; detail?: string; insert: string; user?: User; emoji?: EmojiEntry };

export function Composer(props: Props) {
  const { draftKey, topicField } = props;
  const targetOf = (values: ComposeValues): SendTarget | null =>
    topicField !== undefined ? { kind: "channel", streamId: topicField.streamId, topic: values.topic.trim() } : props.target;
  // The unsent text is a draft per conversation, so a failed send, a reload or coming back keeps it.
  const form = useForm({
    formKey: formKey("chat", "compose", draftKey),
    initial: { content: "", topic: topicField?.initial ?? "" } as ComposeValues,
    rules: composeRules,
    onSubmit: async (values: ComposeValues) => {
      const to = targetOf(values);
      if (to) await props.onSend(to, values.content.trim());
    },
    onSuccess: (_sent, values) => {
      form.reset({ content: "", topic: values.topic });
      setTrigger(null);
      const to = targetOf(values);
      if (to) props.onTyping(to, "stop");
    },
  });
  const text = form.values.content;
  const contentInput = form.input("content");
  const topicInput = form.input("topic");
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [selected, setSelected] = useState(0);
  const [picker, setPicker] = useState(false);
  // Phones and touch screens keep the formatting buttons behind one button, so the rest can be 44 px wide.
  const [formatting, setFormatting] = useState(false);
  const returnAddsLine = useReturnAddsLine();
  const [uploads, setUploads] = useState(0);
  const [catalog, setCatalog] = useState<EmojiCatalog | null>(null);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void loadCatalog().then(setCatalog);
  }, []);

  const target = targetOf(form.values);

  const options = useMemo<Option[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === "mention") {
      return matchUsers(props.users, trigger.query, props.me).map((u) => ({
        key: `u${u.user_id}`,
        label: u.full_name,
        detail: u.user_id === props.me ? "you" : undefined,
        insert: mentionMarkup(u, props.users),
        user: u,
      }));
    }
    const all = catalog ? catalog.categories.flatMap((c) => c.emoji) : [];
    const realm = Object.keys(props.realmEmoji)
      .filter((n) => n.startsWith(trigger.query.toLowerCase()))
      .map((n) => ({ key: `r${n}`, label: `:${n}:`, insert: `:${n}: ` }));
    return [
      ...realm,
      ...searchEmoji(all, trigger.query, 8).map((e) => ({ key: e.code, label: `:${e.name}:`, insert: `:${e.name}: `, emoji: e })),
    ].slice(0, 8);
  }, [trigger, props.users, props.me, props.realmEmoji, catalog]);

  const update = (next: string, caret?: number) => {
    form.set("content", next);
    const pos = caret ?? ref.current?.selectionStart ?? next.length;
    setTrigger(findTrigger(next, pos));
    setSelected(0);
    if (target && next.trim()) props.onTyping(target, "start");
    if (target && !next.trim()) props.onTyping(target, "stop");
  };

  const pendingCaret = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (!caret || !ref.current) return;
    pendingCaret.current = null;
    ref.current.focus();
    ref.current.setSelectionRange(caret[0], caret[1]);
  });
  const setCaret = (pos: number, end = pos) => {
    pendingCaret.current = [pos, end];
  };

  const complete = (option: Option) => {
    if (!trigger) return;
    const caret = ref.current?.selectionStart ?? text.length;
    const next = applyCompletion(text, caret, trigger, option.insert);
    update(next.text, next.caret);
    setTrigger(null);
    setCaret(next.caret);
  };

  const insertAtCaret = (insert: string) => {
    const el = ref.current;
    const current = el?.value ?? text;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const pad = start > 0 && !/\s$/.test(current.slice(0, start)) ? " " : "";
    const next = `${current.slice(0, start)}${pad}${insert}${current.slice(end)}`;
    update(next, start + pad.length + insert.length);
    setCaret(start + pad.length + insert.length);
  };

  const wrap = (before: string, after?: string, placeholder?: string) => {
    const el = ref.current;
    const r = wrapSelection(text, el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length, before, after, placeholder);
    update(r.text);
    setCaret(r.start, r.end);
  };

  const send = async () => {
    if (!text.trim() || !target || form.submitting || uploads > 0) return;
    await form.submit();
    ref.current?.focus();
  };

  const uploadFiles = async (files: File[]) => {
    for (const file of files) {
      setUploads((n) => n + 1);
      try {
        const url = await props.onUpload(file);
        if (url) insertAtCaret(`${uploadMarkdown(file.name || "file", url)}\n`);
      } catch (e) {
        form.fail(new Error(`Upload failed: ${e instanceof Error ? e.message : String(e)}`));
      } finally {
        setUploads((n) => n - 1);
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (options.length && trigger) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setSelected((s) => (s + delta + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const option = options[selected];
        if (option) complete(option);
        return;
      }
      if (event.key === "Escape") {
        setTrigger(null);
        return;
      }
    }
    if (enterSends(event, returnAddsLine)) {
      event.preventDefault();
      void send();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
      event.preventDefault();
      wrap("**");
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "i") {
      event.preventDefault();
      wrap("*");
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length) {
      event.preventDefault();
      void uploadFiles(files);
    }
  };

  const onDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length) void uploadFiles(files);
  };

  const rows = Math.min(12, Math.max(1, text.split("\n").length));

  return (
    <form
      {...form.formProps}
      className={`chat-composer${dragging ? " dragging" : ""}${formatting ? " formatting" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <FormStatus form={form} summary="never" restoredNote={false} />
      {options.length && trigger ? (
        <ul className="chat-autocomplete" role="listbox" aria-label={trigger.kind === "mention" ? "People" : "Emoji"}>
          {options.map((o, i) => (
            <li key={o.key} role="option" aria-selected={i === selected}>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => complete(o)} onMouseEnter={() => setSelected(i)}>
                {o.user ? <Avatar name={o.user.full_name} url={avatarUrl(o.user.avatar_url, props.rewrite)} size={20} /> : null}
                {o.emoji ? <span className="chat-ac-emoji">{emojiChar(o.emoji.code)}</span> : null}
                <span>{o.label}</span>
                {o.detail ? <span className="chat-muted">{o.detail}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="chat-composer-box">
        {topicField ? (
          <input
            {...topicInput}
            className="chat-topic-input"
            placeholder="Topic (optional)"
            aria-label="Topic"
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              ref.current?.focus();
            }}
          />
        ) : null}
        <textarea
          {...contentInput}
          ref={ref}
          rows={rows}
          placeholder={props.placeholder}
          aria-label={props.placeholder}
          enterKeyHint={returnAddsLine ? "enter" : "send"}
          onChange={(e) => update(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => {
            contentInput.onBlur();
            if (target) props.onTyping(target, "stop");
          }}
          onSelect={(e) => setTrigger(findTrigger(text, e.currentTarget.selectionStart))}
        />
        <div className="chat-composer-bar">
          <div className="chat-composer-tools">
            <button
              type="button"
              className="chat-icon-btn chat-format-toggle"
              title="Formatting"
              aria-label="Formatting"
              aria-pressed={formatting}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setFormatting((on) => !on)}
            >
              <Icon name="format" />
            </button>
            <span className="chat-format">
              <button type="button" className="chat-icon-btn" title="Bold" aria-label="Bold" onClick={() => wrap("**")}>
                <Icon name="bold" />
              </button>
              <button type="button" className="chat-icon-btn" title="Italic" aria-label="Italic" onClick={() => wrap("*")}>
                <Icon name="italic" />
              </button>
              <button type="button" className="chat-icon-btn" title="Code" aria-label="Code" onClick={() => wrap("`")}>
                <Icon name="code" />
              </button>
              <button type="button" className="chat-icon-btn" title="Link" aria-label="Link" onClick={() => wrap("[", "](https://)", "link text")}>
                <Icon name="link" />
              </button>
              <button type="button" className="chat-icon-btn" title="Quote" aria-label="Quote" onClick={() => wrap("> ", "", "quote")}>
                <Icon name="quote" />
              </button>
              <span className="chat-sep" />
            </span>
            <button type="button" className="chat-icon-btn" title="Mention someone" aria-label="Mention someone" onClick={() => insertAtCaret("@")}>
              <Icon name="at" />
            </button>
            <button
              type="button"
              className="chat-icon-btn"
              title="Emoji"
              aria-label="Emoji"
              onClick={() => {
                setTrigger(null);
                setPicker(true);
              }}
            >
              <Icon name="smile" />
            </button>
            <button type="button" className="chat-icon-btn" title="Attach a file" aria-label="Attach a file" onClick={() => fileRef.current?.click()}>
              <Icon name="attach" />
            </button>
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                void uploadFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            {uploads > 0 ? <span className="chat-muted chat-small">Uploading…</span> : null}
          </div>
          <button
            type="button"
            className="chat-send"
            disabled={!text.trim() || !target || form.submitting || uploads > 0}
            onClick={() => void send()}
            aria-label="Send"
            title="Send (Enter)"
          >
            <Icon name="send" />
          </button>
        </div>
        {picker ? (
          <EmojiPicker
            className="chat-composer-picker"
            realmEmoji={props.realmEmoji}
            onClose={() => setPicker(false)}
            onPick={(name) => {
              setPicker(false);
              insertAtCaret(`:${name}: `);
            }}
          />
        ) : null}
      </div>
      <div className="chat-composer-foot">
        {form.errors.content || form.errors.topic ? (
          <span className="chat-error-text">
            <FieldError field={form.field("topic") as FieldBinding} />
            {form.errors.topic && form.errors.content ? " " : null}
            <FieldError field={form.field("content") as FieldBinding} />
          </span>
        ) : (
          <span className="chat-typing">{props.typingText}</span>
        )}
        <span className="chat-muted chat-small chat-hint">
          {returnAddsLine ? (
            <>
              <b>Return</b> new line · Markdown supported
            </>
          ) : (
            <>
              <b>Enter</b> to send · <b>Shift+Enter</b> new line · Markdown supported
            </>
          )}
        </span>
      </div>
    </form>
  );
}
