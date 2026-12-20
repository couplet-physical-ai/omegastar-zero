// The shapes of `contract/sign.md`, and how the engine's answers turn into them.

import { z } from "zod";

import { bool, type F64, f64Num, i64Exact, OmzError, f64, serde, string } from "../../core/index.ts";
import { asF64, asI64, asStr, get, type Int, isObject, numberText } from "./value.ts";

/// A JSON value as the engine sends it (serde_json's `Value`).
export type JsonValue = null | boolean | number | bigint | F64 | string | JsonValue[] | { [key: string]: JsonValue };

/// A recipient's part in a document.
export type Role = "signer" | "approver" | "viewer" | "cc";

// `.describe()` is a schema's doc comment in the OpenAPI document (`openapi.ts`); it does not change what it accepts.
export const RoleSchema = serde(z.enum(["signer", "approver", "viewer", "cc"]), { name: "Role" }).describe(
  "A recipient's part in a document.",
);

export function roleEngine(role: Role): string {
  switch (role) {
    case "signer":
      return "SIGNER";
    case "approver":
      return "APPROVER";
    case "viewer":
      return "VIEWER";
    case "cc":
      return "CC";
  }
}

export function roleOf(engine: string): Role {
  switch (engine) {
    case "APPROVER":
      return "approver";
    case "VIEWER":
      return "viewer";
    case "CC":
      return "cc";
    default:
      return "signer";
  }
}

/// Whether the recipient gets a link to open: everyone but a copy.
export function roleOpens(role: Role): boolean {
  return role !== "cc";
}

export type DocumentStatus = "draft" | "pending" | "completed" | "declined" | "voided";

export const DocumentStatusSchema = serde(z.enum(["draft", "pending", "completed", "declined", "voided"]), { name: "DocumentStatus" });

export function documentStatusOf(engine: string): DocumentStatus {
  switch (engine) {
    case "PENDING":
      return "pending";
    case "COMPLETED":
      return "completed";
    case "REJECTED":
      return "declined";
    case "CANCELLED":
      return "voided";
    default:
      return "draft";
  }
}

export function documentStatusEngine(value: DocumentStatus): string {
  switch (value) {
    case "draft":
      return "DRAFT";
    case "pending":
      return "PENDING";
    case "completed":
      return "COMPLETED";
    case "declined":
      return "REJECTED";
    case "voided":
      return "CANCELLED";
  }
}

/// `DocumentStatus::ALL`.
export const DOCUMENT_STATUS_ALL: readonly DocumentStatus[] = [
  "draft",
  "pending",
  "completed",
  "declined",
  "voided",
];
export const documentStatusAll = DOCUMENT_STATUS_ALL;

export type RecipientStatus = "draft" | "waiting" | "sent" | "viewed" | "signed" | "declined";

export const RecipientStatusSchema = serde(z.enum(["draft", "waiting", "sent", "viewed", "signed", "declined"]), { name: "RecipientStatus" });

export type FieldType =
  | "signature"
  | "initials"
  | "name"
  | "email"
  | "date"
  | "text"
  | "number"
  | "checkbox"
  | "radio"
  | "dropdown";

export const FieldTypeSchema = serde(z.enum([
  "signature",
  "initials",
  "name",
  "email",
  "date",
  "text",
  "number",
  "checkbox",
  "radio",
  "dropdown",
]), { name: "FieldType" });

export function fieldTypeEngine(kind: FieldType): string {
  return kind.toUpperCase();
}

export function fieldTypeOf(engine: string): FieldType {
  switch (engine) {
    case "INITIALS":
      return "initials";
    case "NAME":
      return "name";
    case "EMAIL":
      return "email";
    case "DATE":
      return "date";
    case "TEXT":
      return "text";
    case "NUMBER":
      return "number";
    case "CHECKBOX":
      return "checkbox";
    case "RADIO":
      return "radio";
    case "DROPDOWN":
      return "dropdown";
    default:
      return "signature";
  }
}

/// The `type` inside the engine's `fieldMeta`.
export function fieldTypeMeta(kind: FieldType): string {
  return kind;
}

export function fieldTypeHasOptions(kind: FieldType): boolean {
  return kind === "checkbox" || kind === "radio" || kind === "dropdown";
}

export type Distribution = "link" | "email";

export const DistributionSchema = serde(z.enum(["link", "email"]), { name: "Distribution" });

export function distributionEngine(method: Distribution): string {
  return method === "link" ? "NONE" : "EMAIL";
}

