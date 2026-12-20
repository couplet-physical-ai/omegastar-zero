import type { ModuleEntry } from "../modules/registry";
import type { PlatformSpace } from "../platform";
import { type IconName, iconNames } from "../ui";

export interface ServerModule {
  id: string;
  name: string;
  enabled: boolean;
  /** `service` for a service module, whose pages come in as a plugin under `/p/`. */
  kind?: "built_in" | "service";
}

/** Server modules with no page of their own: they run behind the scenes or live under Settings (the audit log does). */
export const SYSTEM_MODULES: ReadonlySet<string> = new Set(["setup", "mcp", "platform", "notify", "services", "mentions", "ui", "audit"]);

/** Modules that Settings may not turn off: the app needs them to sign in and to lay out its sidebar. */
export const REQUIRED_MODULES: ReadonlySet<string> = new Set(["setup", "access", "ui"]);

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
  drive: "folder",
  sign: "pencil",
  expenses: "receipt",
  crm: "briefcase",
};

export const moduleIcon = (id: string): IconName => ICONS[id] ?? "box";

/** A space's or a space page's icon by the name its plugin gave, or a page glyph for a name the app lacks. */
export const spaceIcon = (icon: string | undefined): IconName => iconNames.find((name) => name === icon) ?? "doc";

export type Viewer = "admin" | "member";

/** Whether `viewer` may open the registry entry at all, enabled or not. */
export const visibleTo = (entry: ModuleEntry, viewer: Viewer): boolean => viewer === "admin" || !entry.admin;

/**
 * Pages that only open for people holding one of these permissions, as each page's own guard checks them
 * (Access reads `access:read` or `access:admin`; the Proxmox server answers 403 without `proxmox:read`).
 */
export const PAGE_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  access: ["access:read", "access:admin"],
  proxmox: ["proxmox:read", "proxmox:admin"],
};

/** Whether a person who holds what `can` says may use the page of `entry`. */
export const usableBy = (entry: { id: string }, can: (permission: string) => boolean): boolean =>
  PAGE_PERMISSIONS[entry.id]?.some(can) ?? true;

/** Modules the nav shows first, in this order, until someone saves a layout. Everything else waits under More. */
export const PRIMARY_MODULES: readonly string[] = ["tasks", "chat", "docs"];

/** Which module ids sit at the top of the sidebar and which under More, each in order. */
export interface SidebarLayout {
  pinned: readonly string[];
  more: readonly string[];
}

/** The layout while nobody has saved one. */
export const BUILT_IN_LAYOUT: SidebarLayout = { pinned: PRIMARY_MODULES, more: [] };

/**
 * Registry pages the nav keeps while the server lists no such module: the page says how to set it up.
 * Tasks arrives as a service module, so a fresh server has none.
 */
export const SETUP_PAGES: ReadonlySet<string> = new Set(["tasks", "erp"]);

/**
 * Whether a service module holds `id`. One installed on v0.2.5 may hold the id of a built-in module new in v0.3.0,
 * such as crm. The built-in module's page and settings then stay away until the service module is removed.
 */
export const serviceHolds = (server: readonly ServerModule[] | null, id: string): boolean =>
  server?.some((module) => module.id === id && module.kind === "service") ?? false;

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
  can: (permission: string) => boolean = () => true,
): ModuleEntry[] {
  const visible = registry.filter((entry) => visibleTo(entry, viewer) && usableBy(entry, can));
  if (!server) return visible;
  // Registry pages are built-in pages: a service module under the same id opens none of them.
  const byId = new Map(server.filter((module) => module.kind !== "service").map((module) => [module.id, module]));
  const known = visible.filter((entry) => SETUP_PAGES.has(entry.id) || (byId.get(entry.server ?? entry.id)?.enabled ?? false));
  const extra = server
    .filter((module) => module.enabled && !SYSTEM_MODULES.has(module.id) && module.kind !== "service")
    .filter((module) => !registry.some((entry) => entry.id === module.id))
    .map((module) => ({ id: module.id, name: module.name, path: `/${module.id}` }));
  return [...known, ...extra];
}

/** A space shown as its own collapsible sidebar group. A layout places it by `id`, the space's id, as it places a module. */
export interface NavGroup {
  id: string;
  name: string;
  group: true;
  space: PlatformSpace;
}

/** One row of the sidebar: a module's page or a group. */
export type NavItem = ModuleEntry | NavGroup;

export const isGroup = (item: { id: string; group?: boolean }): boolean => item.group === true;

/** The ids a sidebar layout can name, as the server checks them. */
const LAYOUT_ID = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * The spaces that show as sidebar groups, and the rest, which stay titled lists under More. A space that asks to be
 * a group stays a list when it has no pages or when a layout cannot name its id. It also stays a list when a module
 * of the nav has that id.
 */
export function navGroups(spaces: readonly PlatformSpace[], entries: readonly { id: string }[]): { groups: NavGroup[]; lists: PlatformSpace[] } {
  const groups: NavGroup[] = [];
  const lists: PlatformSpace[] = [];
  for (const space of spaces) {
    const taken = entries.some((entry) => entry.id === space.id) || groups.some((group) => group.id === space.id);
    if (space.group && space.items.length > 0 && LAYOUT_ID.test(space.id) && !taken) groups.push({ id: space.id, name: space.title, group: true, space });
    else lists.push(space);
  }
  return { groups, lists };
}

/**
 * Splits the nav by `layout`: its pinned entries in its order, then for More its More entries in its order
 * and every other entry in nav order. Ids the nav lacks are skipped, so a page the person cannot open never shows.
 * A group neither list names joins the pinned ones at their end, so a module that brings a group shows
 * without anyone arranging the sidebar.
 */
export function splitNav<T extends { id: string; group?: boolean }>(entries: readonly T[], layout: SidebarLayout = BUILT_IN_LAYOUT): { primary: T[]; more: T[] } {
  const pick = (ids: readonly string[]) => ids.flatMap((id) => entries.filter((entry) => entry.id === id));
  const primary = pick(layout.pinned);
  const listed = pick(layout.more).filter((entry) => !primary.includes(entry));
  const rest = entries.filter((entry) => !primary.includes(entry) && !listed.includes(entry));
  return { primary: [...primary, ...rest.filter(isGroup)], more: [...listed, ...rest.filter((entry) => !isGroup(entry))] };
}

/**
 * Where `/` goes: the first pinned page that works on this server, else the first page.
 * Tasks counts only once the server lists it; until then its page only says it is not set up.
 */
export function landingPath(entries: readonly ModuleEntry[], server: readonly ServerModule[] | null, layout?: SidebarLayout): string | null {
  const works = (entry: ModuleEntry) => !SETUP_PAGES.has(entry.id) || isEnabled(server, entry.server ?? entry.id);
  const { primary, more } = splitNav(entries, layout);
  return (primary.find(works) ?? more.find(works) ?? entries[0])?.path ?? null;
}
