import { useEffect, useMemo, useState } from "react";

import { CheckboxField, type CreateFormProps, type Creator, type FieldBinding, fieldAria, FieldError, FieldLabel, FormDialog, FormStatus, formKey, TextField, useCreateEntry, useForm } from "../../ui";
import type { PersonRef } from "../../ui/peopleSearch";
import { personCreator } from "../people/creators";
import { matchUsers } from "./autocomplete";
import { Avatar, Icon, Modal } from "./parts";
import type { ChatState } from "./reducer";
import { CHAT_WRITE, type ChannelValues, channelRules, channelServerFields, type NewDmValues, newDmRules } from "./rules";
import { avatarUrl, htmlToText, type RewriteOptions } from "./sanitize";
import { type ArchivedChannel, chatErrorMessage, chatFailure, type User, zulip } from "./zulip";

export function ChannelBrowser({
  state,
  onClose,
  onLoad,
  onJoin,
  onLeave,
  onOpen,
}: {
  state: ChatState;
  onClose(): void;
  onLoad(): Promise<void>;
  onJoin(name: string): Promise<void>;
  onLeave(name: string): Promise<void>;
  onOpen(streamId: number): void;
}) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const create = useCreateEntry(streamCreator, (stream) => onOpen(stream.stream_id));
  useEffect(() => {
    onLoad()
      .catch((e: unknown) => setError(chatErrorMessage(e)))
      .finally(() => setLoaded(true));
  }, [onLoad]);
  const streams = Object.values(state.streams)
    .filter((s) => !query || s.name.toLowerCase().includes(query.toLowerCase()) || s.description.toLowerCase().includes(query.toLowerCase()))
    .toSorted((a, b) => a.name.localeCompare(b.name));

  const act = async (id: number, fn: () => Promise<void>) => {
    setBusy(id);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(chatErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Browse channels" onClose={onClose} width={560}>
      <input className="ui-input" placeholder="Search channels" value={query} autoFocus onChange={(e) => setQuery(e.target.value)} aria-label="Search channels" />
      {error ? <p className="chat-error-text">{error}</p> : null}
      <ul className="chat-browse-list">
        {streams.map((s) => {
          const joined = Boolean(state.subscriptions[s.stream_id]);
          return (
            <li key={s.stream_id}>
              <button type="button" className="chat-plain chat-browse-main" onClick={() => onOpen(s.stream_id)} disabled={!joined}>
                <span className="chat-browse-name">
                  <Icon name={s.invite_only ? "lock" : "hash"} size={14} /> {s.name}
                  {joined ? <span className="chat-muted chat-small"> · Joined</span> : null}
                </span>
                <span className="chat-muted chat-small">
                  {(s.rendered_description ? htmlToText(s.rendered_description) : s.description) || "No description"}
                  {s.subscriber_count !== undefined ? ` · ${s.subscriber_count} ${s.subscriber_count === 1 ? "member" : "members"}` : ""}
                </span>
              </button>
              {joined ? (
                <button type="button" className="ui-btn ui-btn--sm" disabled={busy === s.stream_id} onClick={() => void act(s.stream_id, () => onLeave(s.name))}>
                  Leave
                </button>
              ) : (
                <button
                  type="button"
                  className="ui-btn ui-btn--sm ui-btn--primary"
                  disabled={busy === s.stream_id}
                  onClick={() => void act(s.stream_id, () => onJoin(s.name))}
                >
                  Join
                </button>
              )}
            </li>
          );
        })}
        {loaded && streams.length === 0 ? <li className="chat-muted chat-pad">No channels match.</li> : null}
        {create.allowed ? (
          <li>
            <button type="button" className="chat-plain chat-browse-main" onClick={() => create.start(query.trim())}>
              <span className="chat-browse-name">
                <Icon name="plus" size={14} /> {create.label}
              </span>
            </button>
          </li>
        ) : null}
      </ul>
      {create.dialog}
    </Modal>
  );
}

export interface NewStream {
  stream_id: number;
  name: string;
}

