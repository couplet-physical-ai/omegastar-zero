import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ChannelActions } from "./ChannelActions";
import { Composer } from "./Composer";
import { ArchiveChannel, ArchivedChannels, ChannelBrowser, ConfirmDelete, NewChannel, NewDm } from "./Dialogs";
import { type EmojiCatalog, QUICK, loadCatalog } from "./emoji";
import type { MessageActions } from "./MessageItem";
import { MessageList } from "./MessageList";
import { SEARCH_PAGE, type View, buildNarrow, resultCount, viewKey, viewOfMessage } from "./narrow";
import { useKeyboardInset } from "./keyboard";
import { Avatar, EmojiGlyph, Icon, formatDay, formatTime, usePhone } from "./parts";
import { EditProfile, ProfilePopover } from "./Profile";
import { RenderedHtml } from "./Rendered";
import { type ChatState, dmKey, presenceOf, unreadCounts } from "./reducer";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { type Route, pathToRoute, routeToPath } from "./route";
import { avatarUrl, htmlToText, rewriteUrl, sanitizeHtml } from "./sanitize";
import { PageHeader } from "../../ui";
import type { LinkStatus } from "./events";
import { Sidebar, dmLabel } from "./Sidebar";
import { chatSession } from "./store";
import { ChatContext, type ChatApi, useChatStore } from "./useChat";
import { type Message, chatErrorMessage, chatFailure, zulip } from "./zulip";
import "./chat.css";

/** The page header over the whole of Chat; while the link is not live, its state sits on the right. */
export function ChatHeader({ status }: { status?: LinkStatus }) {
  const words = status === "connecting" ? "Connecting" : status === "starting" ? "Starting" : "Reconnecting";
  return (
    <PageHeader
      title="Chat"
      actions={
        status && status !== "live" ? (
          <span className={`chat-link-status ${status}`}>
            <span className="chat-dot" /> {words}
          </span>
        ) : null
      }
    />
  );
}

/** On a phone a conversation fills the screen; this goes back to the list (or `onBack`). Hidden on wider screens. */
function PhoneBack({ label = "All conversations", onBack }: { label?: string; onBack?: () => void }) {
  const { navigate } = useRouter();
  return (
    <button type="button" className="chat-icon-btn chat-head-back" aria-label={label} onClick={onBack ?? (() => navigate("/chat"))}>
      <Icon name="back" />
    </button>
  );
}

/** No conversation is current: a phone's list screen, where nothing is open. */
const NOTHING_OPEN: View = { kind: "search", query: "" };

export function typingText(state: ChatState, key: string): string {
  const ids = Object.keys(state.typing[key] ?? {}).map(Number);
  const names = ids.map((id) => state.users[id]?.full_name.split(" ")[0] ?? "Someone");
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return "Several people are typing…";
}

/** Oldest unread message in a view, for the "New messages" divider. */
export function firstUnreadIn(state: ChatState, view: View): number | undefined {
  let first: number | undefined;
  for (const [id, entry] of Object.entries(state.unread)) {
    const n = Number(id);
    const match =
      view.kind === "channel"
        ? entry.streamId === view.streamId
        : view.kind === "topic"
          ? entry.streamId === view.streamId && (entry.topic ?? "").toLowerCase() === view.topic.toLowerCase()
          : view.kind === "dm"
            ? entry.dm === dmKey(view.userIds)
            : false;
    if (match && (first === undefined || n < first)) first = n;
  }
  return first;
}

function defaultView(state: ChatState): View | null {
  const general = Object.values(state.subscriptions).toSorted((a, b) => a.name.localeCompare(b.name))[0];
  if (general) return { kind: "channel", streamId: general.stream_id };
  const dm = state.recentDms[0];
  return dm ? { kind: "dm", userIds: dm.userIds } : null;
}

