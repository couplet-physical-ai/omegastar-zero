// The People forms' field rules. They mirror the server, which stays the source of truth:
// `server/src/modules/people/validation.ts` (`MAX_NAME`, `MAX_EMAIL`, `validateNewPerson`, `validateUpdate`,
// `validateGroupName`) and `validateDescription` in `server/src/modules/people/handlers.ts`. `rules.test.ts` reads
// those files and fails when a limit here drifts from them.
import type { FieldRule, FormRules } from "../../ui";
import type { AddPersonForm } from "./new-person";

export const MAX_NAME = 200;
export const MAX_EMAIL = 320;
export const MAX_TITLE = 200;
export const MAX_GROUP_NAME = 100;
export const MAX_GROUP_DESCRIPTION = 2000;

/** The profile fields `validate_update` limits, with the error code each one answers with. */
export const PROFILE_LIMITS = {
  phone: { max: 80, code: "invalid_phone" },
  location: { max: 200, code: "invalid_location" },
  timezone: { max: 100, code: "invalid_timezone" },
  pronouns: { max: 60, code: "invalid_pronouns" },
  bio: { max: 4000, code: "invalid_bio" },
  status_text: { max: 140, code: "invalid_status_text" },
  status_emoji: { max: 32, code: "invalid_status_emoji" },
} as const;

/** A department or team name: 1 to 100 characters and no slash (`validate_group_name`). */
export const groupName: FieldRule = {
  label: "Name",
  required: true,
  maxLength: MAX_GROUP_NAME,
  check: (value) => (typeof value === "string" && value.includes("/") ? "A name cannot contain a slash." : null),
};

export const personRules: FormRules<AddPersonForm & { firstSignIn: string; inviteDays: string; emailEditable: boolean }> = {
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
  email_taken: "email",
} as const;

export interface ProfileValues {
  name: string;
  title: string;
  departmentId: string;
  managerId: string;
  phone: string;
  location: string;
  timezone: string;
  pronouns: string;
  bio: string;
  status_text: string;
  status_emoji: string;
  start_date: string;
  photo: Blob | null;
}

/** Edit profile (`validate_update`). */
export const profileRules: FormRules<ProfileValues> = {
  name: { required: true, maxLength: MAX_NAME },
  title: { maxLength: MAX_TITLE },
  phone: { maxLength: PROFILE_LIMITS.phone.max },
  location: { maxLength: PROFILE_LIMITS.location.max },
  timezone: { maxLength: PROFILE_LIMITS.timezone.max },
  pronouns: { maxLength: PROFILE_LIMITS.pronouns.max },
  bio: { maxLength: PROFILE_LIMITS.bio.max },
  status_text: { maxLength: PROFILE_LIMITS.status_text.max },
  status_emoji: { maxLength: PROFILE_LIMITS.status_emoji.max },
  start_date: { format: "date" },
};

export const profileServerFields = { department_id: "departmentId", manager_id: "managerId", file: "photo" } as const;
export const profileServerCodes = {
  invalid_name: "name",
  invalid_title: "title",
  ...Object.fromEntries(Object.entries(PROFILE_LIMITS).map(([field, limit]) => [limit.code, field])),
  self_manager: "managerId",
  inactive_manager: "managerId",
  invalid_photo_type: "photo",
  invalid_photo_size: "photo",
} as Readonly<Record<string, string>>;

export interface GroupValues {
  name: string;
  description: string;
  lead_id: string;
}

/** Create or edit a team or department (`validate_group_name`, `validate_description`). */
export const groupRules: FormRules<GroupValues> = {
  name: groupName,
  description: { maxLength: MAX_GROUP_DESCRIPTION },
};

export const groupServerCodes = { invalid_group_name: "name", already_exists: "name", invalid_description: "description" } as const;
