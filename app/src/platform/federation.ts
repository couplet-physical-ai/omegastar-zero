// Module Federation host: registers each plugin's remote entry at runtime and loads its exposes, sharing React,
// React DOM and the SDK as singletons so plugins render inside the app's own React tree.
import * as React from "react";
import type { ComponentType } from "react";
import * as ReactDom from "react-dom";
import * as ReactDomClient from "react-dom/client";
import * as JsxRuntime from "react/jsx-runtime";
import { getInstance, init, loadRemote, registerRemotes } from "@module-federation/runtime";

import { serverAssetUrl } from "../mobile/native";
import * as Sdk from "./sdk";
import type { PluginInput } from "./types";

export const HOST_NAME = "omegastar_zero_host";

type Shared = NonNullable<Parameters<typeof init>[0]["shared"]>;

const share = (version: string, module: unknown) => ({
  version,
  scope: "default",
  get: () => Promise.resolve(() => module),
  shareConfig: { singleton: true, requiredVersion: `^${version}` },
});

/** The singletons every remote gets from the host instead of bundling its own. */
export function sharedModules(): Shared {
  return {
    react: share(React.version, React),
    "react/jsx-runtime": share(React.version, JsxRuntime),
    "react-dom": share(React.version, ReactDom),
    "react-dom/client": share(React.version, ReactDomClient),
    "@omegastar-zero/sdk": share(Sdk.SDK_VERSION, Sdk),
  } as Shared;
}

function federation() {
  return getInstance() ?? init({ name: HOST_NAME, remotes: [], shared: sharedModules() });
}

export class PluginLoadError extends Error {
  readonly code: "no_expose" | "bad_export" | "load_failed";

  constructor(code: PluginLoadError["code"], message: string) {
    super(message);
    this.name = "PluginLoadError";
    this.code = code;
  }
}

/** `./Board` and `Board` name the same expose. */
export const exposeKey = (expose: string): string => expose.replace(/^\.\//, "");

const registered = new Map<string, string>();

/** Registers a remote's entry; a changed entry (a new version) replaces the old one. */
export function registerRemote(name: string, entry: string): void {
  const prev = registered.get(name);
  if (prev === entry) return;
  federation();
  registerRemotes([{ name, entry, type: "module" }], { force: prev !== undefined });
  registered.set(name, entry);
}

/** Loads one expose of a plugin and returns its default export as a component. */
export async function loadPluginComponent(plugin: PluginInput, expose: string): Promise<ComponentType<Record<string, unknown>>> {
  const key = exposeKey(expose);
  if (!plugin.exposes[`./${key}`] && !plugin.exposes[key]) {
    throw new PluginLoadError("no_expose", `${plugin.id} has no ./${key}.`);
  }
  registerRemote(plugin.remote.name, serverAssetUrl(plugin.remote.entry));
  let mod: { default?: unknown } | null;
  try {
    mod = await loadRemote<{ default?: unknown }>(`${plugin.remote.name}/${key}`);
  } catch (e) {
    throw new PluginLoadError("load_failed", e instanceof Error ? e.message : String(e));
  }
  const C = mod?.default;
  if (typeof C !== "function" && !(C && typeof C === "object")) {
    throw new PluginLoadError("bad_export", `${plugin.id}'s ./${key} has no default export to render.`);
  }
  return C as ComponentType<Record<string, unknown>>;
}
