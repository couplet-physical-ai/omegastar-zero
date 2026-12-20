//! People's wire types: structs and enums with their serde wire names.
//! Request structs are zod schemas in core's serde table, read by `jsonBody` and `queryParams` using serde's
//! text formats. Serializers write each response struct's keys in field order.

import { z } from "zod";

import { bool, naiveDate, type PersonRef, Secret, serde, u32, uuid } from "../../core/index.ts";

// Request structs use core's serde table (`core/serde/index.ts`).
// `jsonBody` and `queryParams` read serde_json and serde_urlencoded text in input order.

// `Option<T>` uses `T.optional()`. Core reads it as `.nullish()`: missing and `null` become `None`, omitted from output.

// `#[serde(default)]` uses `serde(T, { default: true })`. `deny_unknown_fields` uses `.strict()`.
// `name` is the struct name printed by serde's text formats.

// Rust performs no other checks during deserialization; field checks run in validation.ts.

/// `Secret` (`#[serde(transparent)]` over `String`).
const secret = () => z.string().transform((text) => new Secret(text));

/// `Option<T>` in a JSON body: `T.nullish()`, which the OpenAPI document writes as utoipa did (`[T, "null"]`).
/// Core's serde reads `.nullish()` exactly as `.optional()` (missing or `null` is `None`, left out of the output),
/// so the output type stays `T | undefined`.
const option = <T extends z.ZodType>(schema: T): z.ZodOptional<T> => schema.nullish() as unknown as z.ZodOptional<T>;

// NaiveDate in PostgreSQL: chrono's text (core's `naiveDate()` reads it from requests) and PostgreSQL's.

/// chrono's `NaiveDate` text: four-digit years 0 to 9999, else a signed year of at least four digits.
export function formatNaiveDate(year: number, month: number, day: number): string {
  const yearText =
    year >= 0 && year <= 9999
      ? String(year).padStart(4, "0")
      : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(4, "0")}`;
  return `${yearText}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/// A PostgreSQL `date` as postgres.js hands it over (a `Date` at UTC midnight, or the ISO text such as
/// `2026-03-01`, `12345-01-01` or `0044-03-15 BC`) in chrono's text.
export function naiveDateFromPg(value: string | Date): string {
  if (value instanceof Date) {
    return formatNaiveDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  }
  const match = /^(\d+)-(\d{2})-(\d{2})( BC)?$/.exec(value.trim());
  if (match === null) return value;
  const [, y = "0", m = "1", d = "1", bc] = match;
  const year = bc === undefined ? Number(y) : 1 - Number(y);
  return formatNaiveDate(year, Number(m), Number(d));
}

/// A chrono `NaiveDate` text as PostgreSQL `date` input (`+12345-01-01` → `12345-01-01`, `-0043-03-15` →
/// `0044-03-15 BC`), for binding with `::date`.
export function naiveDateToPg(date: string): string {
  const match = /^([+-]?)(\d+)-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) return date;
  const [, sign, y = "0", m = "01", d = "01"] = match;
  const year = sign === "-" ? -Number(y) : Number(y);
  if (year >= 1) return `${String(year).padStart(4, "0")}-${m}-${d}`;
  return `${String(1 - year).padStart(4, "0")}-${m}-${d} BC`;
}

// Rows and response structs.

