import type { IconName } from "../ui";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A compact age: "now", "5m", "3h", "Yesterday", then a short date. */
export function timeAgo(value: string, now: Date = new Date()): string {
  const then = new Date(value);
  if (Number.isNaN(then.getTime())) return "";
  const age = now.getTime() - then.getTime();
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (then.getTime() >= startOfToday) return `${Math.floor(age / HOUR)}h`;
  if (then.getTime() >= startOfToday - DAY) return "Yesterday";
  const sameYear = then.getFullYear() === now.getFullYear();
  return then.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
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
