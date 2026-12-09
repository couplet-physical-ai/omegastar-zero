export const levels = ["read", "write", "admin"] as const;

export type PermissionLevel = (typeof levels)[number];

export interface PermissionCatalogItem {
  id: string;
  module: string;
  level: string;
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
