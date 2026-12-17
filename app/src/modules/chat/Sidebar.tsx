import { useState } from "react";

import { useCan } from "../../ui";
import type { LinkStatus } from "./events";
import { type View, viewKey } from "./narrow";
import { Avatar, EmojiGlyph, Icon, Popover } from "./parts";
import { type ChatState, dmKey, presenceOf, type UnreadCounts } from "./reducer";
import { avatarUrl, type RewriteOptions } from "./sanitize";

interface Props {
  state: ChatState;
  counts: UnreadCounts;
  current: View;
  status: LinkStatus;
  rewrite: RewriteOptions;
  emojiCode(name: string): string | undefined;
  onOpen(view: View): void;
  onSearch(query: string): void;
  onBrowse(): void;
  onCreate(): void;
  /** Opens the archived channels; the menu offers it to chat admins only. */
  onArchived(): void;
  onNewDm(): void;
  onToggleMute(streamId: number, muted: boolean): void;
  onEditProfile(): void;
  onProfile(userId: number, anchor: DOMRect): void;
}

export function dmLabel(state: ChatState, userIds: number[]): string {
  if (userIds.length === 1 && userIds[0] === state.me) return `${state.users[state.me]?.full_name ?? "You"} (you)`;
  return userIds.map((id) => state.users[id]?.full_name ?? "Unknown").join(", ");
}

