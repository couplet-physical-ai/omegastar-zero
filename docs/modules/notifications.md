# Notifications

Notifications gives every person an inbox, a live stream of what lands in it, and push alerts on their iPhone. Other modules hand it what happened: a direct message, a mention, an access request, a comment on your page. It writes the inbox row first, tells your open apps, and then pushes to your phones unless your preferences or quiet hours hold the push back. The inbox always gets everything.

## What notifies you

| Kind | When | Comes from |
|------|------|------------|
| `chat.direct` | Someone sends you a direct message | Chat |
| `chat.mention` | Someone mentions you, a group you are in, or everyone, in a channel | Chat |
| `chat.followed` | A reply lands in a topic you follow | Chat |
| `connections.request` | A request to use a connection waits for your approval | Connections |
| `connections.approved`, `connections.denied` | Your request was decided | Connections |
| `passwords.waiting` | Someone set up their vault and waits to be let into Shared (managers of Shared) | Passwords |
| `passwords.shared` | You were let into the Shared vault | Passwords |
| `docs.comment` | Someone commented on a page you wrote, commented on or watch, or replied in a thread you are in | Docs |
| `docs.mention` | Someone mentioned you in a page or a comment | Docs |
| `docs.watch` | Someone edited a page you watch (one unread notice per page) | Docs |
| `docs.share` | Someone shared a page with you, or granted your access request | Docs |
| `docs.access_request` | Someone asks for access to a page you administer | Docs |
| `access.role` | An admin gave you a role | Access |
| `notify.test` | You pressed **Send a test notification** | Notifications |
| `server.update` | A new server release is out, or an update finished, rolled back or failed (admins); see [Updates](../admin/updates.md) | Server updates (admins) |
| `module` | A [service module](../build/service.md) told you something, through `notify.send` | Service modules |

In Docs, typing `@` offers people, and picking one stores a mention of that person (see [contract/mentions.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/mentions.md)). Text typed by hand works too: `@name` is the part of a person's email before the `@`, so `@mara` reaches `mara@example.com`, and `@mara@example.com` works as well. People only hear about pages in spaces they can read. Other text can notify the people it mentions through `mentions.notify`, which sends a `module` notification.

Connection requests go to the connection's approvers, people and members of approver groups. A connection without approvers sends them to the people who hold the `admin` or `connections:admin` role directly.

## Chat notifications

Zulip already decides when a chat message deserves a push. It pushes direct messages, mentions and replies in followed topics while you are away by its presence and idle rules. It skips messages you have read and kinds you turned off in your chat settings. The server takes Zulip's place as its push notification bouncer. Setup gives the Zulip container `ZULIP_SERVICES_URL`, pointing at the server's bouncer listener on the container bridge (`http://host.containers.internal:7445`), turns `ZULIP_SERVICE_PUSH_NOTIFICATIONS` on, and adds a server-made org id and key. Zulip sends its outgoing requests through an egress proxy that refuses private addresses, so setup also sets `no_proxy` to the bouncer's host and port. Zulip decides when; the server decides how.

So that Zulip offers your pushes at all, the server registers a stand-in push token for you in Zulip when you register a phone or open the app. When you read a message elsewhere, Zulip says so and the matching inbox row turns read.

An install made before this module existed picks this up on its next start: the server re-creates the chat pod once with the bouncer settings.

## Your inbox and live events

```sh
omzero notify inbox --unread true
omzero notify inbox-read --data '{"all": true}'
```

`GET /api/v1/notify/events` is a server-sent event stream. It starts with an `unread` event with `{"unread_count": N}`, then sends a `notification` event with the inbox item for every new notification and an `unread` event whenever the count changes. The app's bell and Notifications page read it.

An inbox item looks like this:

```json
{"id": "0193b0c4-…", "kind": "chat.mention", "title": "Mara Okafor", "subtitle": "#product > Q1 roadmap",
 "body": "Roadmap draft is up in Docs", "url": "/chat/channel/12/topic/Q1%20roadmap",
 "actor": {"id": "…", "email": "mara@example.com", "name": "Mara Okafor"},
 "data": {"message_id": 345, "sender_id": 11}, "created_at": "2026-12-10T09:30:00Z", "read_at": null}
```

`actor` is left out when nobody in particular caused the notification. `data` holds what the app needs for actions, such as `request_id` on connection requests.

## Preferences and quiet hours

Each person chooses which kinds push to their phones; all are on by default. There is a switch for each of `chat_direct`, `chat_mention`, `chat_followed`, `connections`, `docs`, `passwords` and `access`, and `modules` covers every service module. Quiet hours keep pushes in the inbox during a daily window, read in the window's own time zone. A window whose end comes before its start runs over midnight.

