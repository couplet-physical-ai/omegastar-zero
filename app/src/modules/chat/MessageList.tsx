import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { type MessageActions, MessageItem } from "./MessageItem";
import { Icon, dayKey, formatDay } from "./parts";
import { type Row, buildRows, landingIndex } from "./rows";
import type { EditPolicy } from "./reducer";
import type { RewriteOptions } from "./sanitize";
import { useVirtualRows } from "./virtual";
import type { Message, User } from "./zulip";

interface Props {
  messages: Message[];
  loaded: boolean;
  foundOldest: boolean;
  topics: boolean;
  inThread: boolean;
  firstUnread?: number;
  me: number;
  users: Record<number, User>;
  realmEmoji: Record<string, string>;
  editPolicy?: EditPolicy;
  rewrite: RewriteOptions;
  unreadTopics?: Record<string, number>;
  actions: MessageActions;
  onLoadOlder(): Promise<void>;
  onSeen(ids: number[]): void;
  empty: ReactNode;
}

const NEAR_BOTTOM = 120;

export function estimateRow(row: Row | undefined): number {
  if (!row) return 48;
  if (row.kind === "message") return row.grouped ? 26 : 58;
  if (row.kind === "topic") return 40;
  return 36;
}

/** A virtualized conversation: only rows near the viewport are in the DOM. Mount one per conversation. */
export function MessageList(props: Props) {
  const { messages, actions, onLoadOlder, onSeen, foundOldest } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(
    () => buildRows(messages, { topics: props.topics, firstUnread: props.firstUnread, dayOf: dayKey }),
    [messages, props.topics, props.firstUnread],
  );
  const keys = useMemo(() => rows.map((r) => r.key), [rows]);
  const estimate = useMemo(() => (i: number) => estimateRow(rows[i]), [rows]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const virtual = useVirtualRows({ keys, estimate, scrollRef });
  const { starts, total } = virtual;
  const atBottom = useRef(true);
  const landed = useRef(false);
  const lastSeen = useRef("");
  const anchor = useRef<{ key: string; offset: number; firstKey: string } | null>(null);
  const loadingOlder = useRef(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [showJump, setShowJump] = useState(false);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || rows.length === 0) return;
    if (!landed.current) {
      landed.current = true;
      const index = landingIndex(rows);
      if (rows[index]?.kind === "unread") {
        atBottom.current = false;
        el.scrollTop = Math.max(0, (starts[index] ?? 0) - 8);
      } else el.scrollTop = el.scrollHeight;
      return;
    }
    const saved = anchor.current;
    if (saved) {
      const index = keys.indexOf(saved.key);
      if (index >= 0 && keys[0] !== saved.firstKey) {
        anchor.current = null;
        el.scrollTop = (starts[index] ?? 0) + saved.offset;
        return;
      }
    }
    const last = messages[messages.length - 1];
    const lastKey = last ? `m:${last.id}` : "";
    const newOwn = last?.sender_id === props.me && lastKey !== lastSeen.current;
    lastSeen.current = lastKey;
    if (atBottom.current || newOwn) {
      atBottom.current = true;
      el.scrollTop = el.scrollHeight;
    }
  }, [rows, keys, starts, messages, props.me]);

  // The list gets shorter when the on-screen keyboard opens or the composer grows: the newest message stays in view.
  const keepBottom = useCallback((wrap: HTMLDivElement | null) => {
    if (!wrap || typeof ResizeObserver === "undefined") return;
    let height = wrap.clientHeight;
    const ro = new ResizeObserver(() => {
      if (wrap.clientHeight === height) return;
      height = wrap.clientHeight;
      const el = scrollRef.current;
      if (el && atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  const handleScroll = () => {
    virtual.onScroll();
    const el = scrollRef.current;
    if (!el) return;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    atBottom.current = fromBottom < NEAR_BOTTOM;
    setShowJump(fromBottom > 600);
    if (el.scrollTop < 600 && !foundOldest && !loadingOlder.current) {
      const index = virtual.seenFirst;
      const key = keys[index];
      if (key !== undefined) anchor.current = { key, offset: el.scrollTop - (starts[index] ?? 0), firstKey: keys[0] ?? "" };
      loadingOlder.current = true;
      setOlderBusy(true);
      void onLoadOlder().finally(() => {
        loadingOlder.current = false;
        setOlderBusy(false);
      });
    }
  };

  const seenIds: number[] = [];
  for (let i = virtual.seenFirst; i <= virtual.seenLast; i += 1) {
    const row = rows[i];
    if (row?.kind === "message") seenIds.push(row.id);
  }
  const seen = seenIds.join(",");
  useEffect(() => {
    if (!seen) return;
    const t = setTimeout(() => {
      if (document.hasFocus()) onSeen(seen.split(",").map(Number));
    }, 600);
    return () => clearTimeout(t);
  }, [seen, onSeen]);

  if (!props.loaded) {
    return <div className="chat-list chat-list-state chat-muted">Loading messages</div>;
  }
  if (messages.length === 0) {
    return <div className="chat-list chat-list-state">{props.empty}</div>;
  }

  const rendered: ReactNode[] = [];
  for (let i = virtual.first; i <= virtual.last; i += 1) {
    const row = rows[i];
    if (!row) continue;
    rendered.push(
      <div key={row.key} data-key={row.key} ref={virtual.measure} className="chat-row" style={{ transform: `translateY(${starts[i] ?? 0}px)` }}>
        {renderRow(row)}
      </div>,
    );
  }

  return (
    <div className="chat-list-wrap" ref={keepBottom}>
      <div className="chat-list" ref={scrollRef} onScroll={handleScroll} role="log" aria-label="Messages">
        <div className="chat-list-inner" style={{ height: total }}>
          {rendered}
        </div>
      </div>
      {olderBusy ? <div className="chat-list-more chat-muted">Loading older messages</div> : null}
      {showJump ? (
        <button
          type="button"
          className="chat-jump"
          onClick={() => {
            atBottom.current = true;
            const el = scrollRef.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          <Icon name="arrowDown" size={14} /> Jump to latest
        </button>
      ) : null}
    </div>
  );

  function renderRow(row: Row) {
    switch (row.kind) {
      case "day":
        return (
          <div className="chat-day">
            <span>{formatDay(row.timestamp)}</span>
          </div>
        );
      case "unread":
        return (
          <div className="chat-unread-divider">
            <span>New messages</span>
          </div>
        );
      case "topic": {
        const unread = props.unreadTopics?.[`t:${row.streamId}:${row.topic.toLowerCase()}`] ?? 0;
        return (
          <div className="chat-topic-row">
            <button type="button" className="chat-topic-name" onClick={() => actions.openThread(row.streamId, row.topic)}>
              {row.topic || "general chat"}
            </button>
            {unread ? <span className="chat-topic-unread chat-small">{unread} new</span> : null}
            <button type="button" className="chat-link" onClick={() => actions.openThread(row.streamId, row.topic)}>
              View thread
            </button>
          </div>
        );
      }
      case "message": {
        const m = byId.get(row.id);
        if (!m) return null;
        return (
          <MessageItem
            message={m}
            grouped={row.grouped}
            me={props.me}
            users={props.users}
            realmEmoji={props.realmEmoji}
            editPolicy={props.editPolicy}
            rewrite={props.rewrite}
            inThread={props.inThread}
            actions={actions}
          />
        );
      }
    }
  }
}
