import { z } from "zod";

import { bool, deserializeValue, F64, serde, string, u32 } from "../../core/index.ts";

/** What a notification is about. Each kind maps to one preference switch. */
export const Kind = {
  ChatDirect: "chat.direct",
  ChatMention: "chat.mention",
  ChatFollowed: "chat.followed",
  /** A connection request waits for your approval. */
  ConnectionRequest: "connections.request",
  ConnectionApproved: "connections.approved",
  ConnectionDenied: "connections.denied",
  /** Someone waits for an admin to give them Shared access. */
  PasswordsWaiting: "passwords.waiting",
  PasswordsShared: "passwords.shared",
  DocsComment: "docs.comment",
  DocsMention: "docs.mention",
  DocsShare: "docs.share",
  DocsAccessRequest: "docs.access_request",
  DocsWatch: "docs.watch",
  AccessRole: "access.role",
  Test: "notify.test",
  /** A new server release, or how an update ended; admins only. */
  ServerUpdate: "server.update",
  /** From a service module, through `notify.send`. */
  Module: "module",
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

/** Every kind, in declaration order (the order utoipa lists the enum values). */
export const KINDS: readonly Kind[] = Object.values(Kind);

/** `Kind::as_str`: the serde spelling. */
export function kindAsStr(kind: Kind): string {
  return kind;
}

/** The iOS notification category, which decides the actions a banner offers. */
export const Category = {
  /** Reply inline and Mark as read. */
  ChatMessage: "CHAT_MESSAGE",
  /** Approve and Deny; the payload carries `omz.data.request_id`. */
  ConnectionRequest: "CONNECTION_REQUEST",
  Generic: "GENERIC",
} as const;
export type Category = (typeof Category)[keyof typeof Category];

/** `Kind::category`: the notification category the app registers actions for. */
export function kindCategory(kind: Kind): Category {
  switch (kind) {
    case Kind.ChatDirect:
    case Kind.ChatMention:
    case Kind.ChatFollowed:
      return Category.ChatMessage;
    case Kind.ConnectionRequest:
      return Category.ConnectionRequest;
    case Kind.ConnectionApproved:
    case Kind.ConnectionDenied:
    case Kind.PasswordsWaiting:
    case Kind.PasswordsShared:
    case Kind.DocsComment:
    case Kind.DocsMention:
    case Kind.DocsShare:
    case Kind.DocsAccessRequest:
    case Kind.DocsWatch:
    case Kind.AccessRole:
    case Kind.Test:
    case Kind.ServerUpdate:
    case Kind.Module:
      return Category.Generic;
  }
}

/** Where a chat notification points, so the app can reply without opening the conversation. */
export type ChatTarget =
  /** Rust `i64` ids, exact (`bigint`). */
  | { type: "stream"; stream_id: bigint; topic: string }
  | {
      type: "private";
      /** Chat addresses of the other people in the conversation. */
      recipients: string[];
      /** Chat user ids of the other people in the conversation. */
      user_ids: bigint[];
    };

/** A notification for one person, as other modules hand it to `send`. */
export interface Notification {
  kind: Kind;
  title: string;
  /** The second bold line of the banner. */
  subtitle: string | null;
  body: string;
  /** App path the notification opens, such as `/chat/channel/12/topic/Q1%20roadmap`. */
  url: string;
  /** The person who caused it (a uuid). */
  actor: string | null;
  /** Groups banners on the device. */
  thread: string | null;
  /** Overrides the category that follows from `kind`. */
  category: Category | null;
  chat: ChatTarget | null;
  /** Extra fields for the app, sent as `omz.data`; `null` is `Value::Null`. */
  data: unknown;
}

/** `Notification::new`: a notification with only the required fields set. */
export function newNotification(kind: Kind, title: string, body: string, url: string): Notification {
  return {
    kind,
    title,
    subtitle: null,
    body,
    url,
    actor: null,
    thread: null,
    category: null,
    chat: null,
    data: null,
  };
}

/** `Notification::new` under its Rust path, so `Notification.new(…)` reads like the Rust code. */
export const Notification = { new: newNotification } as const;

/** The person behind a notification. */
export interface PersonRef {
  id: string;
  email: string;
  name: string;
}

/**
 * One row of a person's notification inbox.
 * Keys are created in the wire order: id, kind, title, subtitle, body, url, actor (absent when none),
 * data, created_at, read_at. Timestamps are chrono RFC 3339 text, never a `Date`.
 */
export interface InboxItem {
  id: string;
  /** The notification kind, such as `chat.mention`. */
  kind: string;
  title: string;
  subtitle: string | null;
  body: string;
  url: string;
  actor?: PersonRef;
  /** Extra fields, such as `request_id` for connection requests. */
  data: unknown;
  created_at: string;
  read_at: string | null;
}

export const Platform = { Ios: "ios" } as const;
export type Platform = (typeof Platform)[keyof typeof Platform];

/** Which Apple push gateway a device token belongs to. */
export const Environment = { Sandbox: "sandbox", Production: "production" } as const;
export type Environment = (typeof Environment)[keyof typeof Environment];

/** `Environment::default()`. */
export const DEFAULT_ENVIRONMENT: Environment = Environment.Production;

/** `Environment::as_str`. */
export function environmentAsStr(environment: Environment): string {
  return environment;
}

/** `Environment::parse`: anything but `sandbox` is production. */
export function parseEnvironment(text: string): Environment {
  return text === "sandbox" ? Environment.Sandbox : Environment.Production;
}

/** A phone that receives the person's push notifications. Keys in wire order. */
export interface Device {
  id: string;
  platform: Platform;
  /** The APNs device token, hex. */
  token: string;
  bundle_id: string;
  environment: Environment;
  name: string | null;
  created_at: string;
  updated_at: string;
}

/** Times when pushes wait silently in the inbox. */
export interface QuietHours {
  /** `HH:MM`, local to `tz`. */
  start: string;
  /** `HH:MM`, local to `tz`; earlier than `start` means the window spans midnight. */
  end: string;
  /** IANA time zone such as `Europe/Berlin`. */
  tz: string;
}

/** Which kinds may push to the person's devices. The inbox always gets every notification. */
export interface Preferences {
  chat_direct: boolean;
  chat_mention: boolean;
  chat_followed: boolean;
  connections: boolean;
  docs: boolean;
  passwords: boolean;
  access: boolean;
  /** Notifications from service modules. */
  modules: boolean;
  /** New server releases and how updates ended (admins). */
  server: boolean;
  /** Absent on the wire when `None` (`skip_serializing_if`). */
  quiet_hours?: QuietHours;
}

/** `Preferences::default()`: everything pushes, no quiet hours. */
export function defaultPreferences(): Preferences {
  return {
    chat_direct: true,
    chat_mention: true,
    chat_followed: true,
    connections: true,
    docs: true,
    passwords: true,
    access: true,
    modules: true,
    server: true,
  };
}

/** `Preferences::allows`: whether the person wants pushes of `kind`. Test notifications always push. */
export function preferencesAllows(preferences: Preferences, kind: Kind): boolean {
  switch (kind) {
    case Kind.ChatDirect:
      return preferences.chat_direct;
    case Kind.ChatMention:
      return preferences.chat_mention;
    case Kind.ChatFollowed:
      return preferences.chat_followed;
    case Kind.ConnectionRequest:
    case Kind.ConnectionApproved:
    case Kind.ConnectionDenied:
      return preferences.connections;
    case Kind.PasswordsWaiting:
    case Kind.PasswordsShared:
      return preferences.passwords;
    case Kind.DocsComment:
    case Kind.DocsMention:
    case Kind.DocsShare:
    case Kind.DocsAccessRequest:
    case Kind.DocsWatch:
      return preferences.docs;
    case Kind.AccessRole:
      return preferences.access;
    case Kind.Module:
      return preferences.modules;
    case Kind.ServerUpdate:
      return preferences.server;
    case Kind.Test:
      return true;
  }
}

/** Preferences serialized as serde does: struct order, `quiet_hours` only when set. */
export function preferencesJson(preferences: Preferences): Preferences {
  const out: Preferences = {
    chat_direct: preferences.chat_direct,
    chat_mention: preferences.chat_mention,
    chat_followed: preferences.chat_followed,
    connections: preferences.connections,
    docs: preferences.docs,
    passwords: preferences.passwords,
    access: preferences.access,
    modules: preferences.modules,
    server: preferences.server,
  };
  if (preferences.quiet_hours) {
    const { start, end, tz } = preferences.quiet_hours;
    out.quiet_hours = { start, end, tz };
  }
  return out;
}

/** Query of the inbox listing. */
export interface InboxQuery {
  /** Only unread notifications. */
  unread?: boolean | undefined;
  limit?: number | undefined;
  /** `next_cursor` of the previous page. */
  cursor?: string | undefined;
}

// serde: the Rust types as zod schemas for core's serde layer (zod keys are the wire names, in field order).

/** `Value::as_object`: a JSON object, not an array, an `F64` or a raw big integer (which are JS objects too). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

// Add `.meta({ id })` last so embedded schemas become OpenAPI `$ref`s, matching utoipa.
// Zod drops `id` when cloning metadata, and `.openapi(…)` drops the serde metadata.

/** `Platform`. */
export const PlatformSchema = serde(z.enum([Platform.Ios]), { name: "Platform" }).meta({ id: "Platform" });

/** `Environment`. */
export const EnvironmentSchema = serde(
  z.enum([Environment.Sandbox, Environment.Production]).describe("Which Apple push gateway a device token belongs to."),
  { name: "Environment" },
).meta({ id: "Environment" });

/** `QuietHours`: `#[serde(deny_unknown_fields)]`. */
export const QuietHoursSchema = serde(
  z
    .strictObject({
      start: string().describe("`HH:MM`, local to `tz`."),
      end: string().describe("`HH:MM`, local to `tz`; earlier than `start` means the window spans midnight."),
      tz: string().describe("IANA time zone such as `Europe/Berlin`."),
    })
    .describe("Times when pushes wait silently in the inbox."),
  { name: "QuietHours" },
).meta({ id: "QuietHours" });

/** `Preferences`: `#[serde(default, deny_unknown_fields)]`; a missing switch is `Preferences::default()`'s. */
export const PreferencesSchema = serde(
  z
    .strictObject({
      chat_direct: bool().default(true),
      chat_mention: bool().default(true),
      chat_followed: bool().default(true),
      connections: bool().default(true),
      docs: bool().default(true),
      passwords: bool().default(true),
      access: bool().default(true),
      modules: bool().default(true).describe("Notifications from service modules."),
      server: bool().default(true).describe("New server releases and how updates ended (admins)."),
      quiet_hours: QuietHoursSchema.nullish(),
    })
    .describe("Which kinds may push to the person's devices. The inbox always gets every notification."),
  { name: "Preferences", default: true },
);

/** `Query<InboxQuery>`. */
export const InboxQuerySchema = serde(
  z.object({
    unread: bool().nullish().describe("Only unread notifications."),
    limit: u32().nullish(),
    cursor: string().nullish().describe("`next_cursor` of the previous page."),
  }),
  { name: "InboxQuery" },
);

/** `Preferences` from a deserialized `PreferencesSchema`, in serde's field order. */
export function preferencesOf(input: z.output<typeof PreferencesSchema>): Preferences {
  const { quiet_hours, ...switches } = input;
  const preferences: Preferences = switches;
  if (quiet_hours !== null && quiet_hours !== undefined) {
    preferences.quiet_hours = quiet_hours;
  }
  return preferencesJson(preferences);
}

/** `serde_json::from_value::<Preferences>`. Throws `SerdeError`. */
export function deserializePreferences(value: unknown): Preferences {
  return preferencesOf(deserializeValue(value, PreferencesSchema));
}
