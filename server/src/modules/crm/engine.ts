// The CRM engine: Twenty's REST API (`/rest/companies`, `/rest/people`, `/rest/opportunities`, `/rest/notes`,
// `/rest/noteTargets`) called with plain HTTP and a workspace API key, mapped to OMZ's own record shapes both ways.
// No Twenty package is used; the engine runs only as its unmodified upstream image inside the cluster.

import { HttpClient } from "../../core/index.ts";

export type CrmKind = "companies" | "people" | "deals" | "notes";

/** Every kind, in the order the module lists them. */
export const CRM_KINDS: readonly CrmKind[] = ["companies", "people", "deals", "notes"];

/** A deal's stage, as OMZ names it (Twenty's opportunity stage in lower case). */
export type CrmDealStage = "new" | "screening" | "meeting" | "proposal" | "customer";

export const CRM_DEAL_STAGES: readonly CrmDealStage[] = ["new", "screening", "meeting", "proposal", "customer"];

export interface CrmListQuery {
  q?: string;
  limit: number;
  cursor?: string;
  company_id?: string;
  person_id?: string;
  deal_id?: string;
  stage?: string;
  /** Companies and deals whose owner is this OMZ person. */
  owner_id?: string;
}

export interface CrmPage<T> {
  items: T[];
  next_cursor: string | null;
}

