import type { ModuleEntry } from "../modules/registry";
import type { IconName } from "../ui";

export interface ServerModule {
  id: string;
  name: string;
  enabled: boolean;
}

/** Server modules with no page of their own: they run behind the scenes or live under Settings. */
export const SYSTEM_MODULES: ReadonlySet<string> = new Set(["setup", "mcp", "platform"]);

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
};

export const moduleIcon = (id: string): IconName => ICONS[id] ?? "box";

/** App pages that sit on another server module rather than one of their own id. */
const BACKED_BY: Readonly<Record<string, string>> = { builder: "platform" };

/** App pages only admins see. */
export const ADMIN_ONLY: ReadonlySet<string> = new Set(["builder"]);

export type Viewer = "admin" | "member";

/** Whether `viewer` may open the registry entry with this id at all, enabled or not. */
export const visibleTo = (id: string, viewer: Viewer): boolean => viewer === "admin" || !ADMIN_ONLY.has(id);

/**
 * The sidebar: registry entries in their order, then server modules the registry does not know
 * (plugins), each kept only while the server says its module is enabled. Admin-only pages are left
 * out for members. Without a server list every visible registry entry shows.
 */
export function navEntries(
  registry: readonly ModuleEntry[],
  server: readonly ServerModule[] | null,
  viewer: Viewer,
): ModuleEntry[] {
  const visible = registry.filter((entry) => visibleTo(entry.id, viewer));
  if (!server) return visible;
  const byId = new Map(server.map((module) => [module.id, module]));
  const known = visible.filter((entry) => byId.get(BACKED_BY[entry.id] ?? entry.id)?.enabled ?? false);
  const extra = server
    .filter((module) => module.enabled && !SYSTEM_MODULES.has(module.id))
    .filter((module) => !registry.some((entry) => entry.id === module.id))
    .map((module) => ({ id: module.id, name: module.name, path: `/${module.id}` }));
  return [...known, ...extra];
}