export default function ChatPage() {
  const owner = useSession().me.id;
  const chat = useChatStore(owner);
  const { state } = chat;
  const router = useRouter();
  const route = useMemo(() => pathToRoute(router.path), [router.path]);
  // Coming back to a bare /chat while the session is kept opens the conversation the person left.
  // Only on arrival: a later /chat (a phone's back to the list) stays the list.
  const arrived = useRef(false);
  useEffect(() => {
    const session = chatSession(owner);
    const first = !arrived.current;
    arrived.current = true;
    if (route.view !== null) session.lastPath = router.path;
    else if (first && session.lastPath !== null) router.navigate(session.lastPath, { replace: true });
    else session.lastPath = null;
  }, [owner, route.view, router]);
  const [dialog, setDialog] = useState<null | "browse" | "create" | "newdm" | "profile" | "archived">(null);
  const [popover, setPopover] = useState<{ userId: number; anchor: DOMRect } | null>(null);
  const [deleting, setDeleting] = useState<Message | null>(null);
  const [catalog, setCatalog] = useState<EmojiCatalog | null>(null);
  const [notice, setNotice] = useState("");
  const phone = usePhone();
  const root = useRef<HTMLDivElement>(null);
  useKeyboardInset(root, state.ready);

  useEffect(() => {
    void loadCatalog().then(setCatalog);
  }, []);

  const { navigate } = router;
  const go = useCallback(
    (next: Route) => {
      const path = routeToPath(next);
      if (path !== window.location.pathname) navigate(path);
    },
    [navigate],
  );

  const view: View | null = route.view ?? (state.ready ? defaultView(state) : null);
  // A phone's /chat shows only the list: no conversation behind it, so none is marked read or shown as current.
  const listOnly = phone && route.view === null;

  const emojiCode = useCallback(
    (name: string) => catalog?.byName.get(name)?.code ?? QUICK.find((e) => e.name === name)?.code,
    [catalog],
  );
  const realmEmoji = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [name, url] of Object.entries(state.realmEmoji)) {
      const u = rewriteUrl(url, chat.rewrite);
      if (u) out[name] = u;
    }
    return out;
  }, [state.realmEmoji, chat.rewrite]);
  const counts = useMemo(() => unreadCounts(state.unread), [state.unread]);

  const openView = useCallback(
    (next: View, topic?: string) => {
      if (next.kind === "channel" || next.kind === "topic") {
        const thread = next.kind === "topic" ? next.topic : topic;
        go({ view: { kind: "channel", streamId: next.streamId }, thread: thread !== undefined ? { streamId: next.streamId, topic: thread } : null });
      } else go({ view: next, thread: null });
    },
    [go],
  );

  const actions = useMemo<MessageActions>(
    () => ({
      react: (m, name) => void chat.toggleReaction(m, name).catch((e: unknown) => setNotice(chatErrorMessage(e))),
      openThread: (streamId, topic) => go({ view: view?.kind === "channel" ? view : { kind: "channel", streamId }, thread: { streamId, topic } }),
      edit: (id, content) => chat.edit(id, content).catch((e: unknown) => Promise.reject(chatFailure(e))),
      rawContent: (id) => chat.rawContent(id).catch((e: unknown) => Promise.reject(new Error(chatErrorMessage(e)))),
      askDelete: (m) => setDeleting(m),
      showProfile: (userId, anchor) => setPopover({ userId, anchor }),
      navigate: openView,
    }),
    [chat, go, view, openView],
  );

  if (!state.ready) {
    return (
      <ChatContext.Provider value={chat}>
        <ChatHeader />
        <div className="chat chat-boot">
          <p className="chat-muted">
            {chat.status === "starting"
              ? "Chat is starting…"
              : chat.status === "reconnecting"
                ? `Can't reach chat. Retrying… ${chat.statusDetail}`
                : "Connecting to chat"}
          </p>
        </div>
      </ChatContext.Provider>
    );
  }

  return (
    <ChatContext.Provider value={chat}>
      <ChatHeader status={chat.status} />
      <div className={`chat${route.thread ? " with-thread" : ""}`} ref={root}>
        <Sidebar
          state={state}
          counts={counts}
          current={listOnly ? NOTHING_OPEN : (view ?? NOTHING_OPEN)}
          rewrite={chat.rewrite}
          emojiCode={emojiCode}
          onOpen={(v) => openView(v)}
          onSearch={(query) => go({ view: { kind: "search", query }, thread: null })}
          onBrowse={() => setDialog("browse")}
          onCreate={() => setDialog("create")}
          onArchived={() => setDialog("archived")}
          onNewDm={() => setDialog("newdm")}
          onToggleMute={(id, muted) => void chat.setMuted(id, muted).catch((e: unknown) => setNotice(chatErrorMessage(e)))}
          onEditProfile={() => setDialog("profile")}
          onProfile={(userId, anchor) => setPopover({ userId, anchor })}
        />
        <section className="chat-main" aria-label="Conversation">
          {listOnly ? null : view === null ? (
            <div className="chat-empty-main">
              <h2>Welcome to Chat</h2>
              <p className="chat-muted">Join a channel or start a conversation.</p>
              <button type="button" className="ui-btn ui-btn--primary" onClick={() => setDialog("browse")}>
                Browse channels
              </button>
            </div>
          ) : view.kind === "search" ? (
            <SearchPane key={view.query} chat={chat} query={view.query} onOpen={(m) => {
              const v = viewOfMessage(m, state.me);
              openView(v, m.type === "stream" ? m.subject : undefined);
            }} onProfile={(userId, anchor) => setPopover({ userId, anchor })} />
          ) : (
            <Conversation key={viewKey(view)} chat={chat} view={view} actions={actions} realmEmoji={realmEmoji} counts={counts.topics} emojiCode={emojiCode} onLeft={() => go({ view: null, thread: null })} />
          )}
          {notice ? (
            <div className="chat-toast" role="status">
              {notice}
              <button type="button" className="chat-icon-btn small" onClick={() => setNotice("")} aria-label="Dismiss">
                <Icon name="close" size={12} />
              </button>
            </div>
          ) : null}
        </section>
        {route.thread ? (
          <ThreadPanel
            key={`${route.thread.streamId}:${route.thread.topic}`}
            chat={chat}
            streamId={route.thread.streamId}
            topic={route.thread.topic}
            actions={actions}
            realmEmoji={realmEmoji}
            onClose={() => go({ view: route.view ?? view, thread: null })}
          />
        ) : null}
        {dialog === "browse" ? (
          <ChannelBrowser
            state={state}
            onClose={() => setDialog(null)}
            onLoad={chat.loadStreams}
            onJoin={chat.join}
            onLeave={chat.leave}
            onOpen={(id) => {
              setDialog(null);
              openView({ kind: "channel", streamId: id });
            }}
          />
        ) : null}
        {dialog === "archived" ? (
          <ArchivedChannels
            onClose={() => setDialog(null)}
            onLoad={chat.archivedChannels}
            onUnarchive={chat.unarchive}
            onUnarchived={() => void chat.reloadChannels().catch((e: unknown) => setNotice(chatErrorMessage(e)))}
          />
        ) : null}
        {dialog === "create" ? (
          <NewChannel
            initialText=""
            onClose={() => setDialog(null)}
            onCreated={(stream) => {
              setDialog(null);
              openView({ kind: "channel", streamId: stream.stream_id });
            }}
          />
        ) : null}
        {dialog === "newdm" ? (
          <NewDm
            state={state}
            rewrite={chat.rewrite}
            onClose={() => setDialog(null)}
            onStart={(ids) => {
              setDialog(null);
              openView({ kind: "dm", userIds: ids });
            }}
          />
        ) : null}
        {dialog === "profile" ? <EditProfile state={state} rewrite={chat.rewrite} onClose={() => setDialog(null)} onStatus={chat.setStatus} /> : null}
        {popover ? (
          <ProfilePopover
            state={state}
            userId={popover.userId}
            anchor={popover.anchor}
            rewrite={chat.rewrite}
            emojiCode={emojiCode}
            onClose={() => setPopover(null)}
            onMessage={(id) => {
              setPopover(null);
              openView({ kind: "dm", userIds: [id] });
            }}
            onEdit={() => {
              setPopover(null);
              setDialog("profile");
            }}
          />
        ) : null}
        {deleting ? <ConfirmDelete onClose={() => setDeleting(null)} onConfirm={() => chat.remove(deleting.id)} /> : null}
      </div>
    </ChatContext.Provider>
  );
}

