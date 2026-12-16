# Plugin SDK

`@omegastar-zero/sdk` is the API a [plugin](plugin.md) uses to reach the server, the signed-in person and the app shell. The package lives in `packages/sdk` and is attached to each release.

## How it works

The app publishes a **host** object on `globalThis` under `Symbol.for("omegastar-zero.host")` before it loads any plugin, and shares its own copy of the SDK with every plugin as a Module Federation singleton. Each SDK function calls through the host. Requests carry the signed-in person's credentials, which the plugin never sees.

In a plugin, the SDK is a `devDependency` for its types; the build marks it `import: false`, so it is not bundled.

```sh
bun add -d https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-sdk.tgz
```

## Data

### Config APIs

```ts
const tasks = useApi("tasks");          // stable across renders; apiClient(slug) outside React

await tasks.list({ status: "todo", limit: 50 });                 // GET  /api/v1/x/tasks?status=todo&limit=50
await tasks.query({ where: [{ field: "due", op: "lt", value: "2027-01-01" }], sort: "due" });
await tasks.get(id);
await tasks.create({ title: "Write docs" });
await tasks.update(id, { status: "done" });
await tasks.remove(id);
await tasks.batch([{ op: "create", data: { title: "A" }, ref: "a" }, { op: "update", id: "$ref:a", patch: { status: "doing" } }], "note");
```

```ts
const { items, loading, error, more, next, refresh } = useCollection<Task>("tasks", { limit: 100 });
const { record, loading, error, refresh } = useRecord<Task>("tasks", id);
```

`useCollection` loads a page at a time; `next()` appends the next page while `more` is true. `useRecord` with a `null` id loads nothing.

### Built-in modules

Core paths are relative to `/api/v1`:

```ts
const people = useCoreQuery<{ items: Person[] }>("/people", { q: "ada", limit: 5 });
await coreRequest("POST", "/docs/spaces/eng/pages", { title: "Notes", format: "markdown", content: "# Notes" });
```

Paths start with one `/` and may not contain `.` or `..` segments or a `#`.

### Errors

Every failed call rejects with an `SdkError`, the server's [error shape](../api/index.md#errors) plus the HTTP status:

```ts
interface SdkError {
  status: number;   // 0 when the request never left
  code: string;     // such as "forbidden", "not_found", "invalid_transition"
  message: string;
  hint?: string;
}
```

Hook states hold the same object in `error`.

## The person and the shell

| Export | Returns |
|--------|---------|
| `useActor()` | `{ personId, email, name, roles, admin }`, or `null` while loading. |
| `useNavigate()` | `open({ kind, params })` for any layout page, `openRecord(kind, id)`, and `openPluginPage(pageId, params?)` for a page of this plugin. |
| `useTheme()` | `{ theme: "light" \| "dark" }`. |
| `toast(text, { tone })` | Shows a toast; `tone` is `neutral`, `good` or `bad`. |
| `usePluginStorage()` | `get(key)`, `set(key, value)` and `remove(key)` in browser storage, separate for each plugin. |
| `usePluginSettings()` | The plugin's settings object. |

## People and mentions

The app's own people picker and mention components render inside a plugin, so a plugin chooses and mentions people the way every page does:

```tsx
import { MentionInput, MentionText, notifyMentions, PeoplePicker, searchMentions } from "@omegastar-zero/sdk";

<PeoplePicker label="Owners" value={owners} onChange={setOwners} />                  // several, as chips
<PeoplePicker label="Reviewer" multiple={false} value={reviewer} onChange={setReviewer} />
<MentionInput aria-label="Note" value={note} onChange={setNote} />                    // `@` offers people
<MentionText text={task.note} />                                                     // `@Name` links

await notifyMentions({ text: note, url: `/p/plugin:tasks/board?task=${id}`, title: task.title });
const page = await searchMentions("ada", { kinds: ["person"], limit: 5 });          // { items, next_cursor }
```

| Export | What it does |
|--------|--------------|
| `PeoplePicker` | Searches the directory as you type; picks one person (`multiple={false}`) or several as chips. `value` holds ids, or lowercase emails with `by="email"`. Arrow keys, Enter, Escape and Backspace work as in a combobox. |
| `MentionInput` | A textarea where `@` offers people. Its `value` keeps each mention as `@[Name](person:<id>)` while showing `@Name`. |
| `MentionText` | Shows stored text with each mention as `@Name`, a link that opens the person or page in the app. |
| `searchMentions(q, { kinds, limit, cursor })` | `mentions.search`: people, Docs pages and tasks the person may see, best match first. Each hit has `markup`, the text to store. |
| `notifyMentions({ text, url, title })` | `mentions.notify`: tells the people `text` mentions, as the signed-in person. |
| `parseMentions`, `extractMentions`, `mentionsToPlainText`, `mentionMarkup` | Read and write the markup without the server. |

The markup and who is notified are in [contract/mentions.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/mentions.md). These need SDK 1.1: declare `requiredVersion: "^1.1.0"` when you use them. In an app older than that, the components throw a message that says so.

## Props

Page exposes get `PluginPageProps`:

| Prop | Meaning |
|------|---------|
| `node` | The layout node of the page: `id`, `title`, `icon`, `params`, `props`. |
| `params` | The page's URL parameters. |
| `visible` | Whether the page is on screen. |
| `space` | The space it is shown in: `{ id, title }`. |
| `setParams(params)` | Replaces the URL parameters. |
| `setTitle(title)` | Sets the window title. |
| `open(ref)` | Opens another page. |

Section and widget exposes, placed on no-code pages, get `PluginSectionProps`: `node`, `page` and `params`.

## Testing a plugin

`installHost(host)` publishes a host of your own, so a plugin component can render in a unit test or a preview without the app:

```ts
import { installHost } from "@omegastar-zero/sdk";

installHost({
  v: 1, appVersion: "test", sdkVersion: "1.1.0",
  useActor: () => ({ personId: "p1", email: "ada@example.com", name: "Ada", roles: [], admin: false }),
  useCollection: () => ({ items: [], loading: false, error: null, more: false, next() {}, refresh() {} }),
  apiRequest: async () => ({}),
  // …the other members of HostV1
});
```

## Versions

`SDK_VERSION` is the version of the plugin ↔ host contract, `1.1.0`. Plugins declare `requiredVersion: "^1.0.0"` for the shared module, or `"^1.1.0"` when they use the people and mention exports that 1.1 added. The host interface is `HostV1`; additions are optional members, and a breaking change would be a new major version and a new interface.