export type SigningOrder = "parallel" | "sequential";

export const SigningOrderSchema = serde(z.enum(["parallel", "sequential"]), { name: "SigningOrder" });

export function signingOrderEngine(order: SigningOrder): string {
  return order === "parallel" ? "PARALLEL" : "SEQUENTIAL";
}

export interface Person {
  person_id: string | null;
  name: string;
  email: string;
}

export interface Recipient {
  id: string;
  name: string;
  email: string;
  role: Role;
  order: Int | null;
  status: RecipientStatus;
  signing_url: string | null;
  signed_at: string | null;
  rejection_reason: string | null;
}

/// A recipient in a list.
export interface RecipientBrief {
  id: string;
  name: string;
  email: string;
  role: Role;
  status: RecipientStatus;
}

export interface Field {
  id: string;
  recipient_id: string;
  type: FieldType;
  page: Int;
  x: F64;
  y: F64;
  width: F64;
  height: F64;
  required: boolean;
  label: string | null;
  placeholder: string | null;
  options: string[];
  value: string | null;
}

export interface DocumentSummary {
  id: string;
  title: string;
  status: DocumentStatus;
  sender: Person;
  recipients: RecipientBrief[];
  signing_order: SigningOrder;
  distribution: Distribution;
  /// `upload`, `template` or `public_link`.
  source: string;
  template_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface StoredFile {
  /// `signed` or `certificate`.
  kind: string;
  size: number;
  sha256: string;
  stored_at: string;
}

export interface Share {
  id: string;
  url: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  created_by: Person;
  views: number;
}

export interface Document {
  id: string;
  title: string;
  status: DocumentStatus;
  sender: Person;
  recipients: Recipient[];
  fields: Field[];
  signing_order: SigningOrder;
  distribution: Distribution;
  source: string;
  template_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  page_count: number | null;
  subject: string | null;
  message: string | null;
  redirect_url: string | null;
  stored: StoredFile[];
  shares: Share[];
}

export interface PublicLink {
  url: string;
  enabled: boolean;
  recipient_id: string;
}

/// A template recipient in a list.
export interface TemplateRecipient {
  id: string;
  name: string;
  email: string;
  role: Role;
  order: Int | null;
}

export interface TemplateSummary {
  id: string;
  title: string;
  recipients: TemplateRecipient[];
  public_link: PublicLink | null;
  created_at: string;
  updated_at: string;
}

export interface Template {
  id: string;
  title: string;
  recipients: TemplateRecipient[];
  public_link: PublicLink | null;
  created_at: string;
  updated_at: string;
  fields: Field[];
  page_count: number | null;
  signing_order: SigningOrder;
}

export interface AuditActor {
  name: string | null;
  email: string | null;
}

export interface AuditEntry {
  at: string;
  type: string;
  summary: string;
  actor: AuditActor;
  ip: string | null;
  user_agent: string | null;
}

/// `{items, next_cursor}`.
export interface Items<T> {
  items: T[];
  next_cursor: string | null;
}

/// An `i64` as serde_json reads it: a whole number in range, never a float such as `1.0`; exact beyond 2^53.
const i64 = i64Exact();

/// `Option<T>` as serde reads it: absent or `null` is `None`.
function option<T extends z.ZodType>(schema: T) {
  return schema.nullish();
}

/// A recipient as callers give it.
export const RecipientInputSchema = serde(
  z
    .object({
      id: option(string()),
      name: string(),
      email: string(),
      role: RoleSchema,
      order: option(i64),
    })
    .strict(),
  { name: "RecipientInput" },
).describe("A recipient as callers give it.");

export type RecipientInput = z.output<typeof RecipientInputSchema>;

/// A field as callers give it; `recipient_id` or `recipient_email` names its recipient.
export const FieldInputSchema = serde(
  z
    .object({
      id: option(string()),
      recipient_id: option(string()),
      recipient_email: option(string()),
      type: FieldTypeSchema,
      page: i64,
      x: f64Num(),
      y: f64Num(),
      width: f64Num(),
      height: f64Num(),
      required: option(bool()),
      label: option(string()),
      placeholder: option(string()),
      options: serde(z.array(string()), { default: true }),
    })
    .strict(),
  { name: "FieldInput" },
).describe("A field as callers give it; `recipient_id` or `recipient_email` names its recipient.");

export type FieldInput = z.output<typeof FieldInputSchema>;

/// Rust's `str::to_ascii_lowercase`.
export function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}