export interface CrmCompany {
  id: string;
  name: string;
  domain: string | null;
  /** The OMZ person who owns the company (an `omz.people` id), kept in Twenty's custom field `omzOwnerId`. */
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CrmPerson {
  id: string;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  company_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CrmDeal {
  id: string;
  name: string;
  stage: CrmDealStage;
  /** Major units, as 1200.5. */
  amount: number | null;
  /** ISO 4217. */
  currency: string | null;
  /** YYYY-MM-DD. */
  close_date: string | null;
  company_id: string | null;
  person_id: string | null;
  /** The OMZ person who owns the deal (an `omz.people` id), kept in Twenty's custom field `omzOwnerId`. */
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CrmNote {
  id: string;
  title: string;
  /** Plain text. */
  body: string;
  company_id: string | null;
  person_id: string | null;
  deal_id: string | null;
  created_at: string;
  updated_at: string;
}

export type CrmRecord = CrmCompany | CrmPerson | CrmDeal | CrmNote;

export interface CrmEngine {
  list(kind: CrmKind, query: CrmListQuery, signal?: AbortSignal): Promise<CrmPage<CrmRecord>>;
  /** `null` when there is no such record. */
  get(kind: CrmKind, id: string, signal?: AbortSignal): Promise<CrmRecord | null>;
  create(kind: CrmKind, input: Record<string, unknown>, signal?: AbortSignal): Promise<CrmRecord>;
  /** `null` when there is no such record. */
  update(kind: CrmKind, id: string, patch: Record<string, unknown>, signal?: AbortSignal): Promise<CrmRecord | null>;
  /** `false` when there is no such record. */
  remove(kind: CrmKind, id: string, signal?: AbortSignal): Promise<boolean>;
}

export class CrmEngineError extends Error {
  /** The engine's HTTP status, 400 for input the engine refuses before sending, or 0 when it cannot be reached. */
  status: number;
  /** The OMZ field a 400 is about, if one. */
  field: string | undefined;

  constructor(status: number, message: string, field?: string) {
    super(message);
    this.name = "CrmEngineError";
    this.status = status;
    this.field = field;
  }
}

// Input checks shared by the Twenty engine and the fake engine.

/** The fields each kind takes in a create or an update, and nothing else. */
export const CRM_FIELDS: Readonly<Record<CrmKind, readonly string[]>> = {
  companies: ["name", "domain", "owner_id"],
  people: ["first_name", "last_name", "email", "phone", "job_title", "company_id"],
  deals: ["name", "stage", "amount", "currency", "close_date", "company_id", "person_id", "owner_id"],
  notes: ["title", "body", "company_id", "person_id", "deal_id"],
};

const REQUIRED: Readonly<Record<CrmKind, readonly string[]>> = {
  companies: ["name"],
  people: ["first_name"],
  deals: ["name"],
  notes: ["body"],
};

/** Fields that hold another record's id, or (owner_id) an OMZ person's. */
const ID_FIELDS = new Set(["company_id", "person_id", "deal_id", "owner_id"]);
/** Required text fields, which may not be null or blank. */
const NAME_FIELDS = new Set(["name", "first_name", "body"]);
/** Text fields that are never null (an absent value is the empty string). */
const PLAIN_TEXT = new Set(["last_name", "title"]);
const NOTE_TARGETS = ["company_id", "person_id", "deal_id"] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
/** An international phone number: a plus, then digits with optional spaces, dots, dashes and brackets. */
const PHONE = /^\+[\d\s().-]+$/;

/**
 * A company domain as Twenty keeps it: no scheme, path, user, port, `www.` or trailing dot, lower case, punycode.
 * Answers null for an empty value and throws for one that is no host name.
 */
export function crmDomain(value: string): string | null {
  const host = value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .split(/[/\\?#]/)[0]
    ?.replace(/^.*@/, "")
    .replace(/:\d+$/, "")
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^(www\.)+/, "");
  if (host === undefined || host === "") return null;
  try {
    return new URL(`https://${host}`).hostname;
  } catch {
    return refuse("domain", "domain must be a host name such as example.com.");
  }
}

/** A phone number in E.164 (`+12025550199`), which Twenty stores as calling code and national number. */
export function crmPhone(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const digits = trimmed.replace(/\D/g, "");
  if (!PHONE.test(trimmed) || digits.length < 7 || digits.length > 15) {
    refuse("phone", "phone must be an international number starting with +, such as +1 202 555 0199.");
  }
  return `+${digits}`;
}

function refuse(field: string, message: string): never {
  throw new CrmEngineError(400, message, field);
}

/** `true` when `value` is a real calendar date written YYYY-MM-DD. */
function isDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Checks `input` for `kind` and answers only the fields the kind takes, with their values as given.
 * A create needs the kind's required fields; an update takes any subset, and null clears an optional field.
 * A note's target rule (exactly one of company_id, person_id, deal_id) is checked by `checkNoteTarget`,
 * since an update needs the note's current target to check it.
 */
export function checkCrmInput(kind: CrmKind, input: Record<string, unknown>, mode: "create" | "update"): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) refuse("body", "The body must be a JSON object.");
  const out: Record<string, unknown> = {};
  for (const field of CRM_FIELDS[kind]) {
    if (!Object.hasOwn(input, field) || input[field] === undefined) continue;
    const value = input[field];
    if (NAME_FIELDS.has(field)) {
      if (typeof value !== "string" || value.trim() === "") refuse(field, `${field} must be a non-empty string.`);
    } else if (PLAIN_TEXT.has(field)) {
      if (value !== null && typeof value !== "string") refuse(field, `${field} must be a string.`);
    } else if (ID_FIELDS.has(field)) {
      if (value !== null && (typeof value !== "string" || !UUID.test(value))) refuse(field, `${field} must be a ${field === "owner_id" ? "person" : "record"} id or null.`);
    } else if (field === "stage") {
      if (typeof value !== "string" || !(CRM_DEAL_STAGES as readonly string[]).includes(value)) {
        refuse(field, `stage must be one of ${CRM_DEAL_STAGES.join(", ")}.`);
      }
    } else if (field === "amount") {
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) refuse(field, "amount must be a number or null.");
    } else if (field === "currency") {
      if (value !== null && (typeof value !== "string" || !CURRENCY.test(value.toUpperCase()))) refuse(field, "currency must be an ISO 4217 code such as USD, or null.");
    } else if (field === "close_date") {
      if (value !== null && (typeof value !== "string" || !isDate(value))) refuse(field, "close_date must be a date written YYYY-MM-DD, or null.");
    } else if (value !== null && typeof value !== "string") {
      refuse(field, `${field} must be a string or null.`);
    }
    out[field] = normalise(field, value);
  }
  if (mode === "create") {
    for (const field of REQUIRED[kind]) {
      if (!Object.hasOwn(out, field)) refuse(field, `${field} is required.`);
    }
  }
  return out;
}

/** A checked value as both engines keep it: trimmed names, canonical domain, email, phone and currency. */
function normalise(field: string, value: unknown): unknown {
  if (value === null) return PLAIN_TEXT.has(field) ? "" : null;
  if (typeof value !== "string") return value;
  switch (field) {
    case "name":
    case "first_name":
    case "last_name":
    case "title":
      return value.trim();
    case "job_title":
      return value.trim() === "" ? null : value.trim();
    case "domain":
      return crmDomain(value);
    case "email": {
      const email = value.trim().toLowerCase();
      if (email === "") return null;
      if (!EMAIL.test(email)) refuse("email", "email must be an address such as ada@example.com.");
      return email;
    }
    case "phone":
      return crmPhone(value);
    case "currency":
      return value.toUpperCase();
    default:
      return value;
  }
}

/** Throws unless exactly one of the note's target ids is set. */
export function checkNoteTarget(note: Partial<Record<(typeof NOTE_TARGETS)[number], unknown>>): void {
  const set = NOTE_TARGETS.filter((field) => note[field] !== null && note[field] !== undefined);
  if (set.length !== 1) refuse(set[1] ?? "company_id", "A note needs exactly one of company_id, person_id or deal_id.");
}

/** The create input of `kind` with its defaults filled in (empty text, stage "new", currency "USD"). */
export function crmDefaults(kind: CrmKind, input: Record<string, unknown>): Record<string, unknown> {
  switch (kind) {
    case "companies":
      return { domain: null, owner_id: null, ...input };
    case "people":
      return { last_name: "", email: null, phone: null, job_title: null, company_id: null, ...input };
    case "deals":
      return { stage: "new", amount: null, currency: "USD", close_date: null, company_id: null, person_id: null, owner_id: null, ...input };
    case "notes":
      return { title: "", company_id: null, person_id: null, deal_id: null, ...input };
  }
}

/** Checks a list query's limit; the routes keep it in 1..200. */
function checkLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) refuse("limit", "limit must be an integer from 1 to 200.");
  return limit;
}

// Twenty.

/** Twenty's REST object names for each kind: the path, the record key of a read, and the suffix of write keys. */
interface TwentyObject {
  plural: string;
  singular: string;
  type: string;
}

