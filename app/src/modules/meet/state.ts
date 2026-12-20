/** Where a room stands, as the server reports it. */
export type RoomStatus = "open" | "scheduled" | "live" | "ended";

export interface Room {
  id: string;
  slug: string;
  title: string;
  created_by: string;
  guests_allowed: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
  /** `https://<domain>/meet/<slug>`, the link to share; null while meetings are off. */
  link: string | null;
  /** People in the call now; null when the server cannot tell. */
  participants: number | null;
  status: RoomStatus;
}

export interface RoomPage {
  items: Room[];
  next_cursor: string | null;
}

export interface JoinLink {
  url: string;
  room: string;
  moderator: boolean;
  expires_at: string;
}

export interface MeetStatus {
  enabled: boolean;
  domain: string | null;
  url: string | null;
  service: "missing" | "stopped" | "starting" | "ready" | "unknown";
  web: boolean;
  bridge: boolean;
  conferences: number | null;
  participants: number | null;
  media_port: number;
  turn: boolean;
  advertise_ips: string[];
  advice: string[];
}

/** What the page shows instead of rooms. */
export type Gate = "rooms" | "no_domain" | "off";

export function gateOf(status: Pick<MeetStatus, "enabled" | "domain">): Gate {
  if (status.enabled) return "rooms";
  return status.domain ? "off" : "no_domain";
}

export interface Groups {
  live: Room[];
  upcoming: Room[];
  open: Room[];
  ended: Room[];
}

const time = (value: string | null): number => (value ? Date.parse(value) : 0);

/** Rooms by where they stand: busiest calls first, then the next to start, the newest open rooms, the latest ended. */
export function groupRooms(rooms: readonly Room[]): Groups {
  const pick = (status: RoomStatus) => rooms.filter((room) => room.status === status);
  return {
    live: pick("live").toSorted((a, b) => (b.participants ?? 0) - (a.participants ?? 0) || time(b.created_at) - time(a.created_at)),
    upcoming: pick("scheduled").toSorted((a, b) => time(a.starts_at) - time(b.starts_at)),
    open: pick("open").toSorted((a, b) => time(b.created_at) - time(a.created_at)),
    ended: pick("ended").toSorted((a, b) => time(b.ends_at) - time(a.ends_at)),
  };
}

const ROOM_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The room a link asks to join with `?join=<name>`, such as after signing in from a meeting link. */
export function linkedJoin(search: string): string | null {
  const wanted = new URLSearchParams(search).get("join");
  return wanted && ROOM_NAME.test(wanted) ? wanted : null;
}

/**
 * The join link for the call frame inside the app: Jitsi's own page that offers its mobile app is turned off,
 * so a phone joins in the frame at once. The link people copy or open in a new window stays as it is.
 */
export function framedJoin(url: string): string {
  const at = url.indexOf("#");
  const base = at === -1 ? url : url.slice(0, at);
  const hash = at === -1 ? "" : url.slice(at + 1);
  const params = hash.split("&").filter((part) => part !== "" && !part.startsWith("config.disableDeepLinking="));
  params.push("config.disableDeepLinking=true");
  return `${base}#${params.join("&")}`;
}

const startOfDay = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

const RELATIVE_DAYS: ReadonlySet<string> = new Set(["Today", "Tomorrow", "Yesterday"]);

/** `Today`, `Tomorrow`, `Yesterday`, or the weekday and date. */
export function dayLabel(at: Date, now: Date, locale?: string): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  return at.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
}

export function clock(at: Date, locale?: string): string {
  return at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

/** The line under a room's title: who and how many for a live call, when for the rest. */
export function roomMeta(room: Room, maker: string | undefined, now: Date, locale?: string): string {
  const by = maker ? ` by ${maker}` : "";
  switch (room.status) {
    case "live": {
      const count = room.participants ?? 0;
      return `Started${by} · ${count} in the call`;
    }
    case "scheduled": {
      const at = new Date(time(room.starts_at));
      return `${dayLabel(at, now, locale)} ${clock(at, locale)}${room.guests_allowed ? "" : " · members only"}`;
    }
    case "ended": {
      if (!room.ends_at) return "Ended";
      const day = dayLabel(new Date(time(room.ends_at)), now, locale);
      return `Ended ${RELATIVE_DAYS.has(day) ? day.toLowerCase() : day}`;
    }
    case "open":
      return `Made${by}${room.guests_allowed ? "" : " · members only"}`;
  }
}

/** `meet.example.com/weekly-review` from a join or share link, without the token. */
export function shownLink(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/** A `datetime-local` value as an instant, or null when empty or not a time. */
export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** What the app asks for when a room is made. */
export interface NewRoom {
  title: string;
  guests_allowed: boolean;
  starts_at?: string;
}

export function newRoom(title: string, guests: boolean, startsAt: string): NewRoom {
  const starts = fromLocalInput(startsAt);
  return { title: title.trim(), guests_allowed: guests, ...(starts ? { starts_at: starts } : {}) };
}

/** Whether `me` may change `room`: they made it, or they administer meetings. */
export function mayChange(room: Pick<Room, "created_by">, me: { id: string; permissions: readonly string[]; roles: readonly string[] }): boolean {
  return room.created_by === me.id || me.roles.includes("admin") || me.permissions.includes("meet:admin");
}