/// Sets `key` of the JSON object `target`. Keys stay sorted, as serde_json's map keeps them.
export function setKey(target: unknown, key: string, value: JsonValue): void {
  if (!isObject(target)) return;
  target[key] = value as unknown;
  const entries = Object.entries(target).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name] of entries) delete target[name];
  for (const [name, item] of entries) target[name] = item;
}

/// 422 `sign_invalid` naming `field`.
export function invalid(name: string, message: string): OmzError {
  return OmzError.domain(422, "sign_invalid", `${name}: ${message}`, "Fix the value and try again.");
}

function textOf(value: unknown, key: string): string | null {
  const found = asStr(get(value, key));
  return found === undefined || found === "" ? null : found;
}

function textOrEmpty(value: unknown, key: string): string {
  return textOf(value, key) ?? "";
}

/// Rust's `str::parse::<f64>`: no surrounding spaces, no hex, no empty string.
function parseF64(s: string): number | undefined {
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return Number(s);
  const special = /^([+-]?)(inf|infinity|nan)$/i.exec(s);
  if (special === null) return undefined;
  if (special[2]?.toLowerCase() === "nan") return Number.NaN;
  return special[1] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
}

/// A number the engine sends as a number or as a decimal string.
function number(value: unknown, key: string): number {
  const found = get(value, key);
  const n = asF64(found);
  if (n !== undefined) return n;
  if (typeof found === "string") return parseF64(found) ?? 0;
  return 0;
}

function integer(value: unknown, key: string): Int | null {
  return asI64(get(value, key)) ?? null;
}

/// An engine id as the string the contract uses.
export function idText(value: unknown, key: string): string {
  const found = get(value, key);
  if (typeof found === "string") return found;
  return numberText(found) ?? "";
}

/// Whether a sequential signing order has reached a recipient yet.
export type Turn = "Waiting" | "Reached";

/// What a recipient has done, from the engine's three statuses and the document's state.
export function recipientStatus(recipient: unknown, docStatus: DocumentStatus, turn: Turn): RecipientStatus {
  const signing = asStr(get(recipient, "signingStatus")) ?? "";
  const read = asStr(get(recipient, "readStatus")) ?? "";
  const copy = asStr(get(recipient, "role")) === roleEngine("cc");
  if (copy) {
    // The engine marks a copy signed from the start; it gets its copy when the document completes.
    switch (docStatus) {
      case "draft":
        return "draft";
      case "completed":
        return "signed";
      case "pending":
      case "declined":
      case "voided":
        return "waiting";
    }
  }
  if (signing === "REJECTED") return "declined";
  if (signing === "SIGNED") return "signed";
  if (docStatus === "draft") return "draft";
  if (turn === "Waiting") return "waiting";
  if (read === "OPENED") return "viewed";
  return "sent";
}

/// The sort key of a recipient: its signing order (last without one), then its id.
function orderKey(recipient: unknown): [Int, Int] {
  return [integer(recipient, "signingOrder") ?? Number.POSITIVE_INFINITY, integer(recipient, "id") ?? 0];
}

/// The engine's recipients, in signing order, with whether each still waits for an earlier one.
function ordered(doc: unknown, order: SigningOrder): Array<[unknown, Turn]> {
  const sequential = order === "sequential";
  const list = get(doc, "recipients");
  const all: unknown[] = Array.isArray(list) ? list : [];
  const recipients = all.toSorted((a, b) => {
    const [a0, a1] = orderKey(a);
    const [b0, b1] = orderKey(b);
    if (a0 !== b0) return a0 < b0 ? -1 : 1;
    if (a1 !== b1) return a1 < b1 ? -1 : 1;
    return 0;
  });
  let blocked = false;
  return recipients.map((recipient) => {
    const role = roleOf(asStr(get(recipient, "role")) ?? "");
    const done = asStr(get(recipient, "signingStatus")) === "SIGNED";
    const turn: Turn = sequential && blocked ? "Waiting" : "Reached";
    if (sequential && role !== "cc" && !done) blocked = true;
    return [recipient, turn];
  });
}

function meta(doc: unknown): unknown {
  // `get("documentMeta")` is `Some(Null)` for a `null` value, which does not fall back to `templateMeta`.
  const found = get(doc, "documentMeta");
  if (found !== undefined) return found;
  return get(doc, "templateMeta") ?? null;
}

