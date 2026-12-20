// Request and answer bodies of the `meet.*` operations.

import { z } from "zod";

import { datetime, type IpAddr, ipAddr, serde, u32, uuid } from "../../core/index.ts";
import type { Health } from "../../lib/runtime/index.ts";

/** Whether a room is in use, waits for its time, or is over. */
export type RoomStatus = "open" | "scheduled" | "live" | "ended";
export const RoomStatus = {
  /** No schedule, or inside it, and nobody in the call. */
  Open: "open",
  Scheduled: "scheduled",
  Live: "live",
  Ended: "ended",
} as const satisfies Record<string, RoomStatus>;

/** A meeting room. Timestamps are chrono's `DateTime<Utc>` text. */
export interface Room {
  id: string;
  /** The Jitsi room name. */
  slug: string;
  title: string;
  created_by: string;
  /** Whether people without an account may join from the link, once someone signed in is in the call. */
  guests_allowed: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
  /** The link to share, `https://<domain>/meet/<slug>`; null while meetings are off. */
  link: string | null;
  /** People in the call now; null when the meeting service cannot be asked. */
  participants: number | null;
  status: RoomStatus;
}

export interface RoomPage {
  items: Room[];
  next_cursor: string | null;
}

/** What `status` lists. */
export type RoomFilter = "live" | "scheduled" | "ended";
export const ROOM_FILTERS: readonly RoomFilter[] = ["live", "scheduled", "ended"];

/** `RoomFilter`: the unit enum serde reads from `status`. */
// `.openapi("RoomFilter")` makes the query's `status` a `$ref` to the `RoomFilter` component, as utoipa wrote it.
export const RoomFilterSchema = serde(
  z.enum(["live", "scheduled", "ended"]).describe("What `status` lists.").openapi("RoomFilter"),
  { name: "RoomFilter" },
);

/** `ListParams`, the query of `meet.rooms_list` (`Query<ListParams>`, every field an `Option`). */
export const ListParams = serde(
  z.object({
    /** Only rooms in a call now, waiting for their start, or past their end. */
    // `.meta` (not `.openapi`) keeps the serde meta.
    status: RoomFilterSchema.meta({
      param: { description: "Only rooms in a call now, waiting for their start, or past their end." },
    }).nullish(),
    /** Page size, 1 to 200 (default 50). */
    limit: u32().nullish().describe("Page size, 1 to 200 (default 50)."),
    /** `next_cursor` of the previous page. */
    cursor: z.string().nullish().describe("`next_cursor` of the previous page."),
  }),
  { name: "ListParams" },
);
export type ListParams = z.output<typeof ListParams>;

/** `RoomCreate` (`deny_unknown_fields`). */
export const RoomCreate = serde(
  z.strictObject({
    title: z.string(),
    /** The room name: 1 to 64 lowercase letters, digits, `-` and `_`. Made from the title when absent. */
    slug: z
      .string()
      .nullish()
      .describe("The room name: 1 to 64 lowercase letters, digits, `-` and `_`. Made from the title when absent."),
    starts_at: datetime().nullish(),
    ends_at: datetime().nullish(),
    /** Default true. */
    guests_allowed: z.boolean().nullish().describe("Default true."),
    /** A chat channel to post the link to, as the caller. */
    chat_channel: z.string().nullish().describe("A chat channel to post the link to, as the caller."),
    /** The topic for `chat_channel`; the title when absent. */
    chat_topic: z.string().nullish().describe("The topic for `chat_channel`; the title when absent."),
  }),
  { name: "RoomCreate" },
);
export type RoomCreate = z.output<typeof RoomCreate>;

/** The new room, and whether its link reached chat (`#[serde(flatten)] room`). */
export interface RoomCreated extends Room {
  /** Null without `chat_channel`. */
  chat_posted: boolean | null;
}

