//! Checks on people fields: codes, field names and messages returned for invalid input.

import { OmzError } from "../../core/index.ts";
import {
  type CreatePerson,
  type NewPerson,
  newPersonFrom,
  nonBlank,
  type UpdatePerson,
} from "./model.ts";

const MAX_NAME = 200;
const MAX_EMAIL = 320;
const BAD_EMAIL = "Enter an email address like name@example.org";

/// Normalizes and checks a person to create: blank title and department dropped, name trimmed,
/// email trimmed and lowercased, department name trimmed.
export function validateNewPerson(input: NewPerson): NewPerson {
  const person: NewPerson = {
    ...input,
    title: nonBlank(input.title),
    department: nonBlank(input.department),
  };
  validateName(person.name);
  validateEmail(person.email.trim());
  if (person.title !== undefined) {
    validateText(person.title, 200, "invalid_title");
  }
  // A department name keeps no surrounding spaces; a blank one was dropped above.
  const department = person.department === undefined ? undefined : person.department.trim();
  if (department !== undefined) {
    validateGroupName("department", department);
  }
  return {
    ...person,
    name: person.name.trim(),
    email: person.email.trim().toLowerCase(),
    department,
  };
}

/// `raw` trimmed and lowercased, when it is an email address.
export function normalizeEmail(raw: string): string {
  const email = raw.trim();
  validateEmail(email);
  return email.toLowerCase();
}

export function createRequest(request: CreatePerson): NewPerson {
  return validateNewPerson(newPersonFrom(request));
}

export function validateUpdate(update: UpdatePerson): void {
  if (update.name !== undefined) validateName(update.name);
  if (update.title !== undefined) validateText(update.title, 200, "invalid_title");
  if (update.phone !== undefined) validateText(update.phone, 80, "invalid_phone");
  if (update.location !== undefined) validateText(update.location, 200, "invalid_location");
  if (update.timezone !== undefined) validateText(update.timezone, 100, "invalid_timezone");
  if (update.pronouns !== undefined) validateText(update.pronouns, 60, "invalid_pronouns");
  if (update.bio !== undefined) validateText(update.bio, 4000, "invalid_bio");
  if (update.status_text !== undefined) validateText(update.status_text, 140, "invalid_status_text");
  if (update.status_emoji !== undefined) validateText(update.status_emoji, 32, "invalid_status_emoji");
  if (isEmpty(update)) {
    throw OmzError.badRequest("empty_update", "at least one profile field is required");
  }
}

/// `UpdatePerson::only_self_fields`: the update leaves department, manager and start date alone.
export function onlySelfFields(update: UpdatePerson): boolean {
  return update.department_id === undefined && update.manager_id === undefined && update.start_date === undefined;
}

/// `UpdatePerson::is_empty`: no field is given (an explicit `null` relationship counts as given).
export function isEmpty(update: UpdatePerson): boolean {
  return (
    update.name === undefined &&
    update.title === undefined &&
    update.department_id === undefined &&
    update.manager_id === undefined &&
    update.phone === undefined &&
    update.location === undefined &&
    update.timezone === undefined &&
    update.pronouns === undefined &&
    update.bio === undefined &&
    update.status_text === undefined &&
    update.status_emoji === undefined &&
    update.start_date === undefined
  );
}

/// Checks a department or team name sent in the body field `field`.
export function validateGroupName(field: string, name: string): void {
  const trimmed = name.trim();
  let message: string;
  if (trimmed.length === 0) {
    message = "A name is required";
  } else if (Buffer.byteLength(trimmed) > 100) {
    // `str::len` counts UTF-8 bytes.
    message = "A name can be at most 100 characters";
  } else if (trimmed.includes("/")) {
    message = "A name cannot contain a slash";
  } else {
    return;
  }
  throw OmzError.field("invalid_group_name", field, message);
}

function validateName(name: string): void {
  validateText(name, MAX_NAME, "invalid_name");
  if (name.trim().length === 0) {
    throw invalid("invalid_name", "A name is required");
  }
}

function validateEmail(email: string): void {
  if (email.length === 0) {
    throw invalid("invalid_email", "An email address is required");
  }
  if (
    Buffer.byteLength(email) > MAX_EMAIL ||
    email.trim() !== email ||
    /\s/.test(email) ||
    email.split("@").length - 1 !== 1
  ) {
    throw invalid("invalid_email", BAD_EMAIL);
  }
  const at = email.indexOf("@");
  if (at < 0) throw invalid("invalid_email", BAD_EMAIL);
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length === 0 || domain.length === 0 || !domain.includes(".")) {
    throw invalid("invalid_email", BAD_EMAIL);
  }
}

function validateText(value: string, max: number, code: string): void {
  if ([...value].length > max) {
    throw invalid(code, `Use at most ${max} characters`);
  }
}

/// A person field's code is `invalid_` followed by its body field name.
function invalid(code: string, message: string): OmzError {
  return OmzError.field(code, code.startsWith("invalid_") ? code.slice("invalid_".length) : code, message);
}