function useViewMessages(chat: ChatApi, view: View) {
  const key = viewKey(view);
  const list = chat.state.lists[key];
  const [failure, setFailure] = useState<{ epoch: number; message: string } | null>(null);
  const { loadView, loadOlder, markRead, epoch, fresh } = chat;
  // The newest page once per opening; a later registration asks again only when the page was not asked for under it.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current && fresh(view, epoch)) return;
    opened.current = true;
    loadView(view).catch((e: unknown) => setFailure({ epoch, message: chatErrorMessage(e) }));
  }, [view, epoch, loadView, fresh]);
  const messages = useMemo(
    () => (list?.ids ?? []).map((id) => chat.state.messages[id]).filter((m): m is Message => m !== undefined),
    [list, chat.state.messages],
  );
  const [firstUnread] = useState(() => firstUnreadIn(chat.state, view));
  const unreadRef = useRef(chat.state.unread);
  useLayoutEffect(() => {
    unreadRef.current = chat.state.unread;
  });
  const onSeen = useCallback(
    (ids: number[]) => {
      const unread = ids.filter((id) => unreadRef.current[id]);
      if (unread.length) void markRead(unread).catch(() => undefined);
    },
    [markRead],
  );
  const onLoadOlder = useCallback(
    () => loadOlder(view).catch((e: unknown) => setFailure({ epoch, message: chatErrorMessage(e) })),
    [loadOlder, view, epoch],
  );
  const error = failure?.epoch === epoch ? failure.message : "";
  return { list, messages, error, firstUnread, onSeen, onLoadOlder, key };
}