function signingOrder(doc: unknown): SigningOrder {
  return asStr(get(meta(doc), "signingOrder")) === "SEQUENTIAL" ? "sequential" : "parallel";
}

function distributionOf(doc: unknown): Distribution {
  return asStr(get(meta(doc), "distributionMethod")) === "EMAIL" ? "email" : "link";
}

function source(doc: unknown): string {
  switch (asStr(get(doc, "source"))) {
    case "TEMPLATE":
      return "template";
    case "TEMPLATE_DIRECT_LINK":
      return "public_link";
    default:
      return "upload";
  }
}

function statusOf(doc: unknown): DocumentStatus {
  return documentStatusOf(asStr(get(doc, "status")) ?? "");
}

/// Who sent `document`, from its `user` and the person it belongs to.
function senderOf(doc: unknown, owner: Person): Person {
  const user = get(doc, "user");
  if (isObject(user)) {
    return {
      person_id: owner.person_id,
      name: textOf(user, "name") ?? owner.name,
      email: textOf(user, "email") ?? owner.email,
    };
  }
  return { ...owner };
}

/// The signing page of a recipient's `token`.
export function signingUrl(publicUrl: string | null, token: string): string | null {
  if (publicUrl === null || token === "") return null;
  return `${publicUrl.replace(/\/+$/, "")}/sign/${token}`;
}

/// A document in a list.
export function summary(doc: unknown, owner: Person): DocumentSummary {
  const state = statusOf(doc);
  const order = signingOrder(doc);
  const templateId = get(doc, "templateId");
  return {
    id: idText(doc, "id"),
    title: textOrEmpty(doc, "title"),
    status: state,
    sender: senderOf(doc, owner),
    recipients: ordered(doc, order).map(([r, turn]) => ({
      id: idText(r, "id"),
      name: textOrEmpty(r, "name"),
      email: textOrEmpty(r, "email"),
      role: roleOf(asStr(get(r, "role")) ?? ""),
      status: recipientStatus(r, state, turn),
    })),
    signing_order: order,
    distribution: distributionOf(doc),
    source: source(doc),
    template_id: templateId === undefined || templateId === null ? null : idText(doc, "templateId"),
    created_at: textOrEmpty(doc, "createdAt"),
    updated_at: textOrEmpty(doc, "updatedAt"),
    completed_at: textOf(doc, "completedAt"),
  };
}

/// The engine's field, in the contract's words.
export function field(value: unknown): Field {
  const settings = get(value, "fieldMeta") ?? null;
  const values = get(settings, "values");
  const options = Array.isArray(values)
    ? values.flatMap((v) => {
        const choice = asStr(get(v, "value"));
        return choice === undefined ? [] : [choice];
      })
    : [];
  const required = get(settings, "required");
  return {
    id: idText(value, "id"),
    recipient_id: idText(value, "recipientId"),
    type: fieldTypeOf(asStr(get(value, "type")) ?? ""),
    page: integer(value, "page") ?? 1,
    x: f64(number(value, "positionX")),
    y: f64(number(value, "positionY")),
    width: f64(number(value, "width")),
    height: f64(number(value, "height")),
    required: typeof required === "boolean" ? required : true,
    label: textOf(settings, "label"),
    placeholder: textOf(settings, "placeholder"),
    options,
    value: get(value, "inserted") === true ? textOf(value, "customText") : null,
  };
}

function fields(value: unknown): Field[] {
  const list = get(value, "fields");
  return Array.isArray(list) ? list.map((f) => field(f)) : [];
}

/// A whole document.
export function document(value: unknown, owner: Person, publicUrl: string | null): Document {
  const brief = summary(value, owner);
  const state = brief.status;
  const recipients = ordered(value, brief.signing_order).map(([r, turn]): Recipient => {
    const role = roleOf(asStr(get(r, "role")) ?? "");
    const live = state === "pending" || state === "completed";
    return {
      id: idText(r, "id"),
      name: textOrEmpty(r, "name"),
      email: textOrEmpty(r, "email"),
      role,
      order: integer(r, "signingOrder"),
      status: recipientStatus(r, state, turn),
      signing_url: live && roleOpens(role) ? signingUrl(publicUrl, textOrEmpty(r, "token")) : null,
      signed_at: textOf(r, "signedAt"),
      rejection_reason: textOf(r, "rejectionReason"),
    };
  });
  const settings = meta(value);
  return {
    id: brief.id,
    title: brief.title,
    status: state,
    sender: brief.sender,
    recipients,
    fields: fields(value),
    signing_order: brief.signing_order,
    distribution: brief.distribution,
    source: brief.source,
    template_id: brief.template_id,
    created_at: brief.created_at,
    updated_at: brief.updated_at,
    completed_at: brief.completed_at,
    page_count: null,
    subject: textOf(settings, "subject"),
    message: textOf(settings, "message"),
    redirect_url: textOf(settings, "redirectUrl"),
    stored: [],
    shares: [],
  };
}