export function Sidebar(props: Props) {
  const { state, counts, current } = props;
  const [query, setQuery] = useState("");
  const [addMenu, setAddMenu] = useState(false);
  const chatAdmin = useCan()("chat:admin");
  const currentKey = viewKey(current.kind === "topic" ? { kind: "channel", streamId: current.streamId } : current);
  const subs = Object.values(state.subscriptions).toSorted(
    (a, b) => Number(Boolean(b.pin_to_top)) - Number(Boolean(a.pin_to_top)) || a.name.localeCompare(b.name),
  );
  const me = state.users[state.me];
  const myStatus = state.statuses[state.me];

  return (
    <aside className="chat-sidebar" aria-label="Conversations">
      <div className="chat-side-head">
        <h1>Chat</h1>
        {props.status !== "live" ? (
          <span className={`chat-link-status ${props.status}`}>
            <span className="chat-dot" /> {props.status === "connecting" ? "Connecting" : props.status === "starting" ? "Starting" : "Reconnecting"}
          </span>
        ) : null}
      </div>
      <form
        className="chat-side-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          if (query.trim()) props.onSearch(query.trim());
        }}
      >
        <Icon name="search" size={14} />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search messages" aria-label="Search messages" />
      </form>
      <nav className="chat-side-scroll">
        <div className="chat-side-section">
          <span>Channels</span>
          <div className="chat-side-add">
            <button type="button" className="chat-icon-btn small" aria-label="Add channels" title="Add channels" onClick={() => setAddMenu(true)}>
              <Icon name="plus" size={14} />
            </button>
            {addMenu ? (
              <Popover onClose={() => setAddMenu(false)} className="chat-menu">
                <button
                  type="button"
                  onClick={() => {
                    setAddMenu(false);
                    props.onBrowse();
                  }}
                >
                  Browse channels
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddMenu(false);
                    props.onCreate();
                  }}
                >
                  Create a channel
                </button>
                {chatAdmin ? (
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenu(false);
                      props.onArchived();
                    }}
                  >
                    Archived channels
                  </button>
                ) : null}
              </Popover>
            ) : null}
          </div>
        </div>
        {subs.map((sub) => {
          const unread = counts.channels[sub.stream_id] ?? 0;
          const mentions = counts.mentions[sub.stream_id] ?? 0;
          const key = viewKey({ kind: "channel", streamId: sub.stream_id });
          const cls = ["chat-side-item", key === currentKey ? "current" : "", unread && !sub.is_muted ? "unread" : "", sub.is_muted ? "muted" : ""]
            .filter(Boolean)
            .join(" ");
          return (
            <div key={sub.stream_id} className={cls}>
              <button
                type="button"
                className="chat-side-link"
                aria-current={key === currentKey ? "page" : undefined}
                onClick={() => props.onOpen({ kind: "channel", streamId: sub.stream_id })}
              >
                <span className="chat-side-glyph">
                  <Icon name={sub.invite_only ? "lock" : "hash"} size={14} />
                </span>
                <span className="chat-side-name">{sub.name}</span>
                {mentions > 0 ? <span className="chat-count mention">@{mentions}</span> : null}
                {unread > 0 && !sub.is_muted ? <span className="chat-count">{unread}</span> : null}
              </button>
              <button
                type="button"
                className="chat-icon-btn small chat-side-mute"
                title={sub.is_muted ? "Unmute channel" : "Mute channel"}
                aria-label={sub.is_muted ? `Unmute ${sub.name}` : `Mute ${sub.name}`}
                onClick={() => props.onToggleMute(sub.stream_id, !sub.is_muted)}
              >
                <Icon name={sub.is_muted ? "bellOff" : "bell"} size={13} />
              </button>
            </div>
          );
        })}
        {subs.length === 0 ? (
          <button type="button" className="chat-side-empty" onClick={props.onBrowse}>
            Browse channels to join
          </button>
        ) : null}

        <div className="chat-side-section">
          <span>Direct messages</span>
          <button type="button" className="chat-icon-btn small" aria-label="New message" title="New message" onClick={props.onNewDm}>
            <Icon name="plus" size={14} />
          </button>
        </div>
        {state.recentDms.slice(0, 30).map((dm) => {
          const key = viewKey({ kind: "dm", userIds: dm.userIds });
          const unread = counts.dms[dmKey(dm.userIds)] ?? 0;
          const single = dm.userIds.length === 1 ? state.users[dm.userIds[0] ?? 0] : undefined;
          const status = single ? state.statuses[single.user_id] : undefined;
          const cls = ["chat-side-item", key === currentKey ? "current" : "", unread ? "unread" : ""].filter(Boolean).join(" ");
          return (
            <div key={key} className={cls}>
              <button
                type="button"
                className="chat-side-link"
                aria-current={key === currentKey ? "page" : undefined}
                onClick={() => props.onOpen({ kind: "dm", userIds: dm.userIds })}
              >
                <span className="chat-side-glyph">
                  {single ? (
                    <Avatar
                      name={single.full_name}
                      url={avatarUrl(single.avatar_url, props.rewrite)}
                      size={18}
                      presence={presenceOf(state.presences[single.user_id], state.serverNow)}
                    />
                  ) : (
                    <span className="chat-group-count">{dm.userIds.length}</span>
                  )}
                </span>
                <span className="chat-side-name">{dmLabel(state, dm.userIds)}</span>
                {status?.emoji_name ? <EmojiGlyph name={status.emoji_name} code={status.emoji_code ?? props.emojiCode(status.emoji_name)} /> : null}
                {unread > 0 ? <span className="chat-count">{unread}</span> : null}
              </button>
            </div>
          );
        })}
      </nav>
      {me ? (
        <div className="chat-side-me">
          <button
            type="button"
            className="chat-plain chat-side-me-btn"
            onClick={(e) => props.onProfile(state.me, e.currentTarget.getBoundingClientRect())}
            aria-label="Your profile"
          >
            <Avatar name={me.full_name} url={avatarUrl(me.avatar_url, props.rewrite)} size={30} presence="active" />
            <span className="chat-side-me-text">
              <span className="chat-side-me-name">{me.full_name}</span>
              <span className="chat-muted chat-small">
                {myStatus?.emoji_name ? <EmojiGlyph name={myStatus.emoji_name} code={myStatus.emoji_code ?? props.emojiCode(myStatus.emoji_name)} /> : null}{" "}
                {myStatus?.status_text || "Set a status"}
              </span>
            </span>
          </button>
          <button type="button" className="ui-btn ui-btn--sm" onClick={props.onEditProfile}>
            Edit profile
          </button>
        </div>
      ) : null}
    </aside>
  );
}

