import type { ModuleEntry } from "../modules/registry";
import type { IconName } from "../ui";

export interface ServerModule {
  id: string;
  name: string;
  enabled: boolean;
  /** `service` for a service module, whose pages come in as a plugin under `/p/`. */
  kind?: "built_in" | "service";
}

/** Server modules with no page of their own: they run behind the scenes or live under Settings. */
export const SYSTEM_MODULES: ReadonlySet<string> = new Set(["setup", "mcp", "platform", "notify", "services"]);

/** Modules that Settings may not turn off, since the app needs them to sign in. */
export const REQUIRED_MODULES: ReadonlySet<string> = new Set(["setup", "access"]);

const ICONS: Record<string, IconName> = {
  people: "people",
  connections: "link",
  access: "shield",
  passwords: "lock",
  chat: "chat",
  docs: "doc",
  builder: "grid",
  platform: "database",
  mcp: "terminal",
  notify: "bell",
  services: "server",
};

export const moduleIcon = (id: string): IconName => ICONS[id] ?? "box";

export type Viewer = "admin" | "member";

/** Whether `viewer` may open the registry entry at all, enabled or not. */
export const visibleTo = (entry: ModuleEntry, viewer: Viewer): boolean => viewer === "admin" || !entry.admin;

/**
 * The sidebar: registry entries in their order, then server modules the registry does not know
 * (plugins), each kept only while the server says its module is enabled. Service modules are left out:
 * their pages arrive through the layout as plugin pages. Admin-only pages are left out for members.
 * Without a server list every visible registry entry shows.
 */
export function navEntries(
  registry: readonly ModuleEntry[],
  server: readonly ServerModule[] | null,
  viewer: Viewer,
): ModuleEntry[] {
  const visible = registry.filter((entry) => visibleTo(entry, viewer));
  if (!server) return visible;
  const byId = new Map(server.map((module) => [module.id, module]));
  const known = visible.filter((entry) => byId.get(entry.server ?? entry.id)?.enabled ?? false);
  const extra = server
    .filter((module) => module.enabled && !SYSTEM_MODULES.has(module.id) && module.kind !== "service")
    .filter((module) => !registry.some((entry) => entry.id === module.id))
    .map((module) => ({ id: module.id, name: module.name, path: `/${module.id}` }));
  return [...known, ...extra];
}

/** Modules a phone keeps on its tab bar first, in this order of preference. */
export const PHONE_TABS: readonly string[] = ["chat", "people", "docs", "passwords", "connections", "access"];

/**
 * Splits the nav for a phone: up to `slots` entries for the tab bar and the rest for the "More" sheet.
 * `PHONE_TABS` picks the bar first, then nav order fills it; the bar keeps nav order.
 */
export function phoneTabs<T extends { id: string }>(entries: readonly T[], slots = 4): { bar: T[]; more: T[] } {
  const rank = (entry: T) => {
    const at = PHONE_TABS.indexOf(entry.id);
    return at < 0 ? PHONE_TABS.length + entries.indexOf(entry) : at;
  };
  const chosen = new Set(entries.toSorted((a, b) => rank(a) - rank(b)).slice(0, slots));
  return { bar: entries.filter((entry) => chosen.has(entry)), more: entries.filter((entry) => !chosen.has(entry)) };
}
