import type { IconName } from "../ui";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A compact age: "now", "5m", "3h" today, the time of day for yesterday (its group says which day), then a short date. */
export function timeAgo(value: string, now: Date = new Date()): string {
  const then = new Date(value);
  if (Number.isNaN(then.getTime())) return "";
  const age = now.getTime() - then.getTime();
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (then.getTime() >= startOfToday) return `${Math.floor(age / HOUR)}h`;
  if (then.getTime() >= startOfToday - DAY) return then.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const sameYear = then.getFullYear() === now.getFullYear();
  return then.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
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
