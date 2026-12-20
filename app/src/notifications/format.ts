import { formatAgo } from "../modules/erp/format";
import type { IconName } from "../ui";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** When a notification arrived, in the words every module uses: "just now", "5 min ago", "3 h ago", "yesterday", then a date. */
export function timeAgo(value: string, now: Date = new Date()): string {
  if (Number.isNaN(new Date(value).getTime())) return "";
  return formatAgo(value, undefined, now);
}

export type DayGroup = "Today" | "Yesterday" | "Earlier";

/** Which day group a time falls in, by the local calendar. Unreadable times count as earlier. */
export function dayGroup(value: string, now: Date = new Date()): DayGroup {
  const then = new Date(value).getTime();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (then >= startOfToday) return "Today";
  if (then >= startOfToday - DAY) return "Yesterday";
  return "Earlier";
}

/** Items split into Today, Yesterday and Earlier, keeping their order and leaving out empty groups. */
export function groupByDay<T extends { created_at: string }>(items: readonly T[], now: Date = new Date()): Array<{ label: DayGroup; items: T[] }> {
  const groups: Array<{ label: DayGroup; items: T[] }> = [
    { label: "Today", items: [] },
    { label: "Yesterday", items: [] },
    { label: "Earlier", items: [] },
  ];
  for (const item of items) groups.find((group) => group.label === dayGroup(item.created_at, now))?.items.push(item);
  return groups.filter((group) => group.items.length > 0);
}

const KIND_ICONS: Record<string, IconName> = {
  chat: "chat",
  connections: "link",
  docs: "doc",
  passwords: "lock",
  access: "shield",
};

/** The icon for a notification kind such as `chat.mention`, by its module. */
export const kindIcon = (kind: string): IconName => KIND_ICONS[kind.split(".")[0] ?? ""] ?? "bell";

/** The subtitle a row shows: none when the body already says the same (an assignment repeats the task title). */
export function shownSubtitle(item: { subtitle?: string | null; body?: string | null }): string | null {
  const subtitle = item.subtitle?.trim() ?? "";
  if (subtitle === "" || subtitle === (item.body ?? "").trim()) return null;
  return item.subtitle ?? null;
}

/** The body a row shows: none when the title already names it (`Ada shared Plan with you` over `Plan`). */
export function shownBody(item: { title: string; body?: string | null }): string | null {
  const body = item.body?.trim() ?? "";
  if (body === "" || item.title.includes(body)) return null;
  return item.body ?? null;
}
