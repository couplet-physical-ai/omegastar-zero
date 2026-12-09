import { useEffect, useMemo, useState } from "react";

import { matchUsers } from "./autocomplete";
import { Avatar, Icon, Modal } from "./parts";
import type { ChatState } from "./reducer";
import { avatarUrl, htmlToText, type RewriteOptions } from "./sanitize";
import { chatErrorMessage } from "./zulip";

export function ChannelBrowser({
  state,
  onClose,
  onLoad,
  onJoin,
  onLeave,
  onOpen,
  onCreate,
}: {
  state: ChatState;
  onClose(): void;
  onLoad(): Promise<void>;
  onJoin(name: string): Promise<void>;
  onLeave(name: string): Promise<void>;
  onOpen(streamId: number): void;
  onCreate(): void;
}) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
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
    <Modal
      title="Browse channels"
      onClose={onClose}
      width={560}
      footer={
        <button type="button" className="ui-btn" onClick={onCreate}>
          <Icon name="plus" size={14} /> Create a channel
        </button>
      }
    >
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
      </ul>
    </Modal>
  );
}

export function CreateChannel({
  onClose,
  onCreate,
}: {
  onClose(): void;
  onCreate(name: string, description: string, isPrivate: boolean): Promise<void>;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError("");
    try {
      await onCreate(name.trim(), description.trim(), isPrivate);
      onClose();
    } catch (e) {
      setError(chatErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Create a channel"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ui-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-btn ui-btn--primary" disabled={!name.trim() || busy} onClick={() => void submit()}>
            Create
          </button>
        </>
      }
    >
      <form
        className="chat-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="chat-field">
          <span>Name</span>
          <input className="ui-input" value={name} autoFocus maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. project-apollo" />
        </label>
        <label className="chat-field">
          <span>Description</span>
          <input className="ui-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is this channel about?" />
        </label>
        <label className="chat-check">
          <input type="checkbox" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} />
          <span>
            Private channel
            <span className="chat-muted chat-small"> · only invited people can see it</span>
          </span>
        </label>
        {error ? <p className="chat-error-text">{error}</p> : null}
      </form>
    </Modal>
  );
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
  const [picked, setPicked] = useState<number[]>([]);
  const users = useMemo(() => Object.values(state.users), [state.users]);
  const matches = (query ? matchUsers(users, query, state.me, 20) : users.filter((u) => !u.is_bot && u.is_active !== false).slice(0, 20)).filter(
    (u) => !picked.includes(u.user_id),
  );
  return (
    <Modal
      title="New message"
      onClose={onClose}
      footer={
        <button type="button" className="ui-btn ui-btn--primary" disabled={!picked.length} onClick={() => onStart(picked)}>
          Open conversation
        </button>
      }
    >
      <div className="chat-picked">
        {picked.map((id) => (
          <button type="button" key={id} className="chat-chip" onClick={() => setPicked(picked.filter((p) => p !== id))} aria-label={`Remove ${state.users[id]?.full_name}`}>
            {state.users[id]?.full_name} <Icon name="close" size={10} />
          </button>
        ))}
        <input
          className="ui-input chat-bare"
          placeholder={picked.length ? "Add more people" : "Type a name"}
          value={query}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Find people"
        />
      </div>
      <ul className="chat-people-list">
        {matches.map((u) => (
          <li key={u.user_id}>
            <button
              type="button"
              className="chat-plain"
              onClick={() => {
                setPicked([...picked, u.user_id]);
                setQuery("");
              }}
            >
              <Avatar name={u.full_name} url={avatarUrl(u.avatar_url, rewrite)} size={24} />
              <span>{u.full_name}</span>
              {u.user_id === state.me ? <span className="chat-muted chat-small">you</span> : null}
            </button>
          </li>
        ))}
      </ul>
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