/// A template's direct link, as a public link.
export function publicLink(value: unknown, publicUrl: string | null): PublicLink | null {
  const link = get(value, "directLink");
  if (!isObject(link)) return null;
  const token = textOf(link, "token");
  if (token === null) return null;
  const enabled = get(link, "enabled");
  return {
    url: `${(publicUrl ?? "").replace(/\/+$/, "")}/d/${token}`,
    enabled: typeof enabled === "boolean" ? enabled : false,
    recipient_id: idText(link, "directTemplateRecipientId"),
  };
}

function templateRecipients(value: unknown): TemplateRecipient[] {
  return ordered(value, "parallel").map(([r]) => ({
    id: idText(r, "id"),
    name: textOrEmpty(r, "name"),
    email: textOrEmpty(r, "email"),
    role: roleOf(asStr(get(r, "role")) ?? ""),
    order: integer(r, "signingOrder"),
  }));
}

export function templateSummary(value: unknown, publicUrl: string | null): TemplateSummary {
  return {
    id: idText(value, "id"),
    title: textOrEmpty(value, "title"),
    recipients: templateRecipients(value),
    public_link: publicLink(value, publicUrl),
    created_at: textOrEmpty(value, "createdAt"),
    updated_at: textOrEmpty(value, "updatedAt"),
  };
}

export function template(value: unknown, publicUrl: string | null): Template {
  const brief = templateSummary(value, publicUrl);
  return {
    id: brief.id,
    title: brief.title,
    recipients: brief.recipients,
    public_link: brief.public_link,
    created_at: brief.created_at,
    updated_at: brief.updated_at,
    fields: fields(value),
    page_count: null,
    signing_order: signingOrder(value),
  };
}

/// One readable line for an audit entry.
function auditSummary(kind: string, who: string, data: unknown): string {
  const name = asStr(get(data, "recipientName"));
  const recipient = (name !== undefined && name !== "" ? name : asStr(get(data, "recipientEmail"))) ?? who;
  switch (kind) {
    case "DOCUMENT_CREATED":
      return `${who} created the document`;
    case "DOCUMENT_SENT":
      return `${who} sent the document`;
    case "DOCUMENT_OPENED":
      return `${recipient} opened the document`;
    case "DOCUMENT_VIEWED":
      return `${recipient} viewed the document`;
    case "DOCUMENT_RECIPIENT_COMPLETED":
      return `${recipient} completed their part`;
    case "DOCUMENT_RECIPIENT_REJECTED":
      return `${recipient} declined`;
    case "DOCUMENT_FIELD_INSERTED":
      return `${recipient} filled a field`;
    case "DOCUMENT_FIELD_UNINSERTED":
      return `${recipient} cleared a field`;
    case "DOCUMENT_COMPLETED":
      return "Everyone signed; the document is complete";
    case "DOCUMENT_DELETED":
    case "DOCUMENT_CANCELLED":
    case "ENVELOPE_CANCELLED":
      return `${who} voided the document`;
    case "DOCUMENT_TITLE_UPDATED":
      return `${who} renamed the document`;
    case "DOCUMENT_META_UPDATED":
      return `${who} changed the settings`;
    case "RECIPIENT_CREATED":
      return `${who} added ${recipient}`;
    case "RECIPIENT_DELETED":
      return `${who} removed ${recipient}`;
    case "RECIPIENT_UPDATED":
      return `${who} changed ${recipient}`;
    case "FIELD_CREATED":
      return `${who} placed a field`;
    case "FIELD_DELETED":
      return `${who} removed a field`;
    case "FIELD_UPDATED":
      return `${who} moved a field`;
    case "EMAIL_SENT":
      return `Email sent to ${recipient}`;
    default: {
      const words = asciiLowercase(kind).replaceAll("_", " ");
      return `${who}: ${words}`;
    }
  }
}

