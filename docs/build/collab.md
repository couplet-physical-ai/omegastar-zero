# Notifications, mentions and chat

A server module reaches people through three shared modules. Notifications puts a message in a person's inbox and on their phone, Mentions finds the people and things a text can name, and Chat posts messages. This page shows how a module in `server/src/modules/<id>/` calls each of them.

The examples use the module id `inventory` from [Server module](server.md). Import from each module's `index.ts` only, as for any other module. A [service module](service.md) uses the HTTP operations each section names instead.

| To | Call | Import from |
|----|------|-------------|
| Send a notification to people | `send` | `../notify/index.ts` |
| Add a kind of your own to mention search | `hooks.register` | `../mentions/index.ts` |
| Add pages to mention search | `pages.register` | `../mentions/index.ts` |
| Post a message to chat | `post` | `../chat/index.ts` |
| Give an account a chat account | `provision` | `../chat/index.ts` |

## Send a notification

`send` writes a row in one person's inbox, tells their open apps, and pushes to their phones. Use it when something happened that a person should hear about: a share, an assignment, a comment, a mention.

```ts
import { Kind, nameOf, Notification, send } from "../notify/index.ts";
```

`send(state, person, notification)` returns the inbox row, or `undefined` when the Notifications module is off or the row cannot be written. `Notification.new(kind, title, body, url)` makes a notification with the other fields `null`; set them on the result. This example follows Drive's notices in `server/src/modules/drive/notices.ts`:

```ts
import type { AppState } from "../../core/index.ts";
import { Kind, nameOf, Notification, send } from "../notify/index.ts";

/** Tells each of `people` once that `actor` moved an item. The actor is never told. */
export async function moved(state: AppState, people: readonly string[], actor: string, id: string, title: string): Promise<void> {
  const who = await nameOf(state, actor);
  for (const person of new Set(people)) {
    if (person === actor) continue;
    const made = Notification.new(Kind.Module, `${who} moved ${title}`, "Open it to see where it is now.", `/inventory/${id}`);
    made.actor = actor;
    made.thread = `inventory:${id}`;
    made.data = { event: "inventory.moved", item_id: id, module: "inventory" };
    await send(state, person, made);
  }
}
```

| Field | Meaning |
|-------|---------|
| `kind` | `Kind.Module` for a module you add. The other kinds belong to the built-in modules, and each maps to one switch in a person's preferences. |
| `title` | The first line of the inbox row and the banner. |
| `subtitle` | A second line, or `null`. The inbox hides it when it repeats the body. |
| `body` | The text. |
| `url` | The app path a tap opens, starting with `/`. |
| `actor` | The person who caused it, or `null`. The inbox shows their photo. |
| `thread` | Groups banners on the phone, such as `inventory:<item id>`. |
| `category`, `chat` | For chat and connection requests. Leave them `null`. |
| `data` | Extra JSON for the app. Tasks and Drive put `module` and `event` in it. |

Follow these rules:

- Send after your change has committed. `send` writes with its own connection, so a notification sent from a transaction that rolls back stays in the inbox.
- `send` catches its own failures and logs them. Pushes run in the background. A failed notification never fails the change that caused it.
- Never tell the actor about their own change.
- Tell only people who may open `url`. `send` does not check. No call checks another person's permissions for you. Tell the people your module knows may open the item, such as its assignee or members, as Tasks and Drive do.
- A notification stays in the person's inbox after your module is turned off or removed, and its link then leads to a page that is gone. There is no call to take back a notification.
- `nameOf(state, person)` gives the name People shows, else the email, else "Someone". `personByEmail(state, email)` finds a person's id.

To tell the people a text mentions, read them with `markup.people(text)` and keep the active ones with `activePeople(sql, ids)`, both from `../mentions/index.ts`. `newlyMentioned` in `server/src/modules/tasks/hooks.ts` tells only the people an edit adds.

### Permission

`send` runs as the server and checks nothing. Check your own permission, such as `inventory:write`, on the request that made the change. Over HTTP, `POST /api/v1/notify/send` (`notify.send`) needs `notify:send`. Service module tokens and admins hold it. It always sends `Kind.Module` and adds `sender`, the caller's id, to `data`. See [Service module](service.md#notifications).

### What the person sees

The bell in the app header counts the unread rows. The Notifications screen lists the row with the actor's photo, or a bell when there is no actor, then the title, subtitle and body. Opening it marks it read and goes to `url`. On an iPhone a banner shows the title, subtitle and body, grouped by `thread`. No banner comes during the person's quiet hours, or when they turned off **Installed service modules** under **Settings → Notifications**. The inbox always gets the row. [Notifications](../modules/notifications.md) has the details.