function Conversation({
  chat,
  view: initialView,
  actions,
  realmEmoji,
  counts,
  emojiCode,
  onLeft,
}: {
  chat: ChatApi;
  view: Exclude<View, { kind: "search" }>;
  actions: MessageActions;
  realmEmoji: Record<string, string>;
  counts: Record<string, number>;
  emojiCode(name: string): string | undefined;
  onLeft(): void;
}) {
  const { state } = chat;
  const [view] = useState(initialView);
  const { list, messages, error, firstUnread, onSeen, onLoadOlder, key } = useViewMessages(chat, view);
  const users = useMemo(() => Object.values(state.users), [state.users]);
  const [archiving, setArchiving] = useState(false);
  const sub = view.kind !== "dm" ? state.subscriptions[view.streamId] : undefined;
  const stream = view.kind !== "dm" ? state.streams[view.streamId] : undefined;
  const archivable = view.kind !== "dm" && (sub || stream) ? view.streamId : null;
  const listed = useRef<number | null>(null);
  useEffect(() => {
    // A link to a channel the caller has not joined: list the channels once, so its name and Archive show.
    if (view.kind === "dm" || sub || stream || listed.current === view.streamId) return;
    listed.current = view.streamId;
    chat.loadStreams().catch(() => undefined);
  }, [chat, view, sub, stream]);
  const name = view.kind === "dm" ? dmLabel(state, view.userIds) : (sub?.name ?? stream?.name ?? "channel");
  const single = view.kind === "dm" && view.userIds.length === 1 ? state.users[view.userIds[0] ?? 0] : undefined;
  const status = single ? state.statuses[single.user_id] : undefined;
  const presence = single ? presenceOf(state.presences[single.user_id], state.serverNow) : undefined;

  return (
    <>
      <header className="chat-head">
        <PhoneBack />
        <div className="chat-head-title">
          {view.kind === "dm" ? (
            single ? (
              <button type="button" className="chat-plain chat-head-person" onClick={(e) => actions.showProfile(single.user_id, e.currentTarget.getBoundingClientRect())}>
                <Avatar name={single.full_name} url={avatarUrl(single.avatar_url, chat.rewrite)} size={24} presence={presence} />
                <h2>
                  <span className="chat-head-name">{name}</span>
                </h2>
              </button>
            ) : (
              <h2>
                <Icon name="users" /> <span className="chat-head-name">{name}</span>
              </h2>
            )
          ) : (
            <h2>
              <Icon name={sub?.invite_only ? "lock" : "hash"} /> <span className="chat-head-name">{name}</span>
            </h2>
          )}
          {view.kind !== "dm" && (sub?.description || stream?.description) ? (
            <span className="chat-head-desc chat-muted">
              {stream?.rendered_description ? htmlToText(stream.rendered_description) : (sub?.description ?? stream?.description)}
            </span>
          ) : null}
          {status?.status_text || status?.emoji_name ? (
            <span className="chat-head-desc chat-muted">
              {status.emoji_name ? <EmojiGlyph name={status.emoji_name} code={status.emoji_code ?? emojiCode(status.emoji_name)} /> : null} {status.status_text}
            </span>
          ) : null}
        </div>
        <ChannelActions
          sub={sub}
          description={stream?.rendered_description ? htmlToText(stream.rendered_description) : (sub?.description ?? stream?.description)}
          archivable={archivable !== null}
          onMute={(streamId, muted) => void chat.setMuted(streamId, muted)}
          onLeave={(channel) => chat.leave(channel).then(onLeft)}
          onArchive={() => setArchiving(true)}
        />
      </header>
      {archiving && archivable !== null ? (
        <ArchiveChannel name={name} onArchive={() => chat.archive(archivable)} onClose={() => setArchiving(false)} onArchived={onLeft} />
      ) : null}
      {error ? <p className="chat-error-text chat-pad">{error}</p> : null}
      <MessageList
        messages={messages}
        loaded={list !== undefined}
        foundOldest={list?.foundOldest ?? true}
        topics={view.kind !== "dm"}
        inThread={false}
        firstUnread={firstUnread}
        me={state.me}
        users={state.users}
        realmEmoji={realmEmoji}
        editPolicy={state.editPolicy}
        rewrite={chat.rewrite}
        unreadTopics={counts}
        actions={actions}
        onLoadOlder={onLoadOlder}
        onSeen={onSeen}
        empty={
          <div className="chat-beginning">
            <h3>{view.kind === "dm" ? `This is the beginning of your conversation with ${name}` : `This is the very beginning of #${name}`}</h3>
            <p className="chat-muted">{view.kind === "dm" ? "Messages here are only visible to the people in it." : "Start a topic below."}</p>
          </div>
        }
      />
      {view.kind === "dm" || sub ? (
        <Composer
          draftKey={key}
          placeholder={view.kind === "dm" ? `Message ${name}` : `Message #${name}`}
          topicField={view.kind !== "dm" ? { streamId: view.streamId, initial: "" } : undefined}
          target={view.kind === "dm" ? { kind: "dm", userIds: view.userIds } : null}
          users={users}
          me={state.me}
          realmEmoji={realmEmoji}
          rewrite={chat.rewrite}
          typingText={typingText(state, key)}
          onSend={(t, c) => chat.send(t, c).catch((e: unknown) => Promise.reject(chatFailure(e)))}
          onTyping={chat.typing}
          onUpload={(f) => chat.upload(f).catch((e: unknown) => Promise.reject(new Error(chatErrorMessage(e))))}
        />
      ) : (
        <div className="chat-join-bar">
          <span className="chat-muted">You are viewing #{name}.</span>
          <button type="button" className="ui-btn ui-btn--primary" onClick={() => void chat.join(name)}>
            Join channel
          </button>
        </div>
      )}
    </>
  );
}

