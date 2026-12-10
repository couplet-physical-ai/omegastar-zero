import type { AccessLevel, Space, SpaceAccess } from "./types";

/** Who is asking: the signed-in person's id, roles and permissions. */
export interface Viewer {
  id: string;
  roles: readonly string[];
  permissions: readonly string[];
}

export const isDocsAdmin = (viewer: Viewer): boolean =>
  viewer.roles.includes("admin") || viewer.permissions.includes("docs:admin");

/** Docs admins and the space's creator change who may use a space. */
export const canManageSpace = (viewer: Viewer, space: Pick<Space, "created_by">): boolean =>
  isDocsAdmin(viewer) || space.created_by === viewer.id;

/**
 * Whether the viewer may change pages and templates in a space, as the server decides it: Docs write
 * permission, and in a members-only space also being its creator, a write member or in a write group.
 * Without the access list (it failed to load) the answer is yes and the server has the last word.
 */
export function canWriteSpace(viewer: Viewer, space: Pick<Space, "created_by">, access: SpaceAccess | null): boolean {
  if (isDocsAdmin(viewer)) return true;
  if (!viewer.permissions.includes("docs:write")) return false;
  if (!access || access.visibility === "everyone" || space.created_by === viewer.id) return true;
  return (
    access.members.some((member) => member.person_id === viewer.id && member.level === "write") ||
    access.groups.some((group) => group.level === "write" && viewer.roles.includes(group.key))
  );
}

/** The access list with one person added, or their level changed when they are already on it. */
export function withMember(access: SpaceAccess, member: SpaceAccess["members"][number]): SpaceAccess {
  const known = access.members.some((entry) => entry.person_id === member.person_id);
  const members = known
    ? access.members.map((entry) => (entry.person_id === member.person_id ? member : entry))
    : [...access.members, member];
  return { ...access, members };
}

export function withGroup(access: SpaceAccess, key: string, level: AccessLevel): SpaceAccess {
  const trimmed = key.trim();
  if (!trimmed) return access;
  const known = access.groups.some((group) => group.key === trimmed);
  const groups = known
    ? access.groups.map((group) => (group.key === trimmed ? { key: trimmed, level } : group))
    : [...access.groups, { key: trimmed, level }];
  return { ...access, groups };
}

export const LEVEL_LABELS: Record<AccessLevel, string> = { read: "Can read", write: "Can edit" };
