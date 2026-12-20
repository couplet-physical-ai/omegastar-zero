/**
 * The CRM module's wire shapes as zod schemas: the records the engine answers with, the bodies that create
 * and change them, and the list filters. `routes.ts` validates with them and `openapi.ts` describes them, so the two
 * cannot drift.
 */

import { z } from "zod";

import { OmzError, serde } from "../../core/index.ts";
import { DEAL_STAGES } from "./engine.ts";

export { DEAL_STAGES };

const optionalText = z.string().nullish();
/** A field a PATCH may clear: missing leaves it, null clears it. */
const clearable = <T extends z.ZodType>(schema: T) => serde(schema.nullish(), { doubleOption: true });
const id = z.uuid();
/** What every owner field says: who the owner is and where the id comes from. */
const OWNER = "The OMZ person who owns it: a person id from people.list.";

export const Company = z.object({
  id,
  name: z.string(),
  domain: z.string().nullable().describe("Web domain, such as example.com."),
  owner_id: z.uuid().nullable().describe(`${OWNER} null when nobody owns it.`),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export const NewCompany = z.object({
  name: z.string().describe("Required, not blank."),
  domain: optionalText.describe("Web domain, such as example.com."),
  owner_id: z.uuid().nullish().describe(OWNER),
});
export const CompanyPatch = z.object({
  name: z.string().optional(),
  domain: clearable(z.string()),
  owner_id: clearable(z.uuid()).describe(`${OWNER} null clears it.`),
});

export const Person = z.object({
  id,
  first_name: z.string(),
  last_name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  job_title: z.string().nullable(),
  company_id: z.uuid().nullable().describe("The company the person works for."),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export const NewPerson = z.object({
  first_name: z.string().describe("Required, not blank."),
  last_name: z.string().nullish(),
  email: optionalText,
  phone: optionalText,
  job_title: optionalText,
  company_id: z.uuid().nullish().describe("The company the person works for."),
});
export const PersonPatch = z.object({
  first_name: z.string().optional(),
  last_name: clearable(z.string()),
  email: clearable(z.string()),
  phone: clearable(z.string()),
  job_title: clearable(z.string()),
  company_id: clearable(z.uuid()),
});

export const Deal = z.object({
  id,
  name: z.string(),
  stage: z.enum(DEAL_STAGES),
  amount: z.number().nullable().describe("In major units, such as 1200.5."),
  currency: z.string().nullable().describe("ISO 4217 code, such as USD."),
  close_date: z.string().nullable().describe("YYYY-MM-DD."),
  company_id: z.uuid().nullable(),
  person_id: z.uuid().nullable().describe("The point of contact."),
  owner_id: z.uuid().nullable().describe(`${OWNER} null when nobody owns it.`),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export const NewDeal = z.object({
  name: z.string().describe("Required, not blank."),
  stage: z.enum(DEAL_STAGES).nullish().describe("Defaults to new."),
  amount: z.number().nullish().describe("In major units, such as 1200.5."),
  currency: optionalText.describe("ISO 4217 code, three letters. Defaults to USD."),
  close_date: optionalText.describe("YYYY-MM-DD."),
  company_id: z.uuid().nullish(),
  person_id: z.uuid().nullish().describe("The point of contact."),
  owner_id: z.uuid().nullish().describe(OWNER),
});
export const DealPatch = z.object({
  name: z.string().optional(),
  stage: z.enum(DEAL_STAGES).optional(),
  amount: clearable(z.number()),
  currency: clearable(z.string()),
  close_date: clearable(z.string()),
  company_id: clearable(z.uuid()),
  person_id: clearable(z.uuid()),
  owner_id: clearable(z.uuid()).describe(`${OWNER} null clears it.`),
});

export const Note = z.object({
  id,
  title: z.string(),
  body: z.string().describe("Plain text."),
  company_id: z.uuid().nullable(),
  person_id: z.uuid().nullable(),
  deal_id: z.uuid().nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export const NewNote = z.object({
  title: z.string().nullish(),
  body: z.string().describe("Plain text. Required, not blank."),
  company_id: z.uuid().nullish(),
  person_id: z.uuid().nullish(),
  deal_id: z.uuid().nullish(),
});
export const NotePatch = z.object({
  title: clearable(z.string()),
  body: z.string().optional(),
});

export const Status = z.object({
  state: z.enum(["ready", "installing", "off", "unreachable"]).describe(
    "ready: the engine answers. installing: an admin started the install. off: not installed or turned off. unreachable: installed but not answering.",
  ),
});

/** The word `crm.admin_purge` takes as its confirmation. */
export const PURGE_CONFIRM = "crm";

export const PurgeBody = z.strictObject({
  confirm: z.string().describe(`Type ${PURGE_CONFIRM} to confirm: the purge deletes every CRM record for good.`),
});

export const ListFilter = z.object({
  q: z.string().optional(),
  stage: z.enum(DEAL_STAGES).optional(),
  company_id: z.uuid().optional(),
  person_id: z.uuid().optional(),
  deal_id: z.uuid().optional(),
  owner_id: z.uuid().optional(),
});

// Checks beyond the shape: what the contract requires of the values.

/** A required text field: trimmed, not blank. */
export function required(field: string, value: string | undefined): string {
  const text = (value ?? "").trim();
  if (text === "") throw OmzError.field("required", field, `${field} is required`);
  return text;
}

/** An optional text field: trimmed; blank and null clear it. */
export function optional(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const text = value.trim();
  return text === "" ? null : text;
}

/** ISO 4217: three letters, upper-cased. */
export function checkedCurrency(value: string): string {
  const code = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw OmzError.field("invalid_currency", "currency", "currency must be a 3 letter ISO 4217 code");
  return code;
}

/** A calendar date, YYYY-MM-DD, that exists. */
export function checkedDate(field: string, value: string): string {
  const text = value.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (parsed === null || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw OmzError.field("invalid_date", field, `${field} must be a date as YYYY-MM-DD`);
  }
  return text;
}

/** A finite amount. */
export function checkedAmount(value: number): number {
  if (!Number.isFinite(value)) throw OmzError.field("invalid_amount", "amount", "amount must be a number");
  return value;
}