const OBJECTS: Readonly<Record<CrmKind | "noteTargets", TwentyObject>> = {
  companies: { plural: "companies", singular: "company", type: "Company" },
  people: { plural: "people", singular: "person", type: "Person" },
  deals: { plural: "opportunities", singular: "opportunity", type: "Opportunity" },
  notes: { plural: "notes", singular: "note", type: "Note" },
  noteTargets: { plural: "noteTargets", singular: "noteTarget", type: "NoteTarget" },
};

/** Note target id fields: OMZ's name and Twenty's (a morph relation since Twenty 2.x). */
const TARGET_FIELDS: readonly [(typeof NOTE_TARGETS)[number], string][] = [
  ["company_id", "targetCompanyId"],
  ["person_id", "targetPersonId"],
  ["deal_id", "targetOpportunityId"],
];

/** The note target field of a company, person or deal; the kind a note can point at. */
const TARGET_OF: Readonly<Partial<Record<CrmKind, string>>> = {
  companies: "targetCompanyId",
  people: "targetPersonId",
  deals: "targetOpportunityId",
};

/** Fields that link another record, and that record's kind. */
const LINKS: readonly [string, CrmKind][] = [
  ["company_id", "companies"],
  ["person_id", "people"],
  ["deal_id", "deals"],
];

/** The unique field of a kind in Twenty: OMZ's name and the filter path. */
const UNIQUE: Readonly<Partial<Record<CrmKind, [string, string]>>> = {
  companies: ["domain", "domainName.primaryLinkUrl"],
  people: ["email", "emails.primaryEmail"],
};

/**
 * Twenty's custom field on companies and opportunities that holds the owner, an OMZ person's id (type UUID).
 * Twenty's own owner fields (`accountOwnerId`, `ownerId`) point at Twenty workspace members.
 * OMZ people are not Twenty members.
 * The bootstrap adds this field where it is missing (`ensureOwnerFields` in bootstrap.ts).
 */
export const OWNER_FIELD = "omzOwnerId";

/** The kinds that have an owner. */
const OWNED: ReadonlySet<CrmKind> = new Set(["companies", "deals"]);

/** The order of every list: newest first, then Twenty's own id tiebreak, stable under paging. */
const ORDER = "createdAt[DescNullsLast]";

type Json = Record<string, unknown>;

/** Anything with the tree's `HttpClient.fetch` shape: `HttpClient` itself or a `fetch` wrapper. */
export interface CrmHttp {
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<Response>;
}

export interface TwentyEngineOptions {
  /** Twenty's root URL inside the cluster, as `http://twenty-server:3000`. */
  baseUrl: string;
  /** A workspace API key. */
  apiKey: string;
  /** The server's client (`state.http()`); a fresh `HttpClient` when unset. */
  http?: CrmHttp;
  /** How many deleted records the engine remembers; `GONE_KEPT` when unset. */
  goneKept?: number;
}