### Test it

Put the people and notify modules in the test state, add the people, call your function, and read `omz.notify_inbox`. The setup is the one in `server/src/modules/drive/drive.test.ts`:

```ts
const temp = await TempDb.create();
if (temp === null) return;
const state = testState([peopleSpec(), notifySpec(), spec()]);
await state.attachDb(await temp.connect());
await state.db().sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [ADA, "ada@example.com", "Ada"]);
await moved(state, [ADA, BEN], ADA, item, "Ladder");
const rows = await state.db().sql.unsafe("SELECT person_id, kind, title, url, data FROM omz.notify_inbox ORDER BY id");
```

`people_hear_about_roles_others_gave_them` in `server/src/modules/identity/notices.test.ts` checks the rows and the actor this way. For `notify.send`, see `holders_of_notify_send_reach_other_people_s_inboxes` in `server/src/modules/notify/notify.test.ts`.

## Add a kind to mention search

`mentions.search` finds people, Docs pages and the kinds that modules add. Tasks adds `task` and Drive adds `file`. A module adds its own kind with a `SearchHook`, and each hit becomes markup such as `@[Ladder](item:<id>)`.

```ts
import { hooks } from "../mentions/index.ts";
```

The index also exports the types `SearchHook`, `HookQuery` and `HookHit`. This example follows `FileMentions` in `server/src/modules/drive/mention.ts`:

```ts
import type { Actor, AppState } from "../../core/index.ts";
import type { hooks } from "../mentions/index.ts";

export class ItemMentions implements hooks.SearchHook {
  kind(): string { return "item"; }
  module(): string { return "inventory"; }
  permission(): string { return "inventory:read"; }
  readableBy(actor: Actor): boolean { return actor.can("inventory:read"); }

  async search(state: AppState, _actor: Actor, query: hooks.HookQuery): Promise<hooks.HookHit[]> {
    if (query.q === "") return [];
    const like = `%${query.q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await state.db().sql.unsafe<{ id: string; title: string }[]>(
      "SELECT id, title FROM omz.inventory_items WHERE title ILIKE $1 ORDER BY lower(title), id LIMIT $2 OFFSET $3",
      [like, query.take, query.offset],
    );
    return rows.map((row) => ({ id: row.id, label: row.title, detail: "Inventory", url: `/inventory/${row.id}` }));
  }
}
```

Register the hook once, when the server starts. Tasks does it in `start` in `server/src/modules/tasks/engine.ts`:

```ts
import { hooks as mentions } from "../mentions/index.ts";
import { ItemMentions } from "./mention.ts";

/** Adds items to `mentions.search`. */
export function start(): void {
  mentions.register(new ItemMentions());
}
```

Export `start` from your `index.ts`, then import it in `server/src/server/serve.ts` and call it next to `startTasks(state)`.

| Method | Meaning |
|--------|---------|
| `kind()` | The kind in markup: `[a-z][a-z0-9_-]*`, never `person` or `doc`. Registering a kind again replaces the earlier hook. |
| `module()` | The module that must be on. While it is off, the kind adds nothing and the hook is not asked. |
| `permission()` | The permission named in the `403` when a caller asks for the kind without it. |
| `readableBy(actor)` | Whether the caller may search the kind. A search without `kinds` includes only the kinds the caller may read. |
| `search(state, actor, query)` | The hits for `query.q`, found as the caller. |

`search` gets the caller's words in `q`, joined by single spaces and possibly empty, along with `offset`, how many hits to skip, and `take`, the most to answer. Answer the hits best first and in the same order on every call, so the cursor of the next page lands in the right place.

Each hit has an `id` of letters, digits and `-`, a `label`, a `detail` line and the app path `url`. Drive writes the `$` and `!` of its item ids as `--s` and `--n` for this reason. A hook that throws leaves its kind out of the answer. People and pages still come back.

Add the kind to the Kinds table in [contract/mentions.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/mentions.md) in the same pull request.

### Permission

Mentions has no permission of its own. The hook decides with `readableBy`, and its search runs as the caller, so answer only what the caller may read. Tasks searches the task engine with the caller's own key for this reason.

### What the person sees

The kind's hits come after people and pages, in the order the hooks were registered. They come back from `GET /api/v1/mentions/search`, the MCP tool `mentions_search`, `omzero mentions search --kinds item` and the plugin SDK's `searchMentions`. Each hit carries the `markup` to store. The app's `@` menu in `MentionInput` shows your kind's hits in a group below the people, headed by the kind, and picking one stores its markup. `MentionText` shows a stored mention as `@Label`. It links it to the `url` of a hit the app has seen in this session; otherwise add a line for your kind to `mentionPath` in `app/src/ui/people.tsx`. A mention of a kind other than `person` notifies nobody.

### Test it

`server/src/modules/tasks/mention.test.ts` checks a hook on its own: its kind, module and permission, `readableBy` for each role, and `search`. The test `start hands the engine to services and tasks to mentions` in `server/src/modules/tasks/engine.test.ts` checks that `start` registered it, with `mentions.find("task")`. For the whole search, see `server/src/modules/mentions/mentions.test.ts`. It registers a `note` hook (`class Notes`) and calls `/api/v1/mentions/search`. The registry belongs to the test process, so put back what you replace, as that file does.

## Add pages to mention search

The kind `doc` comes from the page searches registered on the server. Docs registers `searchPages` from `server/src/modules/docs/m3/mentions/pages.ts` when it starts, so docs' own read rule decides which of its pages a caller finds. Your module can register a search for its own pages next to it.

```ts
import { type PageHit, type PageQuery, pages } from "../mentions/index.ts";
```

`pages.register(state, search)` adds `search` to the server's page searches and returns a function that takes it out again. Call it from your module's `start(state)`. Results come search by search in the order they were registered: all of the first one's pages, then the next one's. The cursor carries across them. A search that fails is logged and adds nothing while another one answers. When every search fails, `mentions.search` answers with the first failure, as a failing page query did in v0.2.5. With Docs alone, its pages and their order are what they always were.

This example is `searchPages` with docs' access checks left out:

```ts
import type { Actor, AppState } from "../../core/index.ts";
import { type PageHit, type PageQuery, pages } from "../mentions/index.ts";

