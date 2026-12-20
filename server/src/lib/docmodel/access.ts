/**
 * Page access rules: principal-bearing callers, the access-level lattice, and the ACL governing a page.
 * Effective levels include administrator overrides.
 *
 * A restriction replaces inheritance: the nearest page on the path with its own ACL governs, else the space's.
 * Tests enumerate every input over the small domain.
 */
/** No access. */
export const NONE = 0;
/** Read the page. */
export const VIEW = 1;
/** Read and comment. */
export const COMMENT = 2;
/** Read, comment and edit. */
export const EDIT = 3;
/** Everything, the page's ACL included. */
export const ADMIN = 4;

/** How the caller reached the server, as far as page access cares. */
export type Via = "Anonymous" | "Setup" | "Person" | "ApiKey";
export const Via = {
  /** No credential at all. */
  Anonymous: "Anonymous",
  /** The first-run setup token, which belongs to nobody. */
  Setup: "Setup",
  /** A signed-in person: a session cookie or the person's own bearer token. */
  Person: "Person",
  /** An API key, which has an owner and acts as that owner within its scopes. */
  ApiKey: "ApiKey",
} as const satisfies Record<string, Via>;

/** What raises a caller above its ACL level. */
export type Override = "None" | "SpaceAdmin" | "SuperAdmin";
export const Override = {
  /** Nothing: the ACL level stands. */
  None: "None",
  /** An admin of the page's space. */
  SpaceAdmin: "SpaceAdmin",
  /** A server admin, signed in as a person. */
  SuperAdmin: "SuperAdmin",
} as const satisfies Record<string, Override>;

/** A stored grant level is one of view, comment, edit, admin. */
export function isLevel(l: number): boolean {
  return l >= VIEW && l <= ADMIN;
}

/**
 * Whether the caller carries its person's principals: everyone, person, department, team, group and role.
 * Anonymous and setup callers carry none, so only public share links reach them.
 */
export function carriesPrincipals(via: Via): boolean {
  return via === Via.Person || via === Via.ApiKey;
}

/**
 * The caller's level in one ACL: the highest level among the grants that match its principals. No matching grant
 * is `NONE`.
 */
export function maxLevel(levels: readonly number[]): number {
  let max = NONE;
  for (const level of levels) {
    if (level > max) max = level;
  }
  return max;
}

/**
 * The ACL governing a page. `owns` holds the own-ACL flag of the page, then of each ancestor up to the root.
 * Returns the first page's index with its own ACL, or `undefined` for the space's ACL.
 */
export function governing(owns: readonly boolean[]): number | undefined {
  for (let i = 0; i < owns.length; i++) {
    if (owns[i]) return i;
  }
  return undefined;
}

/**
 * The effective level: the level in the governing ACL, raised to `ADMIN` by an override. A level above `ADMIN`
 * is read as `ADMIN`, so the answer is always a level or `NONE`.
 */
export function effective(aclLevel: number, by: Override): number {
  return by === Override.None ? Math.min(aclLevel, ADMIN) : ADMIN;
}

/** `level` permits an action that needs `needed`, a real level. `NONE` permits nothing. */
export function allows(level: number, needed: number): boolean {
  return isLevel(needed) && level >= needed;
}
