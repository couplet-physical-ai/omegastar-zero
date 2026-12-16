// The People forms' field rules. They mirror the server, which stays the source of truth:
// `crates/omz-people/src/validation.rs` (`MAX_NAME`, `MAX_EMAIL`, `validate_new_person`, `validate_update`,
// `validate_group_name`). `rules.test.ts` reads that file and fails when a limit here drifts from it.
import type { FieldRule, FormRules } from "../../ui";
import type { AddPersonForm } from "./new-person";

export const MAX_NAME = 200;
export const MAX_EMAIL = 320;
export const MAX_TITLE = 200;
export const MAX_GROUP_NAME = 100;

/** A department or team name: 1 to 100 characters and no slash (`validate_group_name`). */
export const groupName: FieldRule = {
  label: "Name",
  required: true,
  maxLength: MAX_GROUP_NAME,
  check: (value) => (typeof value === "string" && value.includes("/") ? "A name cannot contain a slash." : null),
};

export const personRules: FormRules<AddPersonForm & { createPassword: boolean }> = {
  name: { required: true, maxLength: MAX_NAME },
  email: { required: true, maxLength: MAX_EMAIL, format: "email" },
  title: { maxLength: MAX_TITLE },
};

/** Where the server's errors land on the Add person form: body fields and codes to form fields. */
export const personServerFields = { department: "departmentId", department_id: "departmentId", team_ids: "teamId", manager_id: "managerId", roles: "role" } as const;
export const personServerCodes = {
  invalid_name: "name",
  invalid_email: "email",
  invalid_title: "title",
  invalid_group_name: "departmentId",
  unknown_department: "departmentId",
  already_exists: "email",
} as const;