const PAGES_SQL =
  "SELECT p.id, p.title AS label, s.name AS detail " +
  "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
  "WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL " +
  "AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w WHERE NOT p.title ILIKE w) " +
  "ORDER BY lower(p.title) LIKE $2 DESC, p.updated_at DESC, p.id LIMIT $3 OFFSET $4";

export async function searchPages(state: AppState, actor: Actor, query: PageQuery): Promise<PageHit[]> {
  if (!actor.can("docs:read")) return [];
  const rows = await state.db().sql.unsafe<PageHit[]>(PAGES_SQL, [[...query.words], query.prefix, query.take, query.offset]);
  return rows.map((row) => ({ id: row.id, label: row.label, detail: row.detail }));
}

export function register(state: AppState): () => void {
  return pages.register(state, searchPages);
}
```

The query is ready for SQL. `words` holds one `ILIKE` pattern per word, and every one must match the title. `prefix` is a `LIKE` pattern for titles that start with the whole query, which come first. `take` and `offset` are the `LIMIT` and `OFFSET`. Leave out trashed pages and pages in deleted spaces. Each hit is the page id, its title and the name of its space. Mentions adds the kind `doc`, the path `/docs/pages/<id>` and the markup.

### Permission

Mentions asks the page searches only when the Docs module is on and the caller holds `docs:read`, `docs:write` or `docs:admin`. Each page search must still answer only pages the caller may read, and nothing for anyone Docs would refuse.

### What the person sees

Pages come after people in `mentions.search`, with the space name as the detail line. A stored page mention shows as `@Title` and opens the page. Some screens ask for pages alone. The ERP link picker in `app/src/modules/erp/links.tsx` sends `kinds: "doc"`, so it lists only the pages a person may read.

### Test it

`server/src/modules/mentions/mentions.test.ts` registers an in-memory page search (`class Shelf`) that follows the same contract, and checks order, paging, permissions, a failing search, and a second search paged on after the first. `server/src/modules/docs/m3/mentions/pages_pg_tests.test.ts` checks Docs' real search against a database.

## Post a message to chat

`post` posts a message to a chat channel as a person, through that person's own chat account. Meetings uses it to post a new room's link (`postLink` in `server/src/modules/meet/handlers.ts`).

```ts
import { post } from "../chat/index.ts";
```

`post(state, person, channel, topic, content, signal)` takes the person's id, the channel name, the topic and the message in Zulip's Markdown. `signal` is optional: pass `c.req.raw.signal` so the call stops when the client goes away. This example follows `postLink`:

```ts
import { type AppState, logger } from "../../core/index.ts";
import { post } from "../chat/index.ts";

const log = logger("omz_inventory::chat");