function ThreadPanel({
  chat,
  streamId,
  topic,
  actions,
  realmEmoji,
  onClose,
}: {
  chat: ChatApi;
  streamId: number;
  topic: string;
  actions: MessageActions;
  realmEmoji: Record<string, string>;
  onClose(): void;
}) {
  const { state } = chat;
  const [view] = useState<View>(() => ({ kind: "topic", streamId, topic }));
  const { list, messages, error, firstUnread, onSeen, onLoadOlder, key } = useViewMessages(chat, view);
  const users = useMemo(() => Object.values(state.users), [state.users]);
  const channel = state.streams[streamId]?.name ?? "channel";
  return (
    <aside className="chat-thread" aria-label="Thread">
      <header className="chat-head">
        <PhoneBack label={`Back to #${channel}`} onBack={onClose} />
        <div className="chat-head-title chat-head-title--sub">
          <h2>Thread</h2>
          <span className="chat-head-desc chat-muted">
            #{channel} › {topic || "general chat"}
          </span>
        </div>
        <button type="button" className="chat-icon-btn chat-thread-close" onClick={onClose} aria-label="Close thread">
          <Icon name="close" />
        </button>
      </header>
      {error ? <p className="chat-error-text chat-pad">{error}</p> : null}
      <MessageList
        messages={messages}
        loaded={list !== undefined}
        foundOldest={list?.foundOldest ?? true}
        topics={false}
        inThread
        firstUnread={firstUnread}
        me={state.me}
        users={state.users}
        realmEmoji={realmEmoji}
        editPolicy={state.editPolicy}
        rewrite={chat.rewrite}
        actions={actions}
        onLoadOlder={onLoadOlder}
        onSeen={onSeen}
        empty={<p className="chat-muted chat-pad">No replies yet. Start the thread below.</p>}
      />
      <Composer
        draftKey={key}
        placeholder="Reply…"
        target={{ kind: "channel", streamId, topic }}
        users={users}
        me={state.me}
        realmEmoji={realmEmoji}
        rewrite={chat.rewrite}
        typingText={typingText(state, key)}
        onSend={(t, c) => chat.send(t, c).catch((e: unknown) => Promise.reject(chatFailure(e)))}
        onTyping={chat.typing}
        onUpload={(f) => chat.upload(f).catch((e: unknown) => Promise.reject(new Error(chatErrorMessage(e))))}
      />
    </aside>
  );
}

