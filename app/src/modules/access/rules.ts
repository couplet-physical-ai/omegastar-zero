// The Access forms' field rules. They mirror the identity handlers, which stay the source of truth:
// `checkRole` and `createGroup` in `server/src/modules/identity/access.ts`,
// `BUILTIN_ROLES` in `server/src/modules/identity/bootstrap.ts`,
// `isInternal` in `server/src/modules/identity/auth.ts`,
// and `checkNewPassword` in `server/src/modules/identity/credentials.ts`.
// `rules.test.ts` reads those files and fails when they drift apart.
import type { FieldRule, FormRules } from "../../ui";

export const MAX_ROLE_NAME = 63;
export const BUILTIN_ROLES = ["admin", "member", "guest"] as const;
/** The server's password check only refuses a blank one; eight characters is this page's own floor. */
export const MIN_RESET_PASSWORD = 8;

const isInternalRole = (name: string): boolean => name.startsWith("default-roles-") || name === "offline_access" || name === "uma_authorization";

/** A custom role name: 1 to 63 lowercase letters, digits, `-`, `_` and `.`, and not a role the server keeps (`checkRole`). */
export const roleName: FieldRule = {
  label: "Role name",
  required: true,
  maxLength: MAX_ROLE_NAME,
  check: (value) => {
    const name = typeof value === "string" ? value.trim() : "";
    if (!/^[a-z0-9._-]+$/.test(name)) return "Use lowercase letters, digits, dots, dashes and underscores.";
    if ((BUILTIN_ROLES as readonly string[]).includes(name) || isInternalRole(name)) return `${name} is a built-in role. Choose another name.`;
    return null;
  },
};

/** A group name: not blank and no slash (`createGroup`). */
export const groupName: FieldRule = {
  label: "Group name",
  required: true,
  check: (value) => (typeof value === "string" && value.includes("/") ? "A group name cannot contain a slash." : null),
};

export interface RoleValues {
  name: string;
  description: string;
  /** The highest level granted in each module, as `selectedPermissions` lists them. */
  permissions: string[];
}

/** A new role needs at least one permission: the page asks for one, though the server would take none. */
export const newRoleRules: FormRules<RoleValues> = {
  name: roleName,
  permissions: { label: "Permissions", required: true, requiredMessage: "Choose at least one permission." },
};

export const roleServerCodes = { invalid_role_name: "name", already_exists: "name", unknown_permission: "permissions" } as const;

export interface GroupValues {
  name: string;
  parent_id: string;
}

export const groupRules: FormRules<GroupValues> = { name: groupName };
export const groupServerCodes = { invalid_group_name: "name", already_exists: "name" } as const;

export interface RolesValues {
  roles: string[];
}

/** Setting someone's or a group's roles (`check_grantable`). */
export const rolesServerCodes = { invalid_role: "roles" } as const;

export interface ResetPasswordValues {
  custom: boolean;
  password: string;
  temporary: boolean;
}

/** The typed password is needed only while "Type the new password myself" is checked; a hidden one is never checked. */
export const resetPasswordRules: FormRules<ResetPasswordValues> = {
  password: {
    label: "New password",
    required: (values) => values.custom,
    requiredMessage: "Type the new password, or uncheck “Type the new password myself” to have the server make one.",
    check: (value, values) =>
      values.custom && [...String(value)].length < MIN_RESET_PASSWORD ? `The new password needs at least ${MIN_RESET_PASSWORD} characters.` : null,
  },
};

/** The server names `password` for both; the codes keep the reason on the field should an answer come without it. */
export const resetPasswordServerCodes = { invalid_password: "password", rejected: "password" } as const;
