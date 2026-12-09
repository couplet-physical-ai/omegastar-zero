import type { Message } from "./zulip";

export type Row =
  | { kind: "day"; key: string; timestamp: number }
  | { kind: "topic"; key: string; streamId: number; topic: string }
  | { kind: "unread"; key: string }
  | { kind: "message"; key: string; id: number; grouped: boolean };

const GROUP_SECONDS = 5 * 60;

export interface RowOptions {
  /** Show a topic header whenever the topic changes (channel views). */
  topics: boolean;
  /** Id of the first unread message when the view opened; a divider goes above it. */
  firstUnread?: number;
  dayOf(seconds: number): string;
}

/** Flattens a message list into virtual rows: day dividers, topic headers, the unread divider and messages. */
export function buildRows(messages: Message[], options: RowOptions): Row[] {
  const rows: Row[] = [];
  let prev: Message | undefined;
  let prevDay = "";
  let prevTopic: string | undefined;
  for (const m of messages) {
    const day = options.dayOf(m.timestamp);
    let breakGroup = false;
    if (day !== prevDay) {
      rows.push({ kind: "day", key: `day:${day}:${m.id}`, timestamp: m.timestamp });
      prevDay = day;
      breakGroup = true;
    }
    const topic = m.subject.toLowerCase();
    if (options.topics && m.stream_id !== undefined && (topic !== prevTopic || breakGroup)) {
      rows.push({ kind: "topic", key: `topic:${m.id}`, streamId: m.stream_id, topic: m.subject });
      prevTopic = topic;
      breakGroup = true;
    }
    if (options.firstUnread !== undefined && m.id === options.firstUnread) {
      rows.push({ kind: "unread", key: "unread" });
      breakGroup = true;
    }
    const grouped =
      !breakGroup &&
      prev !== undefined &&
      prev.sender_id === m.sender_id &&
      prev.subject === m.subject &&
      m.timestamp - prev.timestamp < GROUP_SECONDS;
    rows.push({ kind: "message", key: `m:${m.id}`, id: m.id, grouped });
    prev = m;
  }
  return rows;
}

/** Index of the row to land on when a view opens: the unread divider, else the last row. */
export function landingIndex(rows: Row[]): number {
  const unread = rows.findIndex((r) => r.kind === "unread");
  return unread >= 0 ? unread : rows.length - 1;
}