/** Makes a channel and joins it, as the chat server does in one call, then asks for its id. */
async function createStream(values: ChannelValues): Promise<NewStream> {
  const name = values.name.trim();
  await zulip.post("/users/me/subscriptions", { subscriptions: [{ name, description: values.description.trim() }], invite_only: values.isPrivate });
  const found = await zulip.get<{ stream_id: number }>("/get_stream_id", { stream: name });
  return { stream_id: found.stream_id, name };
}

export function NewChannel({ initialText, onCreated, onClose }: CreateFormProps<NewStream>) {
  const form = useForm({
    formKey: formKey("chat", "channel", "new"),
    initial: { name: initialText, description: "", isPrivate: false } as ChannelValues,
    rules: channelRules,
    serverFields: channelServerFields,
    onSubmit: (values: ChannelValues) => createStream(values).catch((error: unknown) => Promise.reject(chatFailure(error))),
    onSuccess: onCreated,
  });
  return (
    <FormDialog form={form} title="Create a channel" submit="Create" onClose={onClose} className="chat-form">
      <TextField name="name" label="Name" placeholder="e.g. project-apollo" />
      <TextField name="description" label="Description" placeholder="What is this channel about?" />
      <CheckboxField name="isPrivate" label="Private channel" hint="Only invited people can see it." />
    </FormDialog>
  );
}

/** "Add new channel…" for lists of channels. */
export const streamCreator: Creator<NewStream> = { noun: "channel", permission: CHAT_WRITE, Form: NewChannel };

/** The chat account of a person just added in People, who gets one as they are made. */
async function chatUserOf(person: PersonRef, users: User[]): Promise<number> {
  const email = person.email.toLowerCase();
  const known = users.find((u) => u.delivery_email?.toLowerCase() === email || u.email.toLowerCase() === email);
  if (known) return known.user_id;
  const found = await zulip.get<{ user: User }>(`/users/${encodeURIComponent(person.email)}`);
  return found.user.user_id;
}

export function NewDm({
  state,
  rewrite,
  onClose,
  onStart,
}: {
  state: ChatState;
  rewrite: RewriteOptions;
  onClose(): void;
  onStart(userIds: number[]): void;
}) {
  const [query, setQuery] = useState("");
  const form = useForm({
    formKey: formKey("chat", "new-dm"),
    initial: { people: [] } as NewDmValues,
    rules: newDmRules,
    onSubmit: (values: NewDmValues) => onStart(values.people),
  });
  const picked = form.values.people;
  // The shared field helpers take a binding of any value; this one holds chat user ids.
  const field = form.field("people") as FieldBinding;
  const users = useMemo(() => Object.values(state.users), [state.users]);
  const create = useCreateEntry(personCreator, (person) => {
    void chatUserOf(person, users).then(
      (id) => form.patch((values) => ({ people: [...values.people, id] })),
      (error: unknown) => form.fail(chatFailure(error)),
    );
  });
  const matches = (query ? matchUsers(users, query, state.me, 20) : users.filter((u) => !u.is_bot && u.is_active !== false).slice(0, 20)).filter(
    (u) => !picked.includes(u.user_id),
  );
  return (
    <Modal
      title="New message"
      onClose={onClose}
      footer={
        <button type="submit" form={form.id} className="ui-btn ui-btn--primary" disabled={!picked.length || form.submitting}>
          Open conversation
        </button>
      }
    >
      <form {...form.formProps}>
        <FormStatus form={form} />
        <div className="ui-field">
          <FieldLabel field={field}>Find people</FieldLabel>
          <div className="chat-picked">
            {picked.map((id) => (
              <button type="button" key={id} className="chat-chip" onClick={() => form.set("people", picked.filter((p) => p !== id))} aria-label={`Remove ${state.users[id]?.full_name}`}>
                <span className="chat-chip-name">{state.users[id]?.full_name}</span> <Icon name="close" size={10} />
              </button>
            ))}
            <input
              id={field.id}
              className="ui-input chat-bare"
              placeholder={picked.length ? "Add more people" : "Type a name"}
              value={query}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
              {...fieldAria(field)}
            />
          </div>
          <FieldError field={field} />
        </div>
        <ul className="chat-people-list">
          {matches.map((u) => (
            <li key={u.user_id}>
              <button
                type="button"
                className="chat-plain"
                onClick={() => {
                  form.set("people", [...picked, u.user_id]);
                  setQuery("");
                }}
              >
                <Avatar name={u.full_name} url={avatarUrl(u.avatar_url, rewrite)} size={24} />
                <span>{u.full_name}</span>
                {u.user_id === state.me ? <span className="chat-muted chat-small">you</span> : null}
              </button>
            </li>
          ))}
          {create.allowed ? (
            <li>
              <button type="button" className="chat-plain" onClick={() => create.start(query.trim())}>
                <Icon name="plus" size={14} />
                <span>{create.label}</span>
              </button>
            </li>
          ) : null}
        </ul>
      </form>
      {create.dialog}
    </Modal>
  );
}