function obj(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A text value where Twenty's empty string means "none". */
function optional(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Twenty's own time text (ISO 8601 in UTC, which is RFC 3339) or the epoch when it is missing. */
function time(value: unknown): string {
  return typeof value === "string" && value !== "" ? value : new Date(0).toISOString();
}

/**
 * A value for Twenty's filter grammar, quoted. The grammar has no escape inside quotes. A value opens with `"`
 * or `'` and ends at the next one of the same kind, so the value goes in whichever quote it does not contain.
 * KEEP: the filter grammar is Twenty's own; no library writes it.
 */
export function twentyFilterValue(value: string): string {
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  return refuse("q", "A filter value may not hold both kinds of quote.");
}

/**
 * The `ilike` pattern matching `q` anywhere, quoted. Twenty runs `ILIKE` without an ESCAPE clause, so PostgreSQL's
 * backslash escapes `\`, `%` and `_` to match themselves. A text holding both kinds of quote has its `"` matched
 * by `_` (any one character), the closest pattern the grammar can carry.
 */
export function twentyContains(q: string): string {
  let pattern = q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  if (pattern.includes('"') && pattern.includes("'")) pattern = pattern.replaceAll('"', "_");
  return twentyFilterValue(`%${pattern}%`);
}

/**
 * The `filter` text of a list, or null.
 * It holds the search, the stage, the links (a person's company; a deal's company and contact) and the owner.
 */
export function twentyFilter(kind: CrmKind, query: Pick<CrmListQuery, "q" | "stage" | "company_id" | "person_id" | "owner_id">): string | null {
  const parts: string[] = [];
  const q = query.q?.trim();
  if (q !== undefined && q !== "") {
    const like = twentyContains(q);
    switch (kind) {
      case "companies":
      case "deals":
        parts.push(`name[ilike]:${like}`);
        break;
      case "people":
        parts.push(`or(name.firstName[ilike]:${like},name.lastName[ilike]:${like},emails.primaryEmail[ilike]:${like})`);
        break;
      case "notes":
        parts.push(`title[ilike]:${like}`);
        break;
    }
  }
  if (kind === "deals" && query.stage !== undefined && query.stage !== "") {
    parts.push(`stage[eq]:${twentyFilterValue(query.stage.toUpperCase())}`);
  }
  const links: [string | undefined, string, boolean][] = [
    [query.company_id, "companyId", kind === "people" || kind === "deals"],
    [query.person_id, "pointOfContactId", kind === "deals"],
  ];
  for (const [id, field, applies] of links) {
    if (!applies || id === undefined || id === "") continue;
    if (!UUID.test(id)) refuse(field === "companyId" ? "company_id" : "person_id", `${field === "companyId" ? "company_id" : "person_id"} must be a record id.`);
    parts.push(`${field}[eq]:${twentyFilterValue(id)}`);
  }
  const owner = query.owner_id;
  if (OWNED.has(kind) && owner !== undefined && owner !== "") {
    if (!UUID.test(owner)) refuse("owner_id", "owner_id must be a person id.");
    parts.push(`${OWNER_FIELD}[eq]:${twentyFilterValue(owner)}`);
  }
  if (parts.length === 0) return null;
  return parts.length === 1 ? (parts[0] ?? null) : `and(${parts.join(",")})`;
}

/** A Twenty record as the OMZ shape of `kind`. A note's target comes from its note target row, if any. */
export function fromTwenty(kind: CrmKind, row: Json, target?: Json | null): CrmRecord {
  const id = String(row.id ?? "");
  const created_at = time(row.createdAt);
  const updated_at = time(row.updatedAt);
  switch (kind) {
    case "companies":
      return { id, name: text(row.name) ?? "", domain: optional(obj(row.domainName)?.primaryLinkUrl), owner_id: optional(row[OWNER_FIELD]), created_at, updated_at };
    case "people": {
      const name = obj(row.name);
      return {
        id,
        first_name: text(name?.firstName) ?? "",
        last_name: text(name?.lastName) ?? "",
        email: optional(obj(row.emails)?.primaryEmail),
        phone: phoneOf(obj(row.phones)),
        job_title: optional(row.jobTitle),
        company_id: optional(row.companyId),
        created_at,
        updated_at,
      };
    }
    case "deals": {
      const amount = obj(row.amount);
      const micros = amount?.amountMicros;
      const value = typeof micros === "number" ? micros : typeof micros === "string" && micros !== "" ? Number(micros) : null;
      const stage = (text(row.stage) ?? "NEW").toLowerCase();
      return {
        id,
        name: text(row.name) ?? "",
        stage: (CRM_DEAL_STAGES as readonly string[]).includes(stage) ? (stage as CrmDealStage) : "new",
        amount: value === null || !Number.isFinite(value) ? null : value / 1_000_000,
        currency: optional(amount?.currencyCode),
        close_date: optional(row.closeDate)?.slice(0, 10) ?? null,
        company_id: optional(row.companyId),
        person_id: optional(row.pointOfContactId),
        owner_id: optional(row[OWNER_FIELD]),
        created_at,
        updated_at,
      };
    }
    case "notes": {
      const body = obj(row.bodyV2);
      return {
        id,
        title: text(row.title) ?? "",
        body: text(body?.markdown) ?? text(row.body) ?? "",
        company_id: optional(target?.targetCompanyId),
        person_id: optional(target?.targetPersonId),
        deal_id: optional(target?.targetOpportunityId),
        created_at,
        updated_at,
      };
    }
  }
}

/** A person's phone as one text: Twenty keeps the calling code (as "+1") apart from the number. */
function phoneOf(phones: Json | null): string | null {
  const number = optional(phones?.primaryPhoneNumber);
  if (number === null) return null;
  const calling = optional(phones?.primaryPhoneCallingCode);
  return calling === null || number.startsWith("+") ? number : `${calling}${number}`;
}

/**
 * The Twenty body for the OMZ `fields` of `kind`. Composite fields (a person's name, a deal's amount) are written
 * whole from `whole`, the record as it will be after the write.
 * So a partial update never blanks the other half.
 * Note bodies and targets are left out: notes write their body here and their target through note target rows.
 */
export function toTwenty(kind: CrmKind, fields: Record<string, unknown>, whole: Record<string, unknown>): Json {
  const out: Json = {};
  const has = (field: string): boolean => Object.hasOwn(fields, field);
  const str = (field: string): string => (typeof whole[field] === "string" ? (whole[field] as string) : "");
  const nul = (field: string): string | null => (typeof whole[field] === "string" ? (whole[field] as string) : null);
  switch (kind) {
    case "companies":
      if (has("name")) out.name = str("name");
      if (has("domain")) out.domainName = { primaryLinkUrl: str("domain") };
      if (has("owner_id")) out[OWNER_FIELD] = nul("owner_id");
      break;
    case "people":
      if (has("first_name") || has("last_name")) out.name = { firstName: str("first_name"), lastName: str("last_name") };
      if (has("email")) out.emails = { primaryEmail: str("email") };
      // Twenty splits an E.164 number into calling code, country and national number itself; clearing empties all three.
      if (has("phone")) out.phones = nul("phone") === null ? { primaryPhoneNumber: "", primaryPhoneCountryCode: "", primaryPhoneCallingCode: "" } : { primaryPhoneNumber: str("phone") };
      if (has("job_title")) out.jobTitle = str("job_title");
      if (has("company_id")) out.companyId = nul("company_id");
      break;
    case "deals":
      if (has("name")) out.name = str("name");
      if (has("stage")) out.stage = str("stage").toUpperCase();
      if (has("amount") || has("currency")) {
        const amount = whole.amount;
        out.amount = {
          amountMicros: typeof amount === "number" ? Math.round(amount * 1_000_000) : null,
          currencyCode: nul("currency"),
        };
      }
      if (has("close_date")) out.closeDate = nul("close_date") === null ? null : `${str("close_date")}T00:00:00.000Z`;
      if (has("company_id")) out.companyId = nul("company_id");
      if (has("person_id")) out.pointOfContactId = nul("person_id");
      if (has("owner_id")) out[OWNER_FIELD] = nul("owner_id");
      break;
    case "notes":
      if (has("title")) out.title = str("title");
      if (has("body")) out.bodyV2 = { markdown: str("body") };
      break;
  }
  return out;
}

/**
 * Statuses about OMZ's own standing with the engine, kept as they are on every call.
 * 401 and 403 are about its API key, which the engine's pass replaces; 429 is a pause the engine asks for.
 */
const ASKS_OF_OMZ = new Set([401, 403, 429]);

/** The answer of a 404, kept apart from errors so `get` and `remove` can answer null and false. */
const NOT_FOUND = Symbol("not found");

/**
 * Whether a row Twenty answered is a record that exists.
 * Twenty's `?soft_delete=true` and its own app keep a deleted row, with `deletedAt` set,
 * and such a record is gone for OMZ on every read, whatever Twenty itself filters. A get answers 404.
 * No list, search or check counts it.
 */
function live(row: Json): boolean {
  return optional(row.deletedAt) === null;
}

/** The records a note target row embeds with `depth=1`: its note and the record it points at. */
const TARGET_RELATIONS = ["note", "targetCompany", "targetPerson", "targetOpportunity"] as const;

/**
 * Whether a note target still links two live records.
 * At `depth=1` Twenty embeds the note and the record the target points at, soft-deleted ones with their `deletedAt`.
 * A target whose note or record is soft-deleted counts as none.
 * Only a record Twenty shows as deleted drops it, so an answer without the embedded records changes nothing.
 */
function targetLive(row: Json): boolean {
  return TARGET_RELATIONS.every((key) => {
    const embedded = obj(row[key]);
    return embedded === null || live(embedded);
  });
}

/** The id fields of a note target row and the objects they name. */
const TARGET_IDS: readonly [string, TwentyObject][] = [
  ["noteId", OBJECTS.notes],
  ["targetCompanyId", OBJECTS.companies],
  ["targetPersonId", OBJECTS.people],
  ["targetOpportunityId", OBJECTS.deals],
];

/** How many records an engine remembers deleting. Older ones are asked of the engine again. */
export const GONE_KEPT = 10_000;

export class TwentyEngine implements CrmEngine {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #http: CrmHttp;
  /**
   * The records this engine deleted, as `<object>/<id>`, oldest first.
   * Once a delete has answered, the record is gone on every surface at once,
   * whatever the engine answers for it in the moments after. A get answers 404 without asking.
   * No list, search, note or check counts it.
   * An entry never turns false: ids are never reused, and a hard delete cannot be undone.
   */
  readonly #gone = new Set<string>();
  readonly #goneKept: number;

  constructor(options: TwentyEngineOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = options.apiKey;
    this.#http = options.http ?? new HttpClient();
    this.#goneKept = options.goneKept ?? GONE_KEPT;
  }

  #isGone(object: TwentyObject, id: unknown): boolean {
    return typeof id === "string" && this.#gone.has(`${object.plural}/${id}`);
  }

  #markGone(object: TwentyObject, id: string): void {
    const key = `${object.plural}/${id}`;
    this.#gone.delete(key);
    this.#gone.add(key);
    for (const oldest of this.#gone) {
      if (this.#gone.size <= this.#goneKept) break;
      this.#gone.delete(oldest);
    }
  }

  /**
   * Whether a note target still links two live records.
   * Neither its note nor the record it points at may be soft-deleted (see `targetLive`) or deleted by this engine.
   */
  #targetLive(row: Json): boolean {
    return targetLive(row) && TARGET_IDS.every(([field, object]) => !this.#isGone(object, row[field]));
  }

  /** Sends one REST call; answers the JSON body, or `NOT_FOUND` for a 404. */
  async #call(method: string, path: string, params: [string, string][], body: Json | undefined, signal: AbortSignal | undefined): Promise<Json | typeof NOT_FOUND> {
    const url = new URL(`${this.baseUrl}/rest/${path}`);
    for (const [key, value] of params) url.searchParams.append(key, value);
    const headers: Record<string, string> = { authorization: `Bearer ${this.#apiKey}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.#http.fetch(url.href, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw new CrmEngineError(0, "The CRM engine cannot be reached.");
    }
    let payload: unknown = null;
    const raw = await response.text().catch(() => "");
    if (raw !== "") {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
    }
    if (response.status === 404) return NOT_FOUND;
    if (!response.ok) {
      const error = engineError(response.status, payload);
      // Twenty answers 400 for its own failures as well, and logs none of them: any error that is no HTTP exception
      // becomes that 400, a database error too. A read or a delete carries nothing of the caller's but ids and filters
      // OMZ checked and wrote. A refusal there is the engine failing.
      if ((method === "GET" || method === "DELETE") && error.status >= 400 && error.status < 500 && !ASKS_OF_OMZ.has(error.status)) {
        throw new CrmEngineError(502, `${method} ${objectOf(path)}: ${error.message}`);
      }
      throw error;
    }
    return obj(payload) ?? {};
  }

  /** The record of a read or write answer: `data.<key>`, or the one object under `data`. */
  static #record(payload: Json, key: string): Json | null {
    const data = obj(payload.data);
    if (data === null) return null;
    const direct = obj(data[key]);
    if (direct !== null) return direct;
    const values = Object.values(data);
    return values.length === 1 ? obj(values[0]) : null;
  }

  /**
   * One page of `object`, newest first. Rows of soft-deleted records are left out here, so no list, search, note
   * target or unique check ever counts one. `depth` 1 asks Twenty to embed the records each row links to.
   */
  async #list(object: TwentyObject, filter: string | null, limit: number, cursor: string | undefined, signal: AbortSignal | undefined, depth = 0): Promise<{ rows: Json[]; next: string | null }> {
    const params: [string, string][] = [
      ["limit", String(limit)],
      ["order_by", ORDER],
    ];
    if (cursor !== undefined && cursor !== "") params.push(["starting_after", cursor]);
    if (filter !== null) params.push(["filter", filter]);
    if (depth > 0) params.push(["depth", String(depth)]);
    const payload = await this.#call("GET", object.plural, params, undefined, signal);
    if (payload === NOT_FOUND) throw new CrmEngineError(404, `The CRM engine has no ${object.plural}.`);
    const data = obj(payload.data);
    const list = data?.[object.plural];
    const rows = Array.isArray(list) ? list.map(obj).filter((row): row is Json => row !== null && live(row) && !this.#isGone(object, row.id)) : [];
    const info = obj(payload.pageInfo);
    const more = info?.hasNextPage === true;
    const end = optional(info?.endCursor);
    return { rows, next: more && end !== null ? end : null };
  }

  async #getRow(object: TwentyObject, id: string, signal: AbortSignal | undefined): Promise<Json | null> {
    if (this.#isGone(object, id)) return null;
    const payload = await this.#call("GET", `${object.plural}/${encodeURIComponent(id)}`, [], undefined, signal);
    if (payload === NOT_FOUND) return null;
    const row = TwentyEngine.#record(payload, object.singular);
    return row === null || optional(row.id) === null || !live(row) ? null : row;
  }

  /** The note target rows of `noteIds` that link live records, by note id. */
  async #targetsOf(noteIds: string[], signal: AbortSignal | undefined): Promise<Map<string, Json>> {
    const found = new Map<string, Json>();
    if (noteIds.length === 0) return found;
    const filter = `noteId[in]:[${noteIds.map((id) => twentyFilterValue(id)).join(",")}]`;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.#list(OBJECTS.noteTargets, filter, 200, cursor, signal, 1);
      for (const row of page.rows) {
        const noteId = optional(row.noteId);
        if (noteId !== null && !found.has(noteId) && this.#targetLive(row)) found.set(noteId, row);
      }
      if (page.next === null) return found;
      cursor = page.next;
    }
  }

  async list(kind: CrmKind, query: CrmListQuery, signal?: AbortSignal): Promise<CrmPage<CrmRecord>> {
    const limit = checkLimit(query.limit);
    if (kind === "deals" && query.stage !== undefined && query.stage !== "" && !(CRM_DEAL_STAGES as readonly string[]).includes(query.stage)) {
      refuse("stage", `stage must be one of ${CRM_DEAL_STAGES.join(", ")}.`);
    }
    const object = OBJECTS[kind];
    if (kind === "notes") {
      const targets = TARGET_FIELDS.filter(([field]) => query[field] !== undefined && query[field] !== "");
      // A note has one target, so two different target filters match nothing.
      if (targets.length > 1) return { items: [], next_cursor: null };
      const target = targets[0];
      if (target !== undefined) return this.#notesOf(target, String(query[target[0]]), query, limit, signal);
    }
    const page = await this.#list(object, twentyFilter(kind, query), limit, query.cursor, signal);
    if (kind !== "notes") return { items: page.rows.map((row) => fromTwenty(kind, row)), next_cursor: page.next };
    const targets = await this.#targetsOf(page.rows.map((row) => String(row.id)), signal);
    return { items: page.rows.map((row) => fromTwenty(kind, row, targets.get(String(row.id)))), next_cursor: page.next };
  }

  /** Notes of one company, person or deal: a page of its note target rows, then those notes. */
  async #notesOf(target: [string, string], id: string, query: CrmListQuery, limit: number, signal: AbortSignal | undefined): Promise<CrmPage<CrmRecord>> {
    if (!UUID.test(id)) refuse(target[0], `${target[0]} must be a record id.`);
    const page = await this.#list(OBJECTS.noteTargets, `${target[1]}[eq]:${twentyFilterValue(id)}`, limit, query.cursor, signal, 1);
    const byNote = new Map<string, Json>();
    for (const row of page.rows) {
      const noteId = optional(row.noteId);
      if (noteId !== null && !byNote.has(noteId) && this.#targetLive(row)) byNote.set(noteId, row);
    }
    if (byNote.size === 0) return { items: [], next_cursor: page.next };
    const filters = [`id[in]:[${[...byNote.keys()].map((noteId) => twentyFilterValue(noteId)).join(",")}]`];
    const search = twentyFilter("notes", { q: query.q });
    if (search !== null) filters.push(search);
    const notes = await this.#list(OBJECTS.notes, filters.length === 1 ? (filters[0] ?? null) : `and(${filters.join(",")})`, 200, undefined, signal);
    const rows = new Map(notes.rows.map((row) => [String(row.id), row]));
    const items: CrmRecord[] = [];
    for (const [noteId, targetRow] of byNote) {
      const row = rows.get(noteId);
      if (row !== undefined) items.push(fromTwenty("notes", row, targetRow));
    }
    return { items, next_cursor: page.next };
  }

  /**
   * Checks a write before it goes out, so Twenty's answers do not decide OMZ's errors. Every linked id must name
   * a record (400 on the field). A company domain or person email must not be another live record's (409).
   * Twenty keeps both unique only among records that are not deleted: its unique indexes are partial, `WHERE
   * "deletedAt" IS NULL`. Every page of matches is read, so soft-deleted ones cannot hide a live one.
   */
  async #checkWrite(kind: CrmKind, fields: Record<string, unknown>, self: string | null, signal: AbortSignal | undefined): Promise<void> {
    for (const [field, linked] of LINKS) {
      const id = fields[field];
      if (typeof id === "string" && (await this.#getRow(OBJECTS[linked], id, signal)) === null) refuse(field, `${field} names no record.`);
    }
    const unique = UNIQUE[kind];
    const value = unique === undefined ? undefined : fields[unique[0]];
    if (unique === undefined || typeof value !== "string") return;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.#list(OBJECTS[kind], `${unique[1]}[eq]:${twentyFilterValue(value)}`, 2, cursor, signal);
      if (page.rows.some((row) => row.id !== self)) throw new CrmEngineError(409, `Another record has this ${unique[0]}.`, unique[0]);
      if (page.next === null) return;
      cursor = page.next;
    }
  }

  async get(kind: CrmKind, id: string, signal?: AbortSignal): Promise<CrmRecord | null> {
    if (!UUID.test(id)) return null;
    const row = await this.#getRow(OBJECTS[kind], id, signal);
    if (row === null) return null;
    if (kind !== "notes") return fromTwenty(kind, row);
    const targets = await this.#targetsOf([id], signal);
    return fromTwenty(kind, row, targets.get(id));
  }

  async create(kind: CrmKind, input: Record<string, unknown>, signal?: AbortSignal): Promise<CrmRecord> {
    const fields = checkCrmInput(kind, input, "create");
    const whole = crmDefaults(kind, fields);
    if (kind === "notes") checkNoteTarget(whole);
    await this.#checkWrite(kind, fields, null, signal);
    const object = OBJECTS[kind];
    const sent: Record<string, unknown> = kind === "deals" ? { stage: whole.stage, currency: whole.currency, ...fields } : { ...fields };
    // No owner is Twenty's default, so a create sends the owner field only when it names one.
    if (sent.owner_id === null) delete sent.owner_id;
    const payload = await this.#call("POST", object.plural, [], toTwenty(kind, sent, whole), signal);
    const row = payload === NOT_FOUND ? null : TwentyEngine.#record(payload, `create${object.type}`);
    if (row === null || optional(row.id) === null) throw new CrmEngineError(502, `The CRM engine answered no ${object.singular}.`);
    if (kind !== "notes") return fromTwenty(kind, row);
    const noteId = String(row.id);
    try {
      const target = await this.#writeTarget(noteId, null, whole, signal);
      return fromTwenty(kind, row, target);
    } catch (error) {
      // A note without its target would be invisible to OMZ's lists; take it back out.
      await this.#call("DELETE", `notes/${encodeURIComponent(noteId)}`, [], undefined, undefined).catch(() => undefined);
      throw error;
    }
  }

  /** Creates the note target row of `noteId`, or points `existing` at the note's target. */
  async #writeTarget(noteId: string, existing: Json | null, whole: Record<string, unknown>, signal: AbortSignal | undefined): Promise<Json> {
    const body: Json = {};
    for (const [field, twenty] of TARGET_FIELDS) body[twenty] = typeof whole[field] === "string" ? whole[field] : null;
    const object = OBJECTS.noteTargets;
    if (existing === null) {
      const payload = await this.#call("POST", object.plural, [], { noteId, ...body }, signal);
      const row = payload === NOT_FOUND ? null : TwentyEngine.#record(payload, `create${object.type}`);
      if (row === null) throw new CrmEngineError(502, "The CRM engine answered no note target.");
      return { noteId, ...body, ...row };
    }
    const payload = await this.#call("PATCH", `${object.plural}/${encodeURIComponent(String(existing.id))}`, [], body, signal);
    const row = payload === NOT_FOUND ? null : TwentyEngine.#record(payload, `update${object.type}`);
    return { ...existing, ...body, ...row };
  }

  async update(kind: CrmKind, id: string, patch: Record<string, unknown>, signal?: AbortSignal): Promise<CrmRecord | null> {
    const fields = checkCrmInput(kind, patch, "update");
    if (!UUID.test(id)) return null;
    const object = OBJECTS[kind];
    const row = await this.#getRow(object, id, signal);
    if (row === null) return null;
    let target: Json | null = null;
    let current: CrmRecord;
    if (kind === "notes") {
      target = (await this.#targetsOf([id], signal)).get(id) ?? null;
      current = fromTwenty(kind, row, target);
    } else {
      current = fromTwenty(kind, row);
    }
    const whole: Record<string, unknown> = { ...current, ...fields };
    const retarget = kind === "notes" && NOTE_TARGETS.some((field) => Object.hasOwn(fields, field));
    if (retarget) {
      // Setting one target replaces the other two; clearing the only one is refused.
      const chosen = NOTE_TARGETS.filter((field) => typeof fields[field] === "string");
      if (chosen.length === 1) for (const field of NOTE_TARGETS) if (field !== chosen[0]) whole[field] = null;
      checkNoteTarget(whole);
    }
    await this.#checkWrite(kind, fields, id, signal);
    let updated = row;
    const body = toTwenty(kind, fields, whole);
    if (Object.keys(body).length > 0) {
      const payload = await this.#call("PATCH", `${object.plural}/${encodeURIComponent(id)}`, [], body, signal);
      if (payload === NOT_FOUND) return null;
      updated = TwentyEngine.#record(payload, `update${object.type}`) ?? { ...row, ...body };
    }
    if (kind !== "notes") return fromTwenty(kind, updated);
    if (retarget) target = await this.#writeTarget(id, target, whole, signal);
    return fromTwenty(kind, updated, target);
  }

  async remove(kind: CrmKind, id: string, signal?: AbortSignal): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const object = OBJECTS[kind];
    if ((await this.#getRow(object, id, signal)) === null) return false;
    // A note belongs to one record: the record's notes go with it (Twenty itself would only drop their targets).
    const targetField = TARGET_OF[kind];
    if (targetField !== undefined) {
      const noteIds: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await this.#list(OBJECTS.noteTargets, `${targetField}[eq]:${twentyFilterValue(id)}`, 200, cursor, signal);
        for (const row of page.rows) {
          const noteId = optional(row.noteId);
          if (noteId !== null && !noteIds.includes(noteId) && !this.#isGone(OBJECTS.notes, noteId)) noteIds.push(noteId);
        }
        if (page.next === null) break;
        cursor = page.next;
      }
      for (let at = 0; at < noteIds.length; at += 200) {
        const chunk = noteIds.slice(at, at + 200).map((noteId) => twentyFilterValue(noteId));
        await this.#call("DELETE", OBJECTS.notes.plural, [["filter", `id[in]:[${chunk.join(",")}]`]], undefined, signal);
        for (const noteId of noteIds.slice(at, at + 200)) this.#markGone(OBJECTS.notes, noteId);
      }
    }
    // Deleting a note deletes its note targets too; a plain DELETE is Twenty's hard delete.
    const payload = await this.#call("DELETE", `${object.plural}/${encodeURIComponent(id)}`, [], undefined, signal);
    // Gone either way: deleted now, or found missing.
    this.#markGone(object, id);
    return payload !== NOT_FOUND;
  }
}

/** The object of a REST path, without the record id, for a log line. */
function objectOf(path: string): string {
  return path.split("/")[0] ?? path;
}

/** Twenty's own words in an error answer, if any. */
function engineDetail(payload: unknown): string {
  const body = obj(payload);
  const messages = body?.messages;
  return [Array.isArray(messages) ? text(messages[0]) : null, text(body?.code), text(body?.message), text(body?.error)].filter((part) => part !== null).join(" ");
}

/**
 * The error of a non-2xx answer. A 400 names the OMZ field when Twenty's message makes it plain (phone, email,
 * domain, stage, amount, close date); a duplicate (Twenty's unique domains and emails) is a 409.
 */
export function engineError(status: number, payload: unknown): CrmEngineError {
  const message = engineMessage(status, payload);
  if (status !== 400) return new CrmEngineError(status, message);
  const detail = engineDetail(payload);
  if (detail.includes(OWNER_FIELD)) {
    // An engine without the owner field yet (the bootstrap adds it on its next pass) is not ready, not bad input.
    if (/doesn't have any/i.test(detail)) return new CrmEngineError(503, "The CRM engine has no owner field yet; it is added within a minute.");
    return new CrmEngineError(400, message, "owner_id");
  }
  const field = /phone|calling code|country code/i.test(detail)
    ? "phone"
    : /email/i.test(detail)
      ? "email"
      : /domain/i.test(detail)
        ? "domain"
        : /"stage"/.test(detail)
          ? "stage"
          : /closeDate/.test(detail)
            ? "close_date"
            : /amount|currency/i.test(detail)
              ? "amount"
              : undefined;
  if (/duplicate/i.test(detail)) return new CrmEngineError(409, message, field);
  return new CrmEngineError(400, message, field);
}

/** A short message for a non-2xx answer: Twenty's own message when it sent one, never the request. */
function engineMessage(status: number, payload: unknown): string {
  const body = obj(payload);
  const messages = body?.messages;
  const first = Array.isArray(messages) ? text(messages[0]) : null;
  const detail = first ?? text(body?.message) ?? text(body?.error);
  return detail === null ? `The CRM engine answered ${status}.` : `The CRM engine answered ${status}: ${detail.slice(0, 300)}`;
}

// Names the routes and schemas use (integration aliases).
export type Company = CrmCompany;
export type Person = CrmPerson;
export type Deal = CrmDeal;
export type Note = CrmNote;
export const DEAL_STAGES = ["new", "screening", "meeting", "proposal", "customer"] as const;