function SearchPane({
  chat,
  query,
  onOpen,
  onProfile,
}: {
  chat: ChatApi;
  query: string;
  onOpen(m: Message): void;
  onProfile(userId: number, anchor: DOMRect): void;
}) {
  const { state } = chat;
  const [results, setResults] = useState<Message[] | null>(null);
  const [error, setError] = useState("");
  const { lookup } = chat;
  useEffect(() => {
    let live = true;
    zulip
      .get<{ messages: Message[] }>("/messages", {
        anchor: "newest",
        num_before: SEARCH_PAGE,
        num_after: 0,
        narrow: buildNarrow({ kind: "search", query }, lookup),
        apply_markdown: true,
        client_gravatar: false,
      })
      .then((res) => live && setResults([...res.messages].toReversed()))
      .catch((e: unknown) => live && setError(chatErrorMessage(e)));
    return () => {
      live = false;
    };
  }, [query, lookup]);
  return (
    <>
      <header className="chat-head">
        <PhoneBack />
        <div className="chat-head-title chat-head-title--sub">
          <h2>
            <Icon name="search" /> Search
          </h2>
          <span className="chat-head-desc chat-muted">“{query}”{results ? ` · ${resultCount(results.length)}` : ""}</span>
        </div>
      </header>
      <div className="chat-search-results">
        {error ? <p className="chat-error-text chat-pad">{error}</p> : null}
        {results === null && !error ? <p className="chat-muted chat-pad">Searching</p> : null}
        {results?.length === 0 ? <p className="chat-muted chat-pad">No messages match. Try fewer words, or filters like in:channel, from:name, has:link.</p> : null}
        {results?.map((m) => {
          const sender = state.users[m.sender_id];
          const where =
            m.type === "stream"
              ? `#${state.streams[m.stream_id ?? 0]?.name ?? (typeof m.display_recipient === "string" ? m.display_recipient : "")} › ${m.subject || "general chat"}`
              : `Direct message with ${dmLabel(state, Array.isArray(m.display_recipient) ? m.display_recipient.map((r) => r.id).filter((id) => id !== state.me) : [])}`;
          return (
            <article key={m.id} className="chat-search-hit">
              <button type="button" className="chat-plain chat-search-where" onClick={() => onOpen(m)}>
                {where}
              </button>
              <div className="chat-search-row">
                <button type="button" className="chat-plain" onClick={(e) => onProfile(m.sender_id, e.currentTarget.getBoundingClientRect())}>
                  <Avatar name={sender?.full_name ?? m.sender_full_name} url={avatarUrl(sender?.avatar_url ?? m.avatar_url, chat.rewrite)} size={32} />
                </button>
                <div className="chat-msg-main">
                  <div className="chat-msg-head">
                    <span className="chat-msg-name">{sender?.full_name ?? m.sender_full_name}</span>
                    <span className="chat-msg-time">
                      {formatDay(m.timestamp)} {formatTime(m.timestamp)}
                    </span>
                  </div>
                  <RenderedHtml html={sanitizeHtml(m.match_content ?? m.content, chat.rewrite)} />
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