export function ConfirmDelete({ onClose, onConfirm }: { onClose(): void; onConfirm(): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal
      title="Delete message?"
      onClose={onClose}
      width={400}
      footer={
        <>
          <button type="button" className="ui-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="ui-btn ui-btn--danger"
            disabled={busy}
            autoFocus
            onClick={() => {
              setBusy(true);
              onConfirm()
                .then(onClose)
                .catch((e: unknown) => {
                  setError(chatErrorMessage(e));
                  setBusy(false);
                });
            }}
          >
            Delete
          </button>
        </>
      }
    >
      <p>This removes the message for everyone. You can't undo this.</p>
      {error ? <p className="chat-error-text">{error}</p> : null}
    </Modal>
  );
}

/** Archiving a channel asks for its name, typed (`chat.channel_archive`). Only chat admins get here. */
export function ArchiveChannel({ name, onArchive, onClose, onArchived }: { name: string; onArchive(): Promise<void>; onClose(): void; onArchived(): void }) {
  // No draft: the dialog keeps the typed name itself and never stores it.
  const form = useForm({ formKey: null, initial: {}, onSubmit: onArchive, onSuccess: onArchived });
  return (
    <FormDialog
      danger
      form={form}
      title={`Archive #${name}?`}
      description="Nobody can post in it, and it leaves everyone's channel list. Its messages are kept, and an admin can bring it back."
      submit="Archive channel"
      confirm={{ text: name }}
      onClose={onClose}
    />
  );
}

/** Archived channels, each with Unarchive (`chat.channels_archived`, `chat.channel_unarchive`). Only chat admins get here. */
export function ArchivedChannels({
  onClose,
  onLoad,
  onUnarchive,
  onUnarchived,
}: {
  onClose(): void;
  onLoad(): Promise<ArchivedChannel[]>;
  onUnarchive(streamId: number): Promise<void>;
  onUnarchived(): void;
}) {
  const [channels, setChannels] = useState<ArchivedChannel[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    onLoad().then(setChannels, (e: unknown) => {
      setError(chatErrorMessage(e));
      setChannels([]);
    });
  }, [onLoad]);

  const unarchive = async (streamId: number) => {
    setBusy(streamId);
    setError("");
    try {
      await onUnarchive(streamId);
      setChannels((list) => list?.filter((c) => c.stream_id !== streamId) ?? null);
      onUnarchived();
    } catch (e) {
      setError(chatErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Archived channels" onClose={onClose} width={560}>
      {error ? <p className="chat-error-text">{error}</p> : null}
      <ul className="chat-browse-list">
        {(channels ?? []).map((c) => (
          <li key={c.stream_id}>
            <span className="chat-browse-main">
              <span className="chat-browse-name">
                <Icon name={c.invite_only ? "lock" : "hash"} size={14} /> {c.name}
              </span>
              <span className="chat-muted chat-small">{c.description || "No description"}</span>
            </span>
            <button type="button" className="ui-btn ui-btn--sm" disabled={busy === c.stream_id} onClick={() => void unarchive(c.stream_id)}>
              Unarchive
            </button>
          </li>
        ))}
        {channels === null ? <li className="chat-muted chat-pad">Loading…</li> : null}
        {channels?.length === 0 && !error ? <li className="chat-muted chat-pad">No archived channels.</li> : null}
      </ul>
    </Modal>
  );
}
