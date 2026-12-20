import { useState } from "react";

import { useCan } from "../../ui";
import { ActionSheet, Icon, type SheetAction, usePhone } from "./parts";
import type { Subscription } from "./zulip";

/**
 * The channel header's Mute and Leave (when you are in it), and Archive for chat admins.
 * On a phone they sit behind one button that opens them in a bottom sheet.
 */
export function ChannelActions({
  sub,
  description,
  archivable,
  onMute,
  onLeave,
  onArchive,
}: {
  sub: Subscription | undefined;
  /** The channel's description as text; a phone shows it in the sheet, since its header has no room for it. */
  description?: string;
  /** The view is a channel the app knows, joined or listed. */
  archivable: boolean;
  onMute(streamId: number, muted: boolean): void;
  onLeave(name: string): Promise<void>;
  onArchive(): void;
}) {
  const [leaving, setLeaving] = useState(false);
  const [sheet, setSheet] = useState(false);
  const phone = usePhone();
  const canArchive = useCan()("chat:admin") && archivable;
  if (!sub && !canArchive) return null;
  const leave = (channel: Subscription) => {
    setLeaving(true);
    onLeave(channel.name).catch(() => setLeaving(false));
  };

  if (phone) {
    const actions: SheetAction[] = [
      ...(sub
        ? [
            { label: sub.is_muted ? "Unmute channel" : "Mute channel", icon: sub.is_muted ? "bell" : "bellOff", onSelect: () => onMute(sub.stream_id, !sub.is_muted) },
            ...(leaving ? [] : [{ label: "Leave channel", icon: "leave", onSelect: () => leave(sub) }]),
          ]
        : []),
      ...(canArchive ? [{ label: "Archive channel", icon: "archive", onSelect: onArchive }] : []),
    ];
    return (
      <div className="chat-head-actions">
        <button type="button" className="chat-icon-btn chat-head-more" aria-label="Channel actions" aria-haspopup="dialog" onClick={() => setSheet(true)}>
          <Icon name="more" />
        </button>
        {sheet ? (
          <ActionSheet title={sub ? `#${sub.name}` : "Channel"} actions={actions} onClose={() => setSheet(false)}>
            {description ? <p className="chat-sheet-desc">{description}</p> : null}
            {sub?.subscriber_count !== undefined ? (
              <p className="chat-muted chat-sheet-note">
                {sub.subscriber_count} {sub.subscriber_count === 1 ? "member" : "members"}
                {sub.is_muted ? " · Muted" : ""}
              </p>
            ) : null}
          </ActionSheet>
        ) : null}
      </div>
    );
  }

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
          <button type="button" className="ui-btn ui-btn--sm" disabled={leaving} aria-label="Leave" onClick={() => leave(sub)}>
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
