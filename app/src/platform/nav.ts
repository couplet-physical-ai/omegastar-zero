// The platform layout for the signed-in person, loaded once per window and shared: the server's inputs (their
// overlays and plugins) resolved on the server's base. `usePlatformNav()` turns it into sidebar spaces.
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { api } from "../api/client";
import { useOptionalSession } from "../shell/session";
import { trimForAccess } from "./access";
import { layoutBase, layoutInputs } from "./api";
import { emptyLayout, inputOverlays, pluginOverlays, resolve } from "./layout";
import { pagePath } from "./sdk";
import type { Layout, LayoutNode, PluginInput } from "./types";

export interface PlatformState {
  status: "idle" | "loading" | "ready" | "error";
  layout: Layout;
  plugins: PluginInput[];
  error: unknown;
}

let state: PlatformState = { status: "idle", layout: emptyLayout(), plugins: [], error: null };
const subs = new Set<() => void>();

function set(next: PlatformState) {
  state = next;
  for (const f of subs) f();
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
};

/**
 * The signed-in person's roles from the shell's session, which trim the layout. Inside the shell the layout does
 * not ask `/api/me` again; a view mounted without a session (the plugin harness, some tests) still asks.
 */
let sessionRoles: readonly string[] | null = null;

const rolesNow = async (): Promise<readonly string[]> => sessionRoles ?? (await api.get<{ roles: string[] }>("/api/me")).roles;

/**
 * Loads the inputs and base and resolves them, leaving out no-code pages the person may not use.
 * Failures leave an empty layout and the error.
 */
export async function loadPlatform(): Promise<PlatformState> {
  // The reads go out together. The base does not need the inputs, so it does not wait for them.
  const [inputs, roles, stored] = await Promise.all([layoutInputs(), rolesNow(), layoutBase().catch(() => null)]);
  const base = stored ?? emptyLayout(inputs.base_version);
  const resolved = resolve(base, [...inputOverlays(inputs.overlays), ...pluginOverlays(inputs.plugins)]);
  const layout = trimForAccess(resolved, roles);
  return { status: "ready", layout: { ...layout, revision: inputs.revision }, plugins: inputs.plugins, error: null };
}

let inflight: Promise<void> | null = null;
/** When the layout was last asked for (`Date.now()`). */
let loadedAt = 0;

/**
 * Loads (again) the layout every platform hook shows, e.g. after the builder saved an overlay.
 * When loading it again fails, a window keeps the layout it has, so a dropped connection does not empty the sidebar.
 */
export function refreshPlatform(): Promise<void> {
  if (inflight) return inflight;
  const had = state.status === "ready" ? state : null;
  set({ ...state, status: had ? "ready" : "loading" });
  loadedAt = Date.now();
  inflight = loadPlatform()
    .then(set, (error: unknown) => set(had ?? { status: "error", layout: emptyLayout(), plugins: [], error }))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Tests and the dev harness put a layout in directly. */
export function setPlatformState(next: PlatformState): void {
  set(next);
}

/** At most this often, a window that comes back into view loads the layout again (new plugins, changed pages). */
const FOCUS_REFRESH_MS = 60_000;
let watching = false;

function refreshOnReturn(): void {
  if (watching || typeof document === "undefined") return;
  watching = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || state.status !== "ready") return;
    if (Date.now() - loadedAt < FOCUS_REFRESH_MS) return;
    void refreshPlatform();
  });
}

/**
 * At most this often, opening a page loads the layout again.
 * A plugin updated since the window loaded (a new version, a new digest) then shows its new version on that open.
 * An app that stays in the foreground never reloads the window, and the page is already there to show.
 */
const OPEN_REFRESH_MS = 10_000;

/** A page opens: load the layout again when the window's copy is older than [`OPEN_REFRESH_MS`]. */
export function refreshOnOpen(): void {
  if (state.status !== "ready" || Date.now() - loadedAt < OPEN_REFRESH_MS) return;
  void refreshPlatform();
}

export function usePlatform(): PlatformState {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  const roles = useOptionalSession()?.me.roles ?? null;
  // Set before the effect below loads the layout, so the first load already uses them.
  useEffect(() => {
    if (roles) sessionRoles = roles;
  }, [roles]);
  useEffect(() => {
    refreshOnReturn();
    if (state.status === "idle") void refreshPlatform();
  }, []);
  return s;
}

export interface PlatformNavItem {
  id: string;
  label: string;
  icon?: string;
  page: string;
  path: string;
}

export interface PlatformSpace {
  id: string;
  title: string;
  icon?: string;
  /** Where clicking the space goes: its home page, else its first entry. */
  path: string | null;
  items: PlatformNavItem[];
  /** Whether the sidebar shows it as its own collapsible group instead of a titled list under More. */
  group: boolean;
}

const visible = (n: LayoutNode) => n.hidden !== true;

/** The plugin ids the server gives service modules' UIs: `service.<module id>`. */
const SERVICE_PLUGIN = "service.";

/**
 * Whether a space is a sidebar group: as the plugin that contributes it says (`contributes.spaces[].group`).
 * Without a word from it, a space is a group when the plugin is a service module's UI, an app of its own with several
 * pages.
 * Spaces of other plugins and of the base layout stay titled lists under More, as before.
 */
export function isGroupSpace(space: LayoutNode, plugins: readonly PluginInput[]): boolean {
  const plugin = space.plugin === undefined ? undefined : plugins.find((p) => p.id === space.plugin && p.status !== "dismissed");
  if (!plugin) return false;
  return plugin.contributes.spaces?.find((s) => s.id === space.id)?.group ?? plugin.id.startsWith(SERVICE_PLUGIN);
}

/** The visible spaces with their visible nav entries that open a page that exists and is visible. */
export function spacesOf(layout: Layout, plugins: readonly PluginInput[] = []): PlatformSpace[] {
  const open = (id: string | undefined): id is string => {
    const p = id ? layout.pages[id] : undefined;
    return p !== undefined && visible(p);
  };
  return layout.spaces.filter(visible).map((s) => {
    const items = (s.nav ?? [])
      .filter((n) => visible(n) && open(n.page))
      .map((n) => {
        const page = n.page ?? "";
        const item: PlatformNavItem = { id: n.id, label: n.label ?? n.title ?? layout.pages[page]?.title ?? n.id, page, path: pagePath(page, n.params) };
        const icon = n.icon ?? layout.pages[page]?.icon;
        if (icon) item.icon = icon;
        return item;
      });
    const home = open(s.home) ? pagePath(s.home) : (items[0]?.path ?? null);
    const space: PlatformSpace = { id: s.id, title: s.title ?? s.label ?? s.id, path: home, items, group: isGroupSpace(s, plugins) };
    if (s.icon) space.icon = s.icon;
    return space;
  });
}

/** Sidebar spaces from the signed-in person's resolved layout. */
export function usePlatformNav(): PlatformSpace[] {
  const { layout, plugins } = usePlatform();
  return useMemo(() => spacesOf(layout, plugins), [layout, plugins]);
}
