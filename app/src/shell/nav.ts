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
export const SYSTEM_MODULES: ReadonlySet<string> = new Set(["setup", "mcp", "platform", "notify", "services", "mentions"]);

/** Modules that Settings may not turn off, since the app needs them to sign in. */
export const REQUIRED_MODULES: ReadonlySet<string> = new Set(["setup", "access"]);

const ICONS: Record<string, IconName> = {
  tasks: "task",
  people: "people",
  connections: "link",
  access: "shield",
  passwords: "lock",
  chat: "chat",
  meet: "video",
  docs: "doc",
  erp: "list",
  builder: "grid",
  platform: "database",
  mcp: "terminal",
  notify: "bell",
  services: "server",
  proxmox: "server",
};

export const moduleIcon = (id: string): IconName => ICONS[id] ?? "box";

export type Viewer = "admin" | "member";

/** Whether `viewer` may open the registry entry at all, enabled or not. */
export const visibleTo = (entry: ModuleEntry, viewer: Viewer): boolean => viewer === "admin" || !entry.admin;

/** Modules the nav shows first, in this order. Everything else waits under More. */
export const PRIMARY_MODULES: readonly string[] = ["tasks", "chat", "docs"];

/**
 * Registry pages the nav keeps while the server lists no such module: the page says how to set it up.
 * Tasks arrives as a service module, so a fresh server has none.
 */
export const SETUP_PAGES: ReadonlySet<string> = new Set(["tasks", "erp"]);

/** Whether the server lists module `id` as enabled. */
export const isEnabled = (server: readonly ServerModule[] | null, id: string): boolean =>
  server?.some((module) => module.id === id && module.enabled) ?? false;

/**
 * The nav: registry entries in their order, then server modules the registry does not know
 * (plugins), each kept only while the server says its module is enabled. Service modules are left out:
 * their pages arrive through the layout as plugin pages. Admin-only pages are left out for members.
 * `SETUP_PAGES` stay either way. Without a server list every visible registry entry shows.
 */
export function navEntries(
  registry: readonly ModuleEntry[],
  server: readonly ServerModule[] | null,
  viewer: Viewer,
): ModuleEntry[] {
  const visible = registry.filter((entry) => visibleTo(entry, viewer));
  if (!server) return visible;
  const byId = new Map(server.map((module) => [module.id, module]));
  const known = visible.filter((entry) => SETUP_PAGES.has(entry.id) || (byId.get(entry.server ?? entry.id)?.enabled ?? false));
  const extra = server
    .filter((module) => module.enabled && !SYSTEM_MODULES.has(module.id) && module.kind !== "service")
    .filter((module) => !registry.some((entry) => entry.id === module.id))
    .map((module) => ({ id: module.id, name: module.name, path: `/${module.id}` }));
  return [...known, ...extra];
}

/** Splits the nav into the primary entries, in `PRIMARY_MODULES` order, and the rest for More, in nav order. */
export function splitNav<T extends { id: string }>(entries: readonly T[]): { primary: T[]; more: T[] } {
  const primary = PRIMARY_MODULES.flatMap((id) => entries.filter((entry) => entry.id === id));
  return { primary, more: entries.filter((entry) => !primary.includes(entry)) };
}

/**
 * Where `/` goes: the first of Tasks, Chat and Docs that works on this server, else the first page.
 * Tasks counts only once the server lists it; until then its page only says it is not set up.
 */
export function landingPath(entries: readonly ModuleEntry[], server: readonly ServerModule[] | null): string | null {
  const works = (entry: ModuleEntry) => !SETUP_PAGES.has(entry.id) || isEnabled(server, entry.server ?? entry.id);
  const { primary, more } = splitNav(entries);
  return (primary.find(works) ?? more.find(works) ?? entries[0])?.path ?? null;
}
