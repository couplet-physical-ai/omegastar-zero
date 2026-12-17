import { useState } from "react";

import { useCan } from "../../ui";
import { Icon } from "./parts";
import type { Subscription } from "./zulip";

/** The channel header's Mute and Leave (when you are in it), and Archive for chat admins. */
export function ChannelActions({
  sub,
  archivable,
  onMute,
  onLeave,
  onArchive,
}: {
  sub: Subscription | undefined;
  /** The view is a channel the app knows, joined or listed. */
  archivable: boolean;
  onMute(streamId: number, muted: boolean): void;
  onLeave(name: string): Promise<void>;
  onArchive(): void;
}) {
  const [leaving, setLeaving] = useState(false);
  const canArchive = useCan()("chat:admin") && archivable;
  if (!sub && !canArchive) return null;
  return (
    <div className="chat-head-actions">
      {sub?.subscriber_count !== undefined ? (
        <span className="chat-muted chat-small chat-members" title="Members">
          <Icon name="users" size={14} /> {sub.subscriber_count}
        </span>
      ) : null}
      {sub ? (
        <>
          <button type="button" className="ui-btn ui-btn--sm" onClick={() => onMute(sub.stream_id, !sub.is_muted)} aria-pressed={sub.is_muted} aria-label={sub.is_muted ? "Muted" : "Mute"}>
            <Icon name={sub.is_muted ? "bellOff" : "bell"} size={14} /> <span className="chat-head-label">{sub.is_muted ? "Muted" : "Mute"}</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn--sm"
            disabled={leaving}
            aria-label="Leave"
            onClick={() => {
              setLeaving(true);
              onLeave(sub.name).catch(() => setLeaving(false));
            }}
          >
            <Icon name="leave" size={14} /> <span className="chat-head-label">Leave</span>
          </button>
        </>
      ) : null}
      {canArchive ? (
        <button type="button" className="ui-btn ui-btn--sm" aria-label="Archive channel" onClick={onArchive}>
          <Icon name="archive" size={14} /> <span className="chat-head-label">Archive</span>
        </button>
      ) : null}
    </div>
  );
}