```sh
omzero notify preferences-set --data '{"chat_followed": false, "docs": true,
  "quiet_hours": {"start": "22:00", "end": "07:00", "tz": "Europe/Berlin"}}'
```

Test notifications ignore both, so you can check delivery at any hour.

## Apple push setup

Pushes go straight from your server to Apple's push service (APNs) over HTTP/2, signed with your own APNs auth key. Nothing passes through a third party. An admin sets it up once under **Settings → Notifications → Apple push setup**, or with the API:

```sh
omzero notify apns-set --data '{"team_id": "ABCDE12345", "key_id": "XYZ9876543",
  "bundle_id": "org.omegastarzero.app", "environment": "production",
  "key_p8": "-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----"}'
omzero notify test
```

The `.p8` key is stored encrypted and never returned; `GET /api/v1/notify/apns` shows `configured: true` once team id, key id and key are all set. `DELETE /api/v1/notify/apns` removes them; pushes stop and the inbox keeps working. [iOS](../mobile/ios.md) walks through making the App ID and key in your own Apple developer account.

Each phone registers with its own APNs environment, `sandbox` for development builds and `production` for TestFlight and App Store builds. When Apple answers that a token is dead (`410`, `BadDeviceToken`, `Unregistered`), the server forgets that phone.

The setting `notify.apns_url` replaces Apple's gateway URL for every phone, so you can point pushes at a local HTTP/2 stand-in while testing. Leave it unset in production.

## The push payload

The app reads Apple's `aps` and the server's own `omz` object:

```json
{"aps": {"alert": {"title": "Mara Okafor", "subtitle": "#product > Q1 roadmap", "body": "Roadmap draft is up in Docs"},
         "sound": "default", "badge": 3, "thread-id": "chat:stream:12:Q1 roadmap",
         "category": "CHAT_MESSAGE", "mutable-content": 1},
 "omz": {"id": "<inbox id>", "kind": "chat.mention", "url": "/chat/channel/12/topic/Q1%20roadmap",
         "chat": {"type": "stream", "stream_id": 12, "topic": "Q1 roadmap"}}}
```

- `badge` is your unread inbox count.
- `category` is `CHAT_MESSAGE` (Reply and Mark as read), `CONNECTION_REQUEST` (Approve and Deny, with `omz.data.request_id`) or `GENERIC`.
- For direct messages `omz.chat` is `{"type": "private", "recipients": ["mara@example.com"], "user_ids": [11]}`, where `user_ids` are the chat ids of the other people, and `url` is `/chat/dm/<those ids>`.
- `omz.data` carries the inbox item's `data` when it has any.

## Permissions

| Permission | Allows |
|------------|--------|
| `notify:read` | Read your own inbox, devices, preferences and live events. |
| `notify:write` | Register and remove your phones, mark notifications read, change your preferences and send yourself a test notification. |
| `notify:admin` | Set up Apple push delivery. |
| `notify:send` | Send notifications to anyone with `notify.send`. Every service module's token holds it; admins hold it too. |

Members and guests get `notify:read` and `notify:write`. Everyone only ever sees their own inbox and phones.

## Operations

| Operation | Method | Path | Summary |
|-----------|--------|------|---------|
| `notify.device_register` | POST | `/api/v1/notify/devices` | Register this phone; a known token moves to you |
| `notify.device_list` | GET | `/api/v1/notify/devices` | Your phones |
| `notify.device_remove` | DELETE | `/api/v1/notify/devices/{id}` | Stop pushes to one of your phones |
| `notify.inbox` | GET | `/api/v1/notify/inbox` | Your notifications, newest first, with the unread count |
| `notify.inbox_read` | POST | `/api/v1/notify/inbox/read` | Mark some or all read |
| `notify.events` | GET | `/api/v1/notify/events` | Live events |
| `notify.preferences_get` | GET | `/api/v1/notify/preferences` | Your push preferences |
| `notify.preferences_set` | PUT | `/api/v1/notify/preferences` | Change them |
| `notify.apns_get` | GET | `/api/v1/notify/apns` | The Apple push setup |
| `notify.apns_set` | PUT | `/api/v1/notify/apns` | Set up Apple push |
| `notify.apns_clear` | DELETE | `/api/v1/notify/apns` | Remove it |
| `notify.test` | POST | `/api/v1/notify/test` | Send yourself a test notification and get each phone's result |
| `notify.send` | POST | `/api/v1/notify/send` | Notify up to 100 people by id (`notify:send`) |