/// The engine's audit log entry, in the contract's words. An entry the engine records with only an account id,
/// such as the document's creation, names `sender`, whose account made it.
export function audit(value: unknown, owner: Person): AuditEntry {
  const kind = textOrEmpty(value, "type");
  const userId = get(value, "userId");
  const byAccount = userId !== undefined && userId !== null;
  let name = textOf(value, "name");
  let email = textOf(value, "email");
  if (name === null && email === null && byAccount) {
    name = owner.name;
    email = owner.email;
  }
  const who = name ?? email ?? "Someone";
  const data = get(value, "data") ?? null;
  return {
    at: textOrEmpty(value, "createdAt"),
    type: kind,
    summary: auditSummary(kind, who, data),
    actor: { name, email },
    ip: textOf(value, "ipAddress"),
    user_agent: textOf(value, "userAgent"),
  };
}

/// The checked shape of recipients before they go to the engine.
export function checkRecipients(recipients: readonly RecipientInput[]): void {
  const seen = new Set<string>();
  recipients.forEach((recipient, index) => {
    const at = `recipients[${index}]`;
    if (recipient.name.trim() === "") throw invalid(`${at}.name`, "is required");
    const email = asciiLowercase(recipient.email.trim());
    const split = email.indexOf("@");
    const plausible = split >= 0 && split > 0 && email.slice(split + 1).includes(".");
    if (!plausible) throw invalid(`${at}.email`, "is not an email address");
    if (seen.has(email)) throw invalid(`${at}.email`, "appears twice");
    seen.add(email);
    if (recipient.order != null && recipient.order < 1) throw invalid(`${at}.order`, "starts at 1");
  });
}

/// The engine's `recipients` for a create call.
export function engineRecipients(recipients: readonly RecipientInput[]): JsonValue[] {
  return recipients.map((recipient, index) => ({
    email: recipient.email.trim(),
    name: recipient.name.trim(),
    role: roleEngine(recipient.role),
    signingOrder: recipient.order ?? index + 1,
  }));
}

function inPage(value: number): boolean {
  return value >= 0 && value <= 100;
}

/// The engine's `fieldMeta` for `input`: whether it is required, its label, placeholder and choices.
function fieldMeta(input: FieldInput): JsonValue {
  const kind = input.type;
  const result: { [key: string]: JsonValue } = { required: input.required ?? true, type: fieldTypeMeta(kind) };
  if (input.label != null && input.label.trim() !== "") setKey(result, "label", input.label);
  if (input.placeholder != null && input.placeholder.trim() !== "") {
    setKey(result, "placeholder", input.placeholder);
  }
  const choices = input.options.map((o) => o.trim()).filter((o) => o !== "");
  switch (kind) {
    case "checkbox":
    case "radio":
      setKey(
        result,
        "values",
        choices.map((value, n) => ({ checked: false, id: n + 1, value })),
      );
      break;
    case "dropdown":
      setKey(
        result,
        "values",
        choices.map((value) => ({ value })),
      );
      break;
    case "signature":
    case "initials":
    case "name":
    case "email":
    case "date":
    case "text":
    case "number":
      break;
  }
  return result;
}

/// The engine's field for `input`, given the recipient id it resolved to.
export function engineField(input: FieldInput, recipient: Int, index: number): JsonValue {
  const at = `fields[${index}]`;
  if (input.page < 1) throw invalid(`${at}.page`, "starts at 1");
  for (const [name, value] of [
    ["x", input.x],
    ["y", input.y],
  ] as const) {
    if (!inPage(value)) throw invalid(`${at}.${name}`, "is a percent of the page, 0 to 100");
  }
  for (const [name, value] of [
    ["width", input.width],
    ["height", input.height],
  ] as const) {
    if (!(value > 0 && value <= 100)) {
      throw invalid(`${at}.${name}`, "is a percent of the page, above 0 up to 100");
    }
  }
  if (input.x + input.width > 100.5 || input.y + input.height > 100.5) {
    throw invalid(at, "reaches past the edge of the page");
  }
  const kind = input.type;
  if (fieldTypeHasOptions(kind) && input.options.every((o) => o.trim() === "")) {
    throw invalid(`${at}.options`, "needs at least one choice");
  }
  return {
    fieldMeta: fieldMeta(input),
    // `json!` of an `f64` writes it as one: `10.0`.
    height: f64(input.height),
    pageNumber: input.page,
    pageX: f64(input.x),
    pageY: f64(input.y),
    recipientId: recipient,
    type: fieldTypeEngine(kind),
    width: f64(input.width),
  };
}
