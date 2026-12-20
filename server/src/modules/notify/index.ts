// Notifications: a per-person inbox, live server-sent events and Apple push delivery.
//
// Other modules call `send`. It writes the inbox row and notifies the person's open apps.
// The event stream is `/api/v1/notify/events`. Pushes use an HTTP/2 ES256 APNs token.
// Preferences and quiet hours can defer pushes, but the inbox row is always written.
// A failed push never fails the caller.
//
// Chat notifications use the daemon as Zulip's push bouncer.
// Zulip decides which messages merit a push, including direct messages, mentions and replies in followed topics.
// It sends notifications only while the person is away and has not read them.
//
// A self-hosted Zulip sends those pushes to the bouncer's `remotes/` API in `bouncer.ts`.
// The daemon handles delivery through the inbox, events, APNs and preferences.
// Zulip offers pushes only to people with a registered push token.
// When a person registers a phone or opens the live stream, the daemon registers their id in hex as a stand-in token.
// The bouncer maps Zulip's user id to the person.

import { Migrator, type ModuleSpec } from "../../core/index.ts";
import { routes } from "./handlers.ts";
import notify10000 from "./migrations/10000_notify.sql" with { type: "text" };
import { openapi } from "./openapi.ts";
import { ID } from "./send.ts";

export { URL_SETTING as APNS_URL_SETTING } from "./apns.ts";
export { serve as serveBouncer } from "./bouncer.ts";
export * as bouncer from "./bouncer.ts";
export { Category, type ChatTarget, type InboxItem, Kind, Notification } from "./model.ts";
export * as model from "./model.ts";
export { nameOf, personByEmail, STOP_GRACE_MS, send, stop } from "./send.ts";

/** Module id, also the prefix of its permissions. */
export { ID };

/** Migrations of this module, versions 10000 to 10999. */
export const MIGRATOR = Migrator.fromFiles({ "10000_notify.sql": notify10000 });

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Notifications",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
