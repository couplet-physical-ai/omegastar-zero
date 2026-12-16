# @omegastar-zero/sdk

The SDK for Omegastar Zero plugins. A plugin is a Module Federation remote that the app loads at runtime; the SDK gives it typed access to the server API, the signed-in person and the app shell.

Inside the app, the plugin never bundles this package. The app shares its own copy with every plugin as a singleton, together with React and React DOM, and every call goes out as the signed-in person. Install the package for its types and for tests.

## Install

The SDK is attached to each GitHub release; it is not published to a registry.

```sh
bun add -d https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-sdk.tgz
```

From a checkout of the repository, `bun add -d file:../omegastar-zero/packages/sdk` works too, after `bun run build` in `packages/sdk`.

## Use

```tsx
import { toast, useActor, useApi, useCollection, type PluginPageProps } from "@omegastar-zero/sdk";

interface Task {
  id: string;
  title: string;
  status: "todo" | "doing" | "done";
}

export default function Board({ node }: PluginPageProps) {
  const me = useActor();
  const tasks = useCollection<Task>("tasks", { limit: 100 });
  const api = useApi("tasks");

  async function finish(task: Task) {
    await api.update(task.id, { status: "done" });
    tasks.refresh();
    toast(`${task.title} is done`, { tone: "good" });
  }

  return (
    <section>
      <h1>{node.title}</h1>
      <p>Signed in as {me?.name}</p>
      <ul>
        {tasks.items.map((t) => (
          <li key={t.id}>
            {t.title} <button onClick={() => finish(t)}>Done</button>
          </li>
        ))}
      </ul>
      {tasks.more ? <button onClick={tasks.next}>More</button> : null}
    </section>
  );
}
```

## API

| Export | What it does |
|--------|--------------|
| `useApi(slug)` | A client for the config API `slug`: `list`, `query`, `get`, `create`, `update`, `remove`, `batch`. |
| `apiClient(slug)` | The same client outside React. |
| `useCollection(slug, query?)` | The records of a config API, a page at a time: `items`, `loading`, `error`, `more`, `next()`, `refresh()`. |
| `useRecord(slug, id)` | One record: `record`, `loading`, `error`, `refresh()`. |
| `useCoreQuery(path, query?)` | A `GET` of a core path relative to `/api/v1`, such as `/people`. |
| `coreRequest(method, path, body?)` | Any call to a core path relative to `/api/v1`. |
| `useActor()` | The signed-in person: `personId`, `email`, `name`, `roles`, `admin`. |
| `useNavigate()` | `open(ref)`, `openRecord(kind, id)`, `openPluginPage(pageId, params?)`. |
| `usePluginSettings()` | The settings an admin gave this plugin. |
| `usePluginStorage()` | `get`, `set` and `remove` in browser storage kept apart per plugin. |
| `useTheme()` | `{ theme: "light" \| "dark" }`. |
| `toast(text, { tone? })` | A message in the app's toast stack; `tone` is `neutral`, `good` or `bad`. |
| `PeoplePicker` | The app's people picker: one person or several as chips. Needs 1.1. |
| `MentionInput`, `MentionText` | A textarea where `@` offers people, and stored text shown with `@Name` links. Needs 1.1. |
| `searchMentions(q, opts?)`, `notifyMentions(input)` | Find people and pages to mention; tell the people a text mentions. Needs 1.1. |
| `parseMentions`, `extractMentions`, `mentionsToPlainText`, `mentionMarkup` | Read and write mentions, `@[Name](person:<id>)`, without the server. |
| `useForm(options)`, `Form`, `TextField`, `TextAreaField`, `SelectField`, `CheckboxField`, `DateField`, `SecretField`, `PickerField`, `FileField`, `FormField`, `FormActions`, `SubmitButton`, `FormDialog`, `formKey(...)` | The app's shared form: a draft that survives a failed save or a reload (never secrets), rules checked on the page, the server's `error.fields` on the fields, and "Add new …" at the end of lists through `create`. Needs 1.2. |
| `useCreateEntry(creator, onCreated)` | The "Add new …" entry for a list of your own. Needs 1.2. |
| `getHost()`, `installHost(host)`, `HOST_KEY` | The host the app publishes; `installHost` lets tests render a plugin with a fake host. |
| `SDK_VERSION` | The version of the host contract, `1.2.0`. |

Failed calls reject with an `SdkError`: `{ status, code, message, hint?, fields? }`, the server's error shape plus the HTTP status.

Paths given to `coreRequest` and `useCoreQuery` start with one `/` and may not contain `.` or `..` segments or a fragment.

Page exposes get `PluginPageProps`: `node`, `params`, `visible`, `space`, `setParams`, `setTitle` and `open`. Section and widget exposes get `PluginSectionProps`: `node`, `page` and `params`.

## Develop

```sh
bun install
bun test
bun run build   # writes dist/
```

The tests check that every export keeps the same name as in the app's host (`app/src/platform/sdk.ts`).

Scaffold a plugin that uses the SDK with [create-module](../create-module): `create-module board --kind plugin`.