/**
 * `RoomUpdate` (`deny_unknown_fields`). For `starts_at` and `ends_at`, an absent key is "leave it"
 * (Rust `None`, `undefined` here) and `null` is "clear it" (`Some(None)`, `null` here), as the `present`
 * deserializer (serde `doubleOption`) reads them.
 */
export const RoomUpdate = serde(
  z.strictObject({
    title: z.string().nullish(),
    guests_allowed: z.boolean().nullish(),
    /** A time, or null to clear it. */
    starts_at: serde(datetime().nullish().describe("A time, or null to clear it.").openapi({ format: "date-time" }), {
      doubleOption: true,
    }),
    /** A time, or null to clear it. */
    ends_at: serde(datetime().nullish().describe("A time, or null to clear it.").openapi({ format: "date-time" }), {
      doubleOption: true,
    }),
  }),
  { name: "RoomUpdate" },
);
export type RoomUpdate = z.output<typeof RoomUpdate>;

/** A personal link into the call. */
export interface JoinLink {
  /** Opens the call as the caller. It carries their token: do not share it. */
  url: string;
  room: string;
  moderator: boolean;
  expires_at: string;
}

/**
 * `InviteRequest` uses `deny_unknown_fields`. Both lists use `#[serde(default)]`, so missing keys become empty.
 * Null list values are refused.
 */
export const InviteRequest = serde(
  z.strictObject({
    /** Email addresses; people with an account here get a notification. */
    emails: z
      .array(z.string())
      .default([])
      .describe("Email addresses; people with an account here get a notification."),
    /** People ids to notify. */
    people: z.array(uuid()).default([]).describe("People ids to notify."),
  }),
  { name: "InviteRequest" },
);
export type InviteRequest = z.output<typeof InviteRequest>;

export interface Invited {
  /** The link to share. */
  link: string;
  /** People who got a notification. */
  notified: string[];
  /** Addresses with no account here: send them the link yourself. */
  share_with: string[];
}

/** The meeting service as the runtime sees it. */
export type ServiceState = "missing" | "stopped" | "starting" | "ready" | "unknown";

export const ServiceState = {
  /** `impl From<Option<Health>> for ServiceState`; `null` is "the runtime did not answer". */
  from(health: Health | null): ServiceState {
    switch (health) {
      case "Missing":
        return "missing";
      case "Stopped":
        return "stopped";
      case "Starting":
        return "starting";
      case "Ready":
        return "ready";
      default:
        return "unknown";
    }
  },
};

export interface MeetStatus {
  enabled: boolean;
  domain: string | null;
  /** `https://meet.<domain>` while on. */
  url: string | null;
  service: ServiceState;
  /** The web app answers. */
  web: boolean;
  /** The video bridge reports healthy. */
  bridge: boolean;
  /** A `u64`: a number, or raw JSON text beyond 2^53. */
  conferences: unknown;
  participants: unknown;
  /** The UDP port media uses; it must be open to the server. */
  media_port: number;
  turn: boolean;
  advertise_ips: IpAddr[];
  /** Firewall advice, for admins. */
  advice: string[];
}

/** `EnableRequest` (`deny_unknown_fields`). */
export const EnableRequest = serde(
  z.strictObject({
    /** Adds a TURN server on TCP 3478 for people on networks that block UDP. */
    turn: z.boolean().nullish().describe("Adds a TURN server on TCP 3478 for people on networks that block UDP."),
    /** Addresses the bridge tells browsers to send media to; an empty list goes back to the found ones. */
    advertise_ips: z
      .array(ipAddr())
      .nullish()
      .describe(
        "Addresses the bridge tells browsers to send media to, such as a cloud server's public IP.\n" +
          "An empty list goes back to the found ones.",
      ),
  }),
  { name: "EnableRequest" },
);
export type EnableRequest = z.output<typeof EnableRequest>;

/** The query of the token hook. */
export const AuthQuery = serde(z.object({ room: z.string() }), { name: "AuthQuery" });
export type AuthQuery = z.output<typeof AuthQuery>;
