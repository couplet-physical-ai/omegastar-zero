// The platform layout for the signed-in person, loaded once per window and shared: the server's inputs (their
// overlays and plugins) resolved on the server's base. `usePlatformNav()` turns it into sidebar spaces.
import { useEffect, useSyncExternalStore } from "react";

import { api } from "../api/client";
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
 * Loads the inputs and base and resolves them, leaving out no-code pages the person may not use.
 * Failures leave an empty layout and the error.
 */
export async function loadPlatform(): Promise<PlatformState> {
  const [inputs, me] = await Promise.all([layoutInputs(), api.get<{ roles: string[] }>("/api/me")]);
  const base = await layoutBase().catch(() => emptyLayout(inputs.base_version));
  const resolved = resolve(base, [...inputOverlays(inputs.overlays), ...pluginOverlays(inputs.plugins)]);
  const layout = trimForAccess(resolved, me.roles);
  return { status: "ready", layout: { ...layout, revision: inputs.revision }, plugins: inputs.plugins, error: null };
}

let inflight: Promise<void> | null = null;

/** Loads (again) the layout every platform hook shows, e.g. after the builder saved an overlay. */
export function refreshPlatform(): Promise<void> {
  if (inflight) return inflight;
  set({ ...state, status: state.status === "ready" ? "ready" : "loading" });
  inflight = loadPlatform()
    .then(set, (error: unknown) => set({ status: "error", layout: emptyLayout(), plugins: [], error }))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Tests and the dev harness put a layout in directly. */
export function setPlatformState(next: PlatformState): void {
  set(next);
}

export function usePlatform(): PlatformState {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => {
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
}

const visible = (n: LayoutNode) => n.hidden !== true;

/** The visible spaces with their visible nav entries that open a page that exists and is visible. */
export function spacesOf(layout: Layout): PlatformSpace[] {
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
    const space: PlatformSpace = { id: s.id, title: s.title ?? s.label ?? s.id, path: home, items };
    if (s.icon) space.icon = s.icon;
    return space;
  });
}

/** Sidebar spaces from the signed-in person's resolved layout. */
export function usePlatformNav(): PlatformSpace[] {
  return spacesOf(usePlatform().layout);
}