/** Posts that an item is back in stock, as `person`; whether it got there. */
export async function announce(state: AppState, person: string, channel: string, title: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await post(state, person, channel, "Stock", `${title} is back in stock.`, signal);
    return true;
  } catch (error) {
    log.warn("cannot post to chat", { error: error instanceof Error ? error.message : String(error), channel });
    return false;
  }
}
```

`post` throws `404 not_found` when the person has no chat account, and `400 chat_post_failed` when Zulip refuses the message, such as for a channel that does not exist. Catch the error, so a chat problem does not fail your own change, and tell the caller whether the message went out, as Meetings does with `chat_posted`. Post only as the person who made the request, never as someone else. People gives each person a chat account when they are added.

Over HTTP, `POST /api/v1/chat-send` (`chat.send`) posts as the caller:

```json
{"to": {"type": "channel", "name": "general"}, "topic": "Stock", "content": "Ladders are back in stock."}
```

For a direct message, `to` is `{"type": "user", "user_id": 31}`, with the recipient's Zulip user id. A service module calls it with its `OMZ_MODULE_TOKEN`, or with `omz().chat.send(…)` from the [service SDK](service.md#the-typescript-sdk), and the message comes from the module's own account (below).

Unlike `post`, `chat.send` does not fail when Zulip refuses the message. It answers `200` with Zulip's own answer inside, as `{"status": 400, "body": {"result": "error", "msg": "…", "code": "…"}}`. Over raw HTTP the message went out only when `status` is `200` and `body.result` is `"success"`, so check both. `omz().chat.send(…)` checks for you: it throws an `OmzError` with code `chat_refused`, Zulip's status and its message when Zulip refuses the post.

### Permission

`post` checks nothing, so check your own permission first. Meetings checks `meet:write`. `chat.send` needs `chat:write`, which members, guests and module tokens hold.

### What the person sees

The message appears in the channel under the topic, from the poster, in the app's Chat page and in every Zulip client. Zulip decides who hears about it.

A `@**Name**` mention in the content can reach that person as a `chat.mention` notification while they are away.

### Test it

`chat_routes_round_trip_against_a_mock_zulip` in `server/src/modules/chat/routes.test.ts` serves a mock Zulip with `Bun.serve`, stores an account for the caller, and checks the form fields that `chat.send` sends. `a_link_for_chat_says_whether_it_was_posted` in `server/src/modules/meet/meet.test.ts` checks that a room is still made when chat is off, and that `chat_posted` says `false`. `packages/service-sdk/test/client.test.ts` checks that `chat.send` calls `/api/v1/chat-send`.

## Give a service module a chat account

`provision` gives an account a chat account with a role, or sets the role of the one it has. People calls it for each person it adds. The services module calls it for each service module it installs, so that the module can post.

```ts
import { type AccountKind, ChatRole, deactivate, provision } from "../chat/index.ts";
```

`provision(state, person, role, kind)` takes a `PersonRef` (`id`, `email`, `name`), a `ChatRole` (`Owner`, `Admin`, `Member` or `Guest`) and an `AccountKind`, `"person"` by default. This follows `chatAccount` in `server/src/modules/services/install.ts`, where `user` is the module's own account id:

```ts
import { type AppState, logger, type PersonRef } from "../../core/index.ts";
import { ChatRole, provision } from "../chat/index.ts";

const log = logger("omz_services");

/** A chat account for the module, so it can post; chat being down only costs the module that. */
export async function chatAccount(state: AppState, id: string, name: string, user: string): Promise<void> {
  const person: PersonRef = { id: user, email: `${id}@service.invalid`, name };
  try {
    // A module removed and installed again gets its deactivated chat account back.
    await provision(state, person, ChatRole.Member, "service");
  } catch (error) {
    log.warn("the module has no chat account", { module: id, error: String(error) });
  }
}
```

The kind matters when Zulip still holds a deactivated account with the same email. A `"service"` account is brought back with its history, so a reinstalled module keeps its messages. A `"person"` account is new, and the old one moves to another address, so a new person with a reused email does not see someone else's messages. When the module is removed with its data, the services module calls `deactivate(state, person)` with the same `PersonRef`.

A service module does none of this itself. The server makes its account when it installs the module, as `<id>@service.invalid` named after the manifest's `name`, and the module posts with its token.

### Permission

Both run as the chat organization owner and check nothing. Call them only after an admin check, such as `services:admin` for an install.

### What the person sees

The module's account shows in Chat under the module's name, as a member. Its messages come from that name. After the module is removed with its data, the account is deactivated and its old messages stay.

### Test it

`server/src/modules/chat/accounts.test.ts` checks the Zulip roles and the commands that create the organization. `server/src/modules/services/install.test.ts` checks the module's address and that its token holds `chat:read` and `chat:write`. A module that provisions accounts should also test that a chat failure leaves its own work done, as `chatAccount` logs and goes on.
