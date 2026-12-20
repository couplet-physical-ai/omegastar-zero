import type { ModuleEntry } from "../modules/registry";

/**
 * Where an address typed with a module's id belongs when the module's page lives elsewhere,
 * as `/meet/x` for Meetings at `/meetings`. Null when the path is not such an alias.
 */
export function aliasPath(path: string, entries: readonly ModuleEntry[]): string | null {
  const [, first = "", ...rest] = path.split("/");
  const entry = entries.find((item) => item.id === first && item.path !== `/${item.id}`);
  if (!entry) return null;
  return rest.length > 0 ? `${entry.path}/${rest.join("/")}` : entry.path;
}
