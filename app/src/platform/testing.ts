// Test helpers: a plugin that contributes one space with a page per section, and a platform state holding plugins.
import { emptyLayout, pluginOverlays, resolve } from "./layout";
import type { PlatformState } from "./nav";
import type { ContributedSpace, PluginInput } from "./types";

const page = (title: string) => title.toLowerCase().replaceAll(" ", "-");

/** A plugin `id` whose space `space` has one page and one nav entry per title in `pages` (ids are the titles in lower case). */
export function pluginWithSpace(id: string, space: ContributedSpace, pages: readonly string[]): PluginInput {
  return {
    id,
    version: "1.0.0",
    digest: "d",
    remote: { name: id.replaceAll(/[.-]/g, "_"), entry: `/plugins/${id}/remoteEntry.js` },
    exposes: { "./App": { kind: "page" } },
    contributes: {
      spaces: [space],
      pages: pages.map((title) => ({ id: page(title), title, component: "./App" })),
      nav: pages.map((title) => ({ space: space.id, page: page(title), label: title })),
    },
    settings: {},
    status: "installed",
  };
}

/** The platform state of a person these plugins reach, on an empty base layout. */
export function platformWith(plugins: PluginInput[]): PlatformState {
  return { status: "ready", layout: resolve(emptyLayout(), pluginOverlays(plugins)), plugins, error: null };
}

/** The procure add-on's UI as a service module registers it: no `group` in its manifest. */
export const procurePlugin = (): PluginInput =>
  pluginWithSpace("service.procure", { id: "procure", name: "Procurement", icon: "box", home: "home" }, ["Home", "Requests", "Approvals"]);

/** An ordinary plugin with a space and no `group`: a titled list under More. */
export const boardPlugin = (): PluginInput => pluginWithSpace("acme.board", { id: "board", name: "Board", home: "main" }, ["Main"]);
