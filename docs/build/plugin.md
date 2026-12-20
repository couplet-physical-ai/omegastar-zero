# Frontend plugin

A plugin is a frontend bundle that the app loads at runtime, built as a [Module Federation](https://module-federation.io) remote. It renders inside the app, next to the built-in pages, and talks to the server through [`@omegastar-zero/sdk`](sdk.md) as the signed-in person. It never holds a token.

Plugins add screens, not server logic. Store their data in a [config API](config-api.md), or read the built-in modules' APIs.

## How it fits together

1. You build the plugin into `dist/`: `remoteEntry.js`, its chunks, and the manifest `omegastar-plugin.json`.
2. An admin registers the plugin in **Builder → Plugins** and uploads the bundle as a `.zip` or `.tar.gz`. The server stores its files in the database and serves them at `/plugins/<id>/<path>`.
3. The manifest's `contributes` adds spaces, pages and nav entries to the layout of the people the plugin reaches.
4. When someone opens one of those pages, the app loads `remoteEntry.js`, shares its own React, React DOM and SDK as singletons, and renders the expose the page names.

## 1. Scaffold

```sh
node packages/create-module/bin/create-module.mjs board --kind plugin --id acme.board
cd board
bun install
bun run test
bun run lint
bun run bundle
```

`--id` is the plugin id: dot-separated lowercase parts, such as `acme.board`; the default is `local.<name>`. The SDK comes from the latest release unless `--sdk` names another source.

To use a checkout's own SDK, build `packages/sdk` there (`bun install && bun run build`), then pass `--sdk "file:$PWD/packages/sdk"`. Without a checkout, run the release copy with `npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-create-module.tgz board --kind plugin`.

The project:

| File | What it is |
|------|------------|
| `omegastar-plugin.json` | The manifest. |
| `src/Page.tsx` | The `./Page` expose: a small notes page over a config API. |
| `src/notes.ts`, `test/notes.test.ts` | The page's plain logic and its tests, run by `bun run test`. Keep logic there, apart from the page: the shared form needs the app's form kit, which `bun test` does not have. |
| `vite.config.ts` | The federation build. |
| `apis/board-notes.json` | The config API the page uses. Replace it and `src/notes.ts` with your own records, and keep the slug in `src/notes.ts` (`API`) and the file's `slug` the same. |
| `package.json` | `bun run build` builds `dist/`; `bun run bundle` also packs `board.tar.gz`; `bun run test` runs the tests and `bun run lint` runs oxlint. The scripts run Vite on Bun, so any Node.js version works. |

## 2. The manifest

```json
{
  "version": "0.1.0",
  "remote": { "name": "acme_board", "entry": "remoteEntry.js" },
  "exposes": {
    "./Page": { "kind": "page" }
  },
  "contributes": {
    "spaces": [{ "id": "board", "name": "Board", "home": "main" }],
    "pages": [{ "id": "main", "title": "Board", "component": "./Page" }],
    "nav": [{ "space": "board", "page": "main", "label": "Board" }]
  }
}
```

| Key | Meaning |
|-----|---------|
| `version` | The version label of this build. Each upload must have a new one. |
| `remote.name` | The federation container name; it must match `name` in `vite.config.ts`, which the template reads from here. Without it the name is the plugin id with `.` and `-` as `_`. Give each plugin a name of its own: two plugins with one name replace each other in a window, and an upload whose name another plugin uses says so in `warnings`. |
| `remote.entry` | The remote entry's path inside the bundle. |
| `exposes` | Each module the plugin exposes and its kind: `page`, `section` or `widget`. |
| `contributes.spaces` | Sidebar spaces: `id`, `name`, optional `icon`, `home` (a page id of this plugin), `index` and `group` (see [Sidebar groups](#sidebar-groups)). |
| `contributes.pages` | Pages: `id`, `title`, optional `icon`, and `component`, the expose that renders it. Their layout ids become `plugin:<plugin-id>/<page-id>`. |
| `contributes.nav` | Nav entries: `space`, `page`, optional `label`, `icon` and `index`. |
| `requires` | Optional. Permissions the plugin needs, such as `x.board-notes:read`. For people who lack one of them, the plugin's pages, nav entries and spaces stay out of the app, whatever its audience. `platform plugins list` still shows the plugin to its audience. |

### Sidebar groups

A space shows in the sidebar in one of two ways. As a titled list under More, the default for a plugin. Or as its own group: one row with the space's name and icon that opens its nav entries in place. A group is closed until the person opens it, and remembered per person on each device. Set `"group": true` on the space for a group, or `"group": false` to keep the list:

```json
"spaces": [{ "id": "board", "name": "Board", "icon": "grid", "home": "main", "group": true }]
```

The key is optional (0.3.0); older servers ignore it. When it is absent, the spaces of a service module's plugin (`service.<id>`) are groups and other plugins' spaces are lists. Layouts place a group by its space id, like a module (see [contract/ui.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/ui.md)). Give a group a space id of lowercase letters, digits, `-` and `_` that starts with a letter and is not a module's id. A space that cannot be a group, or has no nav entries, stays a list.

## 3. The build

The template's `vite.config.ts` uses [`@module-federation/vite`](https://www.npmjs.com/package/@module-federation/vite). The parts that matter:

```ts
federation({
  name: manifest.remote.name,
  filename: manifest.remote.entry,
  exposes: { "./Page": "./src/Page.tsx" },
  shared: {
    react: { singleton: true, import: false, requiredVersion: "^19.0.0" },
    "react/jsx-runtime": { singleton: true, import: false, requiredVersion: "^19.0.0" },
    "react-dom": { singleton: true, import: false, requiredVersion: "^19.0.0" },
    "@omegastar-zero/sdk": { singleton: true, import: false, requiredVersion: "^1.2.0" },
  },
}),
```

- `import: false` means the bundle never contains its own React or SDK; the app provides them. Two copies of React would break hooks.
- The build has no `index.html`; the remote entry is the only entry.
- A small Vite plugin copies `omegastar-plugin.json` into `dist/`.

Keep bundle paths to letters, digits, `.`, `_`, `-` and `/`. The server drops one leading `./`, so `tar -C dist -czf board.tar.gz .` works too. It leaves out the `__MACOSX/` folder and `.DS_Store` files of a zip made on a Mac.

The same bundle runs in the desktop and iPhone apps with no change. There, the app loads the files of an uploaded plugin through its own pinned connection to the server. Keep two things from the template so that works:

- `base: "./"` in `vite.config.ts`, so the remote entry finds its chunks next to itself.
- Server calls through the SDK (`useApi`, `useCollection`, `useCoreQuery`), never `fetch` with the server's address. In the apps, the SDK sends them over the pinned connection.

A plugin posted as a `url` loads from that host in the apps too, with the device's usual certificate checks.

## 4. The page

An expose's default export is a React component. Page exposes get `PluginPageProps`:

```tsx
import { toast, useActor, useApi, useCollection, type PluginPageProps } from "@omegastar-zero/sdk";

interface Note {
  id: string;
  title: string;
}

export default function Page({ node }: PluginPageProps) {
  const me = useActor();
  const notes = useCollection<Note>("board-notes", { limit: 20 });
  const api = useApi("board-notes");

  async function add(title: string) {
    await api.create({ title });
    notes.refresh();
    toast("Note added", { tone: "good" });
  }

  return (
    <section>
      <h1>{node.title}</h1>
      <p>Signed in as {me?.name}</p>
      <ul>{notes.items.map((n) => <li key={n.id}>{n.title}</li>)}</ul>
    </section>
  );
}
```

The page renders inside the app, so the app's styles apply. The classes `ui-btn`, `ui-btn--primary`, `ui-btn--ghost`, `ui-btn--sm`, `ui-input`, `ui-field__error`, `ui-page-header`, `ui-toolbar`, `ui-card` and `ui-group` are the app's own UI kit, and plugins may rely on them. So may CSS variables such as `var(--muted)`, `var(--hairline)` and `var(--fs-md)`, which follow the light and dark themes. The rest of the app's CSS may change between releases.

See the [SDK](sdk.md) for every hook.

## 5. Install it

Create the config API the page uses, then upload the plugin. Uploading needs an admin.

In the app: **Builder → Plugins → Register**. Give the id and a name, pick the `.tar.gz` or `.zip`, then turn the plugin on and choose its audience: everyone, or listed people, roles or groups.

In the API, `audience` holds `everyone` (true or false), `people` (email addresses, not person ids), `roles` (role names such as `member`) and `groups` (group names). An entry that matches nobody is kept without a warning, so check the emails.

In the desktop and iPhone apps a plugin runs with the app's own rights, in its window and with its access to the device. Install only plugins you trust as much as the server.

With the CLI, signed in as an admin:

```sh
omzero api POST /api/v1/platform/apis --data @apis/board-notes.json
omzero api PUT /api/v1/platform/plugins/acme.board --data '{"name": "Board"}'
omzero platform plugins version add acme.board --file bundle=@board.tar.gz
omzero api PATCH /api/v1/platform/plugins/acme.board \
  --data '{"enabled": true, "audience": {"everyone": true, "people": [], "roles": [], "groups": []}}'
```

The upload answers with the version, a digest and any warnings, and the new version becomes current. `PATCH` with `{"current_version": "0.1.0"}` rolls back to an earlier one.

A path the current version does not have is served from the newest other stored version that has it. A tab that loaded an earlier version keeps loading that version's chunks after an update or a rollback, until that version is deleted.

Every file comes with an ETag, so a reload checks it and gets `304 Not Modified` without the bytes. Chunks named as Vite names them, `assets/<name>-<8-character hash>.<ext>`, are cached for a year, since new content gets a new name; keep the hash in chunk names. Scripts, styles, JSON and other text go gzip-compressed to browsers that accept it.

A plugin can also live elsewhere: post `{"url": "https://plugins.example.com/board/remoteEntry.js"}` as JSON instead of a bundle, and the server reads `omegastar-plugin.json` next to the entry. The setting `plugins.url_hosts` limits which hosts such URLs may use.

The setting `plugins.max_bundle_mb` caps uploads; it is 20 MiB by default. A bundle may hold up to 1000 files.

## 6. Who sees it

Each person sees an enabled plugin when its audience reaches them. They can dismiss a plugin's contributions from their own layout. People also need the permissions of the APIs the plugin calls, such as `x.board-notes:read`; without them, those calls fail with `403` and the page should say so. Each config API brings the roles `x.<slug>:read`, `x.<slug>:write` and `x.<slug>:admin`. Give them to a person in **Access**, or with `omzero access user roles set <person id> --data '{"roles": ["member", "x.board-notes:read", "x.board-notes:write"]}'`, or to a group.

## 7. Update, turn off and remove

```sh
omzero platform plugins version add acme.board --file bundle=@board.tar.gz        # a new version, current at once
omzero api PATCH /api/v1/platform/plugins/acme.board --data '{"current_version": "0.1.0"}'   # back to an earlier one
omzero api PATCH /api/v1/platform/plugins/acme.board --data '{"enabled": false}'  # hidden from everyone, kept
omzero api PATCH /api/v1/platform/plugins/acme.board --data '{"enabled": true}'
omzero platform plugins delete acme.board                                         # the plugin and every version
```

Bump `version` in `omegastar-plugin.json` before each upload. Open tabs pick up a change when they reload.

Deleting a plugin leaves its data where it lives, in the config APIs it uses. Archive or purge those as [Config API](config-api.md#archive-and-purge) shows, for example `omzero api DELETE '/api/v1/platform/apis/board-notes?mode=purge'`.

## Example

[`examples/tasks-board`](https://github.com/couplet-physical-ai/omegastar-zero/tree/main/examples/tasks-board) is a complete plugin: a three-column board over a `tasks` config API, where moving a card is one `PATCH` of its status.