/// A row of `omz.people` (`ProfileRow`). Timestamps arrive as chrono text from core's Db.
export interface ProfileRow {
  id: string;
  email: string;
  name: string;
  title: string | null;
  department_id: string | null;
  manager_id: string | null;
  phone: string | null;
  location: string | null;
  timezone: string | null;
  pronouns: string | null;
  bio: string | null;
  status_text: string | null;
  status_emoji: string | null;
  start_date: string | Date | null;
  provisioning_status: string;
  active: boolean;
  joined_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Person {
  id: string;
  /// The primary email: sign-in, notifications and every bundled service use it.
  email: string;
  /// Other emails that also sign in and find the person, lowercased, in order.
  secondary_emails: string[];
  name: string;
  title: string | null;
  department_id: string | null;
  team_ids: string[];
  manager_id: string | null;
  phone: string | null;
  location: string | null;
  timezone: string | null;
  pronouns: string | null;
  bio: string | null;
  status_text: string | null;
  status_emoji: string | null;
  /// chrono `NaiveDate` text, `YYYY-MM-DD`.
  start_date: string | null;
  provisioning_status: string;
  active: boolean;
  /// When the person first set their password through an invite, or was added with one; `null` while invited.
  joined_at: string | null;
  /// The invite link waiting for the person, while they have not joined.
  invite: InviteStatus | null;
  created_at: string;
  updated_at: string;
}

/// `Person::from_row`.
export function fromRow(row: ProfileRow): Person {
  return {
    id: row.id,
    email: row.email,
    secondary_emails: [],
    name: row.name,
    title: row.title,
    department_id: row.department_id,
    team_ids: [],
    manager_id: row.manager_id,
    phone: row.phone,
    location: row.location,
    timezone: row.timezone,
    pronouns: row.pronouns,
    bio: row.bio,
    status_text: row.status_text,
    status_emoji: row.status_emoji,
    start_date: row.start_date === null ? null : naiveDateFromPg(row.start_date),
    provisioning_status: row.provisioning_status,
    active: row.active,
    joined_at: row.joined_at,
    invite: null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/// `Person::reference`.
export function reference(person: Person): PersonRef {
  return { id: person.id, email: person.email, name: person.name };
}

/// `Person`'s associated functions.
export const Person = { fromRow, reference };

/// `Person` with its keys in field order.
export function serializePerson(person: Person): Person {
  return {
    id: person.id,
    email: person.email,
    secondary_emails: [...person.secondary_emails],
    name: person.name,
    title: person.title ?? null,
    department_id: person.department_id ?? null,
    team_ids: [...person.team_ids],
    manager_id: person.manager_id ?? null,
    phone: person.phone ?? null,
    location: person.location ?? null,
    timezone: person.timezone ?? null,
    pronouns: person.pronouns ?? null,
    bio: person.bio ?? null,
    status_text: person.status_text ?? null,
    status_emoji: person.status_emoji ?? null,
    start_date: person.start_date ?? null,
    provisioning_status: person.provisioning_status,
    active: person.active,
    joined_at: person.joined_at ?? null,
    invite: person.invite === null || person.invite === undefined ? null : serializeInviteStatus(person.invite),
    created_at: person.created_at,
    updated_at: person.updated_at,
  };
}

export type PasswordKind = "permanent" | "temporary";
export const PasswordKind = { Permanent: "permanent", Temporary: "temporary" } as const;

/// A person to create (`NewPerson`), from `people.create` or another module.
export interface NewPerson {
  name: string;
  email: string;
  password?: Secret | undefined;
  password_kind: PasswordKind;
  roles: string[];
  title?: string | undefined;
  /// A department by name; ignored when `department_id` is set.
  department?: string | undefined;
  /// A department by id; wins over `department`.
  department_id?: string | undefined;
  team_ids: string[];
  manager_id?: string | undefined;
}

/// An optional text field that is blank or only whitespace counts as not given (`non_blank`).
export function nonBlank(value: string | undefined | null): string | undefined {
  return value === undefined || value === null || value.trim().length === 0 ? undefined : value;
}

/// `impl From<CreatePerson> for NewPerson`.
export function newPersonFrom(value: CreatePerson): NewPerson {
  const department = value.department_id === undefined ? nonBlank(value.department) : undefined;
  return {
    name: value.name,
    email: value.email,
    password: value.password === undefined ? undefined : new Secret(value.password),
    password_kind: PasswordKind.Permanent,
    roles: value.roles,
    title: nonBlank(value.title),
    department,
    department_id: value.department_id,
    team_ids: value.team_ids,
    manager_id: value.manager_id,
  };
}

/// `NewPerson`'s associated functions.
export const NewPerson = { from: newPersonFrom };

// Request bodies and query strings

/// `InviteOptions` describes an invite link. `people.invite` reads it as `Query<InviteOptions>`.
/// `CreatePerson.invite` reads it from a JSON body.
export const InviteOptionsSchema = serde(
  z
    .object({
      expires_in_days: option(u32()).describe("Days the link works, 1 to 30; 7 when left out."),
      email_editable: option(bool()).describe(
        "Whether the person may change the email on the invite page; false when left out.",
      ),
    })
    .strict(),
  { name: "InviteOptions" },
).describe("How an invite link is made.");
export type InviteOptions = z.output<typeof InviteOptionsSchema>;

/// `Query<ListParams>` (`people.list`). Unknown keys are ignored.
export const ListParamsSchema = serde(
  z.object({
    q: z.string().optional(),
    team_id: uuid().optional(),
    department_id: uuid().optional(),
    manager_id: uuid().optional(),
    active: bool().optional(),
    limit: u32().optional(),
    cursor: z.string().optional(),
  }),
  { name: "ListParams" },
);
export type ListParams = z.output<typeof ListParamsSchema>;

/// `Json<CreatePerson>` (`people.create`).
export const CreatePersonSchema = serde(
  z
    .object({
      name: z.string(),
      email: z.string(),
      password: option(z.string()),
      roles: serde(z.array(z.string()), { default: true }),
      title: option(z.string()).describe("Job title. Blank means none."),
      department: option(z.string()).describe(
        "Department by name, as listed by `people.departments_list`. Blank means none.",
      ),
      department_id: option(uuid()).describe(
        "Department by id, as editing a person takes it. Wins over `department` when both are sent.",
      ),
      team_ids: serde(z.array(uuid()), { default: true }),
      manager_id: option(uuid()),
      /// How the invite link is made when no `password` is given; the answer then carries the link (described
      /// in openapi.ts, where the document spells this `Option<InviteOptions>` as utoipa did).
      invite: InviteOptionsSchema.optional(),
    })
    .strict(),
  { name: "CreatePerson" },
);
export type CreatePerson = z.output<typeof CreatePersonSchema>;

/// `#[serde(default, deserialize_with = "deserialize_nullable")] Option<Option<T>>`: missing is `undefined`
/// (unchanged), `null` stays `null` (cleared), a value is set.
const deserializeNullable = <T extends z.ZodType>(schema: T) => serde(schema.nullish(), { doubleOption: true });

/// `Json<UpdatePerson>` (`people.update`). Plain fields: `null` and missing both mean unchanged (left out);
/// `department_id` and `manager_id` keep `null` apart from missing.
export const UpdatePersonSchema = serde(
  z
    .object({
      name: option(z.string()),
      title: option(z.string()),
      // The double-Option metadata hides `uuid()`'s Rust type from the document.
      // Zod's `.meta()` supplies the UUID format and preserves serde metadata.
      // `.openapi()` would drop that metadata and change parsing.
      department_id: deserializeNullable(uuid()).meta({ format: "uuid" }),
      manager_id: deserializeNullable(uuid()).meta({ format: "uuid" }),
      phone: option(z.string()),
      location: option(z.string()),
      timezone: option(z.string()),
      pronouns: option(z.string()),
      bio: option(z.string()),
      status_text: option(z.string()),
      status_emoji: option(z.string()),
      /// chrono `NaiveDate` text.
      start_date: option(naiveDate()),
    })
    .strict(),
  { name: "UpdatePerson" },
);
export type UpdatePerson = z.output<typeof UpdatePersonSchema>;

/// The fields of `DepartmentWrite` and `TeamWrite`.
const groupWriteShape = () => ({
  name: z.string(),
  description: option(z.string()),
  lead_id: option(uuid()),
});

/// `Json<DepartmentWrite>` (`people.departments_create`).
export const DepartmentWriteSchema = serde(z.object(groupWriteShape()).strict(), { name: "DepartmentWrite" });
export type DepartmentWrite = z.output<typeof DepartmentWriteSchema>;

/// `Json<TeamWrite>` (`people.teams_create`).
export const TeamWriteSchema = serde(z.object(groupWriteShape()).strict(), { name: "TeamWrite" });
export type TeamWrite = z.output<typeof TeamWriteSchema>;

/// `Json<GroupMetadataUpdate>` (`people.departments_update`, `people.teams_update`).
export const GroupMetadataUpdateSchema = serde(
  z.object({ description: z.string(), lead_id: option(uuid()) }).strict(),
  { name: "GroupMetadataUpdate" },
);
export type GroupMetadataUpdate = z.output<typeof GroupMetadataUpdateSchema>;

/// `Json<EmailWrite>` (`people.email_add`).
export const EmailWriteSchema = serde(z.object({ email: z.string() }).strict(), { name: "EmailWrite" });
export type EmailWrite = z.output<typeof EmailWriteSchema>;

/// The token from an invite link, `/join/<token>` (`Json<InviteToken>`).
export const InviteTokenSchema = serde(z.object({ token: secret() }).strict(), { name: "InviteToken" }).describe(
  "The token from an invite link, `/join/<token>`.",
);
export type InviteToken = z.output<typeof InviteTokenSchema>;

/// Accepting an invite (`Json<AcceptInvite>`). Without `new_password` the answer is 403 `password_change_required`.
export const AcceptInviteSchema = serde(
  z
    .object({
      token: secret(),
      password: secret().describe("The one-time password from `people.invite_open`."),
      email: option(z.string()).describe("A different email, when the invite lets the person change it."),
      new_password: option(secret()).describe("The person's own password."),
    })
    .strict(),
  { name: "AcceptInvite" },
).describe("Accepting an invite. Without `new_password` the answer is 403 `password_change_required`.");
export type AcceptInvite = z.output<typeof AcceptInviteSchema>;

/// `InviteToken`'s Debug text: the token never shows.
export function debugInviteToken(_token: InviteToken): string {
  return "InviteToken(***)";
}
// Responses

export interface PersonPage {
  items: Person[];
  next_cursor: string | null;
}

export function serializePersonPage(page: PersonPage): PersonPage {
  return { items: page.items.map(serializePerson), next_cursor: page.next_cursor ?? null };
}

/// The multipart form of `people.photo_upload` (documentation only).
export interface PhotoUploadForm {
  file: string;
}

export interface GroupSummary {
  id: string;
  name: string;
  description: string | null;
  lead_id: string | null;
}

export function serializeGroupSummary(group: GroupSummary): GroupSummary {
  return {
    id: group.id,
    name: group.name,
    description: group.description ?? null,
    lead_id: group.lead_id ?? null,
  };
}

/// Every team or department in one page: `next_cursor` is always null.
export interface GroupPage {
  items: GroupSummary[];
  next_cursor: string | null;
}

/// `GroupPage::all`.
export function groupPageAll(items: GroupSummary[]): GroupPage {
  return { items, next_cursor: null };
}

export const GroupPage = { all: groupPageAll };

export function serializeGroupPage(page: GroupPage): GroupPage {
  return { items: page.items.map(serializeGroupSummary), next_cursor: page.next_cursor ?? null };
}

export interface TeamMembers {
  team_id: string;
  items: Person[];
  next_cursor: string | null;
}

export function serializeTeamMembers(members: TeamMembers): TeamMembers {
  return {
    team_id: members.team_id,
    items: members.items.map(serializePerson),
    next_cursor: members.next_cursor ?? null,
  };
}

/// The roots of the org chart; the whole tree comes in one answer.
export interface OrgChart {
  items: OrgNode[];
  next_cursor: string | null;
}

export interface OrgNode {
  person: Person;
  reports: OrgNode[];
}

export function serializeOrgNode(node: OrgNode): OrgNode {
  return { person: serializePerson(node.person), reports: node.reports.map(serializeOrgNode) };
}

export function serializeOrgChart(chart: OrgChart): OrgChart {
  return { items: chart.items.map(serializeOrgNode), next_cursor: chart.next_cursor ?? null };
}

export interface PhotoMetadata {
  id: string;
  content_type: string;
  version: number;
}

export function serializePhotoMetadata(photo: PhotoMetadata): PhotoMetadata {
  return { id: photo.id, content_type: photo.content_type, version: photo.version };
}

/// Whether a waiting invite link still works.
export type InviteState = "open" | "expired";
export const InviteState = { Open: "open", Expired: "expired" } as const;

/// The latest invite link of a person who has not joined, without the link itself.
export interface InviteStatus {
  id: string;
  state: InviteState;
  email_editable: boolean;
  created_at: string;
  expires_at: string;
}

export function serializeInviteStatus(status: InviteStatus): InviteStatus {
  return {
    id: status.id,
    state: status.state,
    email_editable: status.email_editable,
    created_at: status.created_at,
    expires_at: status.expires_at,
  };
}

/// A new invite link. The link is shown only here; the server keeps a hash of its token.
/// Never log it: use [`debugIssuedInvite`].
export interface IssuedInvite {
  id: string;
  /// `https://<server>/join/<token>`: one link that signs the person in once.
  url: string;
  email_editable: boolean;
  expires_at: string;
}

export function serializeIssuedInvite(invite: IssuedInvite): IssuedInvite {
  return {
    id: invite.id,
    url: invite.url,
    email_editable: invite.email_editable,
    expires_at: invite.expires_at,
  };
}

/// `IssuedInvite`'s Debug text, without the link.
export function debugIssuedInvite(invite: IssuedInvite): string {
  return `IssuedInvite { id: ${invite.id}, expires_at: ${invite.expires_at}, .. }`;
}

/// A created person, with the invite link when they were added without a password (`#[serde(flatten)]`).
export interface CreatedPerson {
  person: Person;
  invite_link: IssuedInvite | null;
}

/// The wire shape of [`CreatedPerson`]: the person's fields, then `invite_link`.
export type CreatedPersonJson = Person & { invite_link: IssuedInvite | null };

export function serializeCreatedPerson(created: CreatedPerson): CreatedPersonJson {
  return {
    ...serializePerson(created.person),
    invite_link: created.invite_link === null || created.invite_link === undefined
      ? null
      : serializeIssuedInvite(created.invite_link),
  };
}

/// One of a person's emails.
export interface PersonEmail {
  email: string;
  /// The one email used for notifications, the ERP, Sign and the bundled services.
  primary: boolean;
}

export function serializePersonEmail(email: PersonEmail): PersonEmail {
  return { email: email.email, primary: email.primary };
}

/// Every email of a person, the primary one first; `next_cursor` is always null.
export interface PersonEmails {
  items: PersonEmail[];
  next_cursor: string | null;
}

/// `PersonEmails::of`.
export function personEmailsOf(person: Person): PersonEmails {
  return {
    items: [
      { email: person.email, primary: true },
      ...person.secondary_emails.map((email) => ({ email, primary: false })),
    ],
    next_cursor: null,
  };
}

export const PersonEmails = { of: personEmailsOf };

export function serializePersonEmails(emails: PersonEmails): PersonEmails {
  return { items: emails.items.map(serializePersonEmail), next_cursor: emails.next_cursor ?? null };
}

/// What the invite page shows. `password` is the link's one-time password, for a hidden field.
/// Never log it: use [`debugInviteView`].
export interface InviteView {
  name: string;
  email: string;
  email_editable: boolean;
  expires_at: string;
  /// The host people open the server at, such as `work.example.com`.
  server: string;
  /// Who made the link, when known.
  invited_by: string | null;
  password: string;
}

export function serializeInviteView(view: InviteView): InviteView {
  return {
    name: view.name,
    email: view.email,
    email_editable: view.email_editable,
    expires_at: view.expires_at,
    server: view.server,
    invited_by: view.invited_by ?? null,
    password: view.password,
  };
}

/// `InviteView`'s Debug text, without the password.
export function debugInviteView(view: InviteView): string {
  return `InviteView { email: ${JSON.stringify(view.email)}, expires_at: ${view.expires_at}, .. }`;
}
