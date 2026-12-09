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
};

export const moduleIcon = (id: string): IconName => ICONS[id] ?? "box";

/**
 * The sidebar: registry entries in their order, then server modules the registry does not know
 * (plugins), each kept only while the server says it is enabled. Without a server list every
 * registry entry shows.
 */
export function navEntries(
  registry: readonly ModuleEntry[],
  server: readonly ServerModule[] | null,
): ModuleEntry[] {
  if (!server) return [...registry];
  const byId = new Map(server.map((module) => [module.id, module]));
  const known = registry.filter((entry) => byId.get(entry.id)?.enabled ?? false);
  const extra = server
    .filter((module) => module.enabled && !SYSTEM_MODULES.has(module.id))
    .filter((module) => !registry.some((entry) => entry.id === module.id))
    .map((module) => ({ id: module.id, name: module.name, path: `/${module.id}` }));
  return [...known, ...extra];
}
