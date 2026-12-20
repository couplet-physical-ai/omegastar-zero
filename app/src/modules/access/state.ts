export const levels = ["read", "write", "admin"] as const;

export type PermissionLevel = (typeof levels)[number];

export interface PermissionCatalogItem {
  id: string;
  module: string;
  level: string;
  /** What a module's own permission, such as `drive:share_public`, allows; absent for the three levels. */
  description?: string;
}

/** Plain names for module ids, matching the sidebar and the Modules settings page. */
const MODULE_NAMES: Record<string, string> = {
  access: "Access",
  audit: "Audit log",
  crm: "CRM",
  erp: "ERP",
  identity: "Access",
  mcp: "MCP",
  meet: "Meetings",
  nda: "NDA",
  notify: "Notifications",
  passwords: "Passwords",
  platform: "Builder",
  procure: "Procurement",
  services: "Service modules",
  ui: "Sidebar",
  vault: "Passwords",
};

/** The names service modules give themselves in their manifests, as `GET /api/modules` lists them. */
const SERVICE_NAMES = new Map<string, string>();

/** Remembers the names of the server's service modules for [`moduleLabel`]. */
export function knowModuleNames(modules: readonly { id: string; name: string; kind?: string }[]): void {
  for (const module of modules) {
    if (module.kind === "service" && module.name.trim() !== "") SERVICE_NAMES.set(module.id, module.name);
  }
}

/** The name a person reads for a module id: `erp` is ERP, `x.vendor_list` is the Vendor list API. */
export function moduleLabel(id: string): string {
  if (Object.hasOwn(MODULE_NAMES, id)) return MODULE_NAMES[id] as string;
  const named = SERVICE_NAMES.get(id);
  if (named !== undefined) return named;
  if (id.startsWith("x.") && id.length > 2) {
    const words = id.slice(2).replace(/[_-]+/g, " ").trim();
    return `${words.charAt(0).toUpperCase()}${words.slice(1)} API`;
  }
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : id;
}

/** Whether a catalog entry is one of the three levels rather than a module's own permission. */
export const isLevel = (level: string): boolean => (levels as readonly string[]).includes(level);

/** A module's own permissions, such as `erp:approve` and `drive:share_public`, in id order. */
export const ownPermissions = (catalog: readonly PermissionCatalogItem[]): PermissionCatalogItem[] =>
  catalog.filter((item) => !isLevel(item.level)).toSorted((a, b) => a.id.localeCompare(b.id));

/** What a role form submits: the highest level of each module, then the own permissions granted. */
export function rolePermissions(catalog: readonly PermissionCatalogItem[], granted: readonly string[]): string[] {
  const own = ownPermissions(catalog).filter((item) => granted.includes(item.id)).map((item) => item.id);
  return [...selectedPermissions(permissionMatrix(catalog, granted)), ...own];
}

export interface PermissionMatrix {
  [module: string]: Record<PermissionLevel, boolean>;
}

export interface AccessUser {
  id: string;
  email: string;
  name: string;
  enabled: boolean;
}

export interface AccessGroup {
  id: string;
  name: string;
  path: string;
  parent_id: string | null;
}

export interface UserRoleSummary {
  roles: string[];
  permissions: string[];
}

export interface CurrentUser {
  permissions: string[];
}

export interface AccessRole {
  name: string;
  description: string;
  kind: "builtin" | "permission" | "custom";
  permissions: string[];
}

export interface EffectivePermission {
  id: string;
  module: string;
  level: string;
  sources: string[];
}

const levelRank = (level: string): number => levels.indexOf(level as PermissionLevel);

export function permissionMatrix(
  catalog: readonly PermissionCatalogItem[],
  granted: readonly string[] = [],
): PermissionMatrix {
  const rankByModule = new Map<string, number>();
  for (const permission of catalog) {
    if (!granted.includes(permission.id)) continue;
    const rank = levelRank(permission.level);
    if (rank >= 0) rankByModule.set(permission.module, Math.max(rankByModule.get(permission.module) ?? -1, rank));
  }
  const matrix: PermissionMatrix = {};
  for (const permission of catalog) {
    const row = matrix[permission.module] ?? { read: false, write: false, admin: false };
    const rank = levelRank(permission.level);
    if (rank >= 0 && rank <= (rankByModule.get(permission.module) ?? -1)) row[permission.level as PermissionLevel] = true;
    matrix[permission.module] = row;
  }
  return matrix;
}

export function setPermission(
  matrix: PermissionMatrix,
  module: string,
  level: PermissionLevel,
  checked: boolean,
): PermissionMatrix {
  const current = matrix[module];
  if (!current) return matrix;
  const next = { ...current };
  const selectedRank = levelRank(level);
  for (const candidate of levels) {
    const candidateRank = levelRank(candidate);
    if (checked && candidateRank <= selectedRank) next[candidate] = true;
    if (!checked && candidateRank >= selectedRank) next[candidate] = false;
  }
  return { ...matrix, [module]: next };
}

export function selectedPermissions(matrix: PermissionMatrix): string[] {
  const selected: string[] = [];
  for (const module of Object.keys(matrix).toSorted()) {
    const row = matrix[module];
    if (!row) continue;
    const level = levels.toReversed().find((candidate) => row[candidate]);
    if (level) selected.push(`${module}:${level}`);
  }
  return selected;
}

export function mergeEffectiveAccess(
  effective: readonly string[],
  assignedRoles: readonly string[],
  roles: readonly AccessRole[],
): EffectivePermission[] {
  const byName = new Map(roles.map((role) => [role.name, role]));
  const sources = new Map<string, Set<string>>();
  for (const roleName of assignedRoles) {
    const role = byName.get(roleName);
    const permissions = role?.permissions ?? (roleName.includes(":") ? [roleName] : []);
    for (const permission of permissions) {
      const entries = sources.get(permission) ?? new Set<string>();
      entries.add(roleName);
      sources.set(permission, entries);
    }
  }
  return [...new Set(effective)].toSorted().map((id) => {
    const separator = id.indexOf(":");
    const module = separator >= 0 ? id.slice(0, separator) : id;
    const level = separator >= 0 ? id.slice(separator + 1) : "";
    return {
      id,
      module,
      level,
      sources: [...(sources.get(id) ?? [])].toSorted(),
    };
  });
}

const BUILT_IN_ROLE_TEXT: Record<string, string> = {
  admin: "Can do everything, including who gets which access.",
  member: "The everyday role: uses every module, changes no settings.",
  guest: "Sees only what people share with them.",
};

/**
 * The line under a role's name. A built-in role carries the identity server's own note (`omz admin`).
 * That note means nothing to a person, so a built-in role gets a plain line; a custom role shows what its maker wrote.
 */
/**
 * Whether a module that this server does not run made the role, such as `inventory:read`:
 * its name is `<module>:<permission>` and the permission catalog has nothing of that module.
 */
export function leftByModule(role: Pick<AccessRole, "name" | "kind">, catalog: readonly PermissionCatalogItem[]): boolean {
  const colon = role.name.indexOf(":");
  if (role.kind !== "custom" || colon < 1 || catalog.length === 0) return false;
  const module = role.name.slice(0, colon);
  return !catalog.some((item) => item.module === module);
}

/** The names people read for the built-in roles, as Settings and the add-person form show them. */
const BUILT_IN_TITLES: Record<string, string> = { admin: "Admin", member: "Member", guest: "Guest" };

/** The name a role shows: Admin, Member or Guest for the built-in roles, a custom role's own name otherwise. */
export function roleTitle(name: string): string {
  return Object.hasOwn(BUILT_IN_TITLES, name) ? (BUILT_IN_TITLES[name] as string) : name;
}

/** The badge of a role in the roles list and its page. */
export function roleBadge(role: Pick<AccessRole, "name" | "kind">, catalog: readonly PermissionCatalogItem[]): string {
  if (role.kind === "builtin") return "Built-in";
  return leftByModule(role, catalog) ? "Removed module" : "Custom";
}

export function roleDescription(role: Pick<AccessRole, "name" | "kind"> & { description?: string | null }): string {
  const written = role.description?.trim() ?? "";
  const own = written.startsWith("omz ") ? "" : written;
  if (role.kind === "builtin" && Object.hasOwn(BUILT_IN_ROLE_TEXT, role.name)) return BUILT_IN_ROLE_TEXT[role.name] as string;
  if (own) return own;
  return role.kind === "custom" ? "Custom permission set." : "A built-in role.";
}
