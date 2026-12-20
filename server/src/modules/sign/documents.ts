// Documents out for signature: upload, recipients, fields, sending, links, reminders, voiding and the audit trail.

import { Hono, type Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  Multipart,
  OmzError,
  type OmzEnv,
  actorOf,
  json,
  jsonBody,
  pathParam,
  queryParams,
  serde,
  sortKeys,
  string,
  u32,
} from "../../core/index.ts";
import {
  type Caller,
  type List,
  type Paging,
  caller,
  pagingNext,
  pagingPage,
  pagingPerPage,
  readUpload,
  routeBodyLimit,
  uploadBodyLimit,
} from "./api.ts";
import { hasSmtp, load, stateBase } from "./engine.ts";
import { forget, shares, stored } from "./files.ts";
import { known, senders } from "./people.ts";
import { changeNew, publish } from "./live.ts";
import { keepWaiting, keptWaiting, waitingGeneration } from "./waiting.ts";
import { mapInOrder } from "../../lib/ordered/index.ts";
import {
  type AuditEntry,
  type Distribution,
  type Document,
  type DocumentStatus,
  type DocumentSummary,
  type FieldInput,
  type Person,
  type Items,
  type RecipientInput,
  type RecipientStatus,
  type Role,
  type SigningOrder,
  type JsonValue,
  DOCUMENT_STATUS_ALL,
  DocumentStatusSchema,
  DistributionSchema,
  FieldInputSchema,
  RecipientInputSchema,
  SigningOrderSchema,
  audit as auditEntry,
  checkRecipients,
  distributionEngine,
  document,
  documentStatusEngine,
  documentStatusOf,
  engineField,
  engineRecipients,
  idText,
  invalid,
  roleEngine,
  roleOpens,
  setKey,
  signingOrderEngine,
  summary,
} from "./model.ts";
import { asArray as valueAsArray, asI64 as valueAsI64, asStr as valueAsStr, asU64 as valueAsU64, get, type Int } from "./value.ts";

type Obj = Record<string, unknown>;

function asStr(value: unknown): string | null {
  return valueAsStr(value) ?? null;
}

function asArray(value: unknown): unknown[] | null {
  return valueAsArray(value) ?? null;
}

function asI64(value: unknown): Int | null {
  return valueAsI64(value) ?? null;
}

function asU64(value: unknown): Int | null {
  return valueAsU64(value) ?? null;
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/** Rust's `str::parse::<i64>`: an optional sign and decimal digits within range, else `null`. */
export function parseI64(text: string): number | null {
  if (!/^[+-]?[0-9]+$/u.test(text)) return null;
  const big = BigInt(text);
  if (big < I64_MIN || big > I64_MAX) return null;
  return Number(big);
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/gu, (c) => c.toLowerCase());
}

/** A JSON object with its keys sorted, as serde_json's `json!` map (no `preserve_order`) writes it. */
function sorted(entries: Record<string, unknown>): Obj {
  return sortKeys(entries);
}

/** The engine's numeric id for the contract's `id`. */
export function number(id: string): number {
  const n = parseI64(id);
  if (n === null || !(n > 0)) throw OmzError.notFound("document");
  return n;
}

/** The engine's document `id`, as the caller sees it. */
export async function fetch(who: Caller, id: Int): Promise<unknown> {
  return who.engine.get<unknown>(`/document/${id}`, []);
}

/** The whole document, with what OMZ keeps beside it. */
export async function whole(app: AppState, who: Caller, id: number): Promise<Document> {
  const value = await fetch(who, id);
  const doc = document(value, who.me(), who.publicUrl);
  doc.stored = await stored(app, id);
  doc.shares = await shares(app, id);
  return doc;
}

function statusOf(value: unknown): DocumentStatus {
  return documentStatusOf(asStr(get(value, "status")) ?? "");
}

function notDraft(): OmzError {
  return OmzError.conflict(
    "sign_not_draft",
    "the document was sent; only a draft changes. Void it and send a new one.",
  );
}

function requireDraft(value: unknown): void {
  if (statusOf(value) !== "draft") throw notDraft();
}

// Query parsing

/** `status`, `q`, `limit` and `cursor`. */
export interface ListQuery {
  /** `draft`, `pending`, `completed`, `declined` or `voided`. */
  status?: DocumentStatus | null;
  /** Words in the title. */
  q?: string | null;
  /** 1 to 100, default 50. */
  limit?: number | null;
  /** The `next_cursor` of the page before. */
  cursor?: string | null;
}

export const ListQuerySchema = serde(
  z.object({
    status: DocumentStatusSchema.describe("`draft`, `pending`, `completed`, `declined` or `voided`.").nullish(),
    q: string().nullish().describe("Words in the title."),
    limit: u32().nullish().describe("1 to 100, default 50."),
    cursor: string().nullish().describe("The `next_cursor` of the page before."),
  }),
  { name: "ListQuery" },
);

function listQueryPaging(query: ListQuery): Paging {
  return { limit: query.limit, cursor: query.cursor, q: query.q };
}

// Bodies

/** `Option<T>` of a serde field: missing or `null` is `null`. */
function opt<T extends z.ZodType>(schema: T) {
  return schema.nullish();
}


/** What `sign.documents_update` changes. */
export interface UpdateBody {
  title?: string | null;
  /** The email subject, for distribution email. */
  subject?: string | null;
  message?: string | null;
  signing_order?: SigningOrder | null;
  distribution?: Distribution | null;
  /** Where recipients land after signing. */
  redirect_url?: string | null;
  /** Email reminders every this many days to recipients who have not signed; 0 turns them off. */
  remind_every_days?: number | null;
}

export const UpdateBodySchema = serde(
  z
    .object({
      title: opt(string()),
      subject: opt(string()).describe("The email subject, for distribution email."),
      message: opt(string()),
      signing_order: opt(SigningOrderSchema),
      distribution: opt(DistributionSchema),
      redirect_url: opt(string()).describe("Where recipients land after signing."),
      remind_every_days: opt(u32()).describe(
        "Email reminders every this many days to recipients who have not signed; 0 turns them off.",
      ),
    })
    .strict(),
  { name: "UpdateBody" },
).describe("What `sign.documents_update` changes.");

/** `UpdateBody::default()`. */
export function updateBodyDefault(): UpdateBody {
  return {
    title: null,
    subject: null,
    message: null,
    signing_order: null,
    distribution: null,
    redirect_url: null,
    remind_every_days: null,
  };
}

/** `{recipients}`. */
export interface RecipientsBody {
  recipients: RecipientInput[];
}

export const RecipientsBodySchema = serde(z.object({ recipients: z.array(RecipientInputSchema) }).strict(), {
  name: "RecipientsBody",
}).describe("`{recipients}`.");

/** `{fields}`. */
export interface FieldsBody {
  fields: FieldInput[];
}

export const FieldsBodySchema = serde(z.object({ fields: z.array(FieldInputSchema) }).strict(), {
  name: "FieldsBody",
}).describe("`{fields}`.");

/** What `sign.documents_send` takes. */
export interface SendBody {
  /** `link` (default): nobody is emailed, you share each signing link. `email`: the engine mails them. */
  distribution?: Distribution | null;
  subject?: string | null;
  message?: string | null;
}

export const SendBodySchema = serde(
  z
    .object({
      distribution: opt(
        DistributionSchema.describe(
          "`link` (default): nobody is emailed, you share each signing link. `email`: the engine mails them.",
        ),
      ),
      subject: opt(string()),
      message: opt(string()),
    })
    .strict(),
  { name: "SendBody" },
).describe("What `sign.documents_send` takes.");

/** One recipient's signing link. */
export interface Link {
  recipient_id: string;
  name: string;
  email: string;
  role: Role;
  status: RecipientStatus;
  url: string;
}

/** A sent document waiting for the signed-in person's signature, with their own signing link. */
export interface Waiting {
  document_id: string;
  title: string;
  sender: Person;
  recipient_id: string;
  role: Role;
  status: RecipientStatus;
  /** The same signing link the recipient's email holds. */
  url: string;
  sent_at: string;
}

/** The rows of `doc` waiting for `email`: a pending document where they are a recipient who has not signed or declined. */
export function waitingIn(doc: Document, email: string): Waiting[] {
  const want = email.trim().toLowerCase();
  if (doc.status !== "pending" || want === "") return [];
  const out: Waiting[] = [];
  for (const r of doc.recipients) {
    if (r.email.trim().toLowerCase() !== want) continue;
    if (!roleOpens(r.role) || r.status === "signed" || r.status === "declined") continue;
    if (r.signing_url === null) continue;
    out.push({
      document_id: doc.id,
      title: doc.title,
      sender: doc.sender,
      recipient_id: r.id,
      role: r.role,
      status: r.status,
      url: r.signing_url,
      sent_at: doc.updated_at,
    });
  }
  return out;
}

/** `{recipient_ids?}`. */
export interface RemindBody {
  /** Default: everyone who has not signed yet. */
  recipient_ids?: string[] | null;
}

export const RemindBodySchema = serde(
  z
    .object({ recipient_ids: opt(z.array(string())).describe("Default: everyone who has not signed yet.") })
    .strict(),
  { name: "RemindBody" },
).describe("`{recipient_ids?}`.");

/** `{reminded}`. */
export interface Reminded {
  reminded: string[];
}

/** `{reason?}`. */
export interface VoidBody {
  reason?: string | null;
}

export const VoidBodySchema = serde(z.object({ reason: opt(string()) }).strict(), { name: "VoidBody" }).describe(
  "`{reason?}`.",
);

// Logic

/**
 * How many of the caller's documents have each status, keyed in sorted order as a `BTreeMap`.
 * The statuses are counted at once; the first status in order that fails gives the error.
 */
export async function counts(who: Caller): Promise<Record<string, Int>> {
  const pages = await mapInOrder(DOCUMENT_STATUS_ALL, DOCUMENT_STATUS_ALL.length, (status) =>
    who.engine.get<unknown>("/document", [
      ["perPage", "1"],
      ["status", documentStatusEngine(status)],
    ]),
  );
  const found = new Map<string, Int>();
  for (const [index, status] of DOCUMENT_STATUS_ALL.entries()) {
    found.set(status, asU64(get(pages[index], "count")) ?? 0);
  }
  const out: Record<string, Int> = {};
  for (const key of [...found.keys()].toSorted()) out[key] = found.get(key) ?? 0;
  return out;
}

/** The engine's `meta` for `body`. */
export function meta(body: UpdateBody): Obj {
  const out: Obj = {};
  if (body.subject != null) setKey(out, "subject", body.subject);
  if (body.message != null) setKey(out, "message", body.message);
  if (body.signing_order != null) setKey(out, "signingOrder", signingOrderEngine(body.signing_order));
  if (body.distribution != null) setKey(out, "distributionMethod", distributionEngine(body.distribution));
  if (body.redirect_url != null) {
    const url = body.redirect_url;
    const fine = url === "" || url.startsWith("https://") || url.startsWith("http://");
    if (!fine) throw invalid("redirect_url", "is an http(s) address");
    setKey(out, "redirectUrl", url);
  }
  if (body.remind_every_days != null) {
    const days = body.remind_every_days;
    setKey(
      out,
      "reminderSettings",
      days === 0
        ? { repeatEvery: { disabled: true }, sendAfter: { disabled: true } }
        : { repeatEvery: { amount: days, unit: "day" }, sendAfter: { amount: days, unit: "day" } },
    );
  }
  return out;
}

/** Which recipients to update, add and remove so the list becomes `wanted`. */
export function planRecipients(
  current: readonly unknown[],
  wanted: readonly RecipientInput[],
): [Obj[], Obj[], number[]] {
  const seen = new Set(current.map((r) => idText(r, "id")));
  const engine = engineRecipients(wanted) as Obj[];
  const updates: Obj[] = [];
  const adds: Obj[] = [];
  const kept = new Set<string>();
  const pairs = Math.min(wanted.length, engine.length);
  for (let index = 0; index < pairs; index += 1) {
    const input = wanted[index] as RecipientInput;
    const value = engine[index] as Obj;
    const id = input.id ?? null;
    if (id !== null && seen.has(id)) {
      kept.add(id);
      setKey(value, "id", parseI64(id) ?? 0);
      updates.push(value);
    } else {
      adds.push(value);
    }
  }
  const removed: number[] = [];
  for (const r of current) {
    const id = idText(r, "id");
    if (kept.has(id)) continue;
    const n = parseI64(id);
    if (n !== null) removed.push(n);
  }
  return [updates, adds, removed];
}

/** Makes the recipients of document or template `id` (`kind` `document` or `template`) the `wanted` ones. */
export async function applyRecipients(
  who: Caller,
  kind: string,
  id: number,
  current: readonly unknown[],
  wanted: readonly RecipientInput[],
): Promise<void> {
  const key = `${kind}Id`;
  const [updates, adds, removed] = planRecipients(current, wanted);
  for (const recipient of removed) {
    await who.engine.call(`/${kind}/recipient/delete`, { recipientId: recipient });
  }
  if (updates.length > 0) {
    await who.engine.call(`/${kind}/recipient/update-many`, sorted({ [key]: id, recipients: updates }));
  }
  if (adds.length > 0) {
    await who.engine.call(`/${kind}/recipient/create-many`, sorted({ [key]: id, recipients: adds }));
  }
}

function recipientsOf(value: unknown): unknown[] {
  return asArray(get(value, "recipients")) ?? [];
}

/** The engine's fields for `inputs`, each recipient found by id or email among `recipients`. */
export function engineFields(recipients: readonly unknown[], inputs: readonly FieldInput[]): unknown[] {
  return inputs.map((input, index) => {
    const found = recipients.find((r) => {
      if (input.recipient_id !== null && input.recipient_id !== undefined && input.recipient_id === idText(r, "id")) {
        return true;
      }
      const email = input.recipient_email;
      if (email === null || email === undefined) return false;
      const address = asStr(get(r, "email"));
      return address !== null && asciiLower(address) === asciiLower(email.trim());
    });
    if (found === undefined) {
      throw invalid(`fields[${index}].recipient_id`, "names no recipient of this document");
    }
    const role = asStr(get(found, "role")) ?? "";
    if (role === roleEngine("cc")) {
      throw invalid(`fields[${index}].recipient_id`, "a cc recipient fills in nothing");
    }
    const recipient = asI64(get(found, "id")) ?? 0;
    return engineField(input, recipient, index);
  });
}

/** Makes the fields of document or template `id` the `wanted` ones. */
export async function applyFields(
  who: Caller,
  kind: string,
  id: number,
  current: unknown,
  wanted: readonly FieldInput[],
): Promise<void> {
  const fields = engineFields(recipientsOf(current), wanted);
  const old: Int[] = [];
  for (const f of asArray(get(current, "fields")) ?? []) {
    const n = asI64(get(f, "id"));
    if (n !== null) old.push(n);
  }
  for (const field of old) {
    await who.engine.call(`/${kind}/field/delete`, { fieldId: field });
  }
  if (fields.length > 0) {
    await who.engine.call(`/${kind}/field/create-many`, sorted({ [`${kind}Id`]: id, fields }));
  }
}

/** Why `doc` cannot go out yet, if it cannot. */
export function unsendable(doc: Document): string | null {
  if (doc.recipients.length === 0) return "add at least one recipient";
  const missing = doc.recipients
    .filter((r) => r.role === "signer")
    .filter((r) => !doc.fields.some((f) => f.recipient_id === r.id))
    .map((r) => r.name);
  return missing.length > 0 ? `place at least one field for ${missing.join(", ")}` : null;
}

function notPending(): OmzError {
  return OmzError.conflict("sign_not_pending", "the document is not out for signature");
}

// Handlers

async function list(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const query = queryParams(c, ListQuerySchema) as ListQuery;
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  const paging = listQueryPaging(query);
  const params: Array<[string, string]> = [
    ["page", String(pagingPage(paging))],
    ["perPage", String(pagingPerPage(paging))],
    ["orderByColumn", "createdAt"],
    ["orderByDirection", "desc"],
  ];
  if (query.status != null) params.push(["status", documentStatusEngine(query.status)]);
  const q = paging.q ?? null;
  if (q !== null && q.trim() !== "") params.push(["query", q.trim()]);
  const page = await who.engine.get<unknown>("/document", params);
  const docs = asArray(get(page, "data"));
  const items: DocumentSummary[] = docs === null ? [] : docs.map((doc) => summary(doc, who.me()));
  const total = asU64(get(page, "totalPages")) ?? 1;
  const body: Items<DocumentSummary> = { items, next_cursor: pagingNext(paging, total) };
  return json(c, body, 200);
}

async function create(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  // The `Multipart` extractor rejects a request that is no multipart form before the handler runs.
  const form = Multipart.from(c);
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const upload = await readUpload(form, routeBodyLimit(c));
  const payload = {
    meta: { distributionMethod: "NONE", signingOrder: "PARALLEL" },
    title: upload.title,
  };
  const created = await who.engine.upload<unknown>("/document/create", payload, upload.file_name, upload.pdf);
  const id = number(idText(created, "id"));
  const doc = await whole(app, who, id);
  publish(changeNew("document.created", id, who));
  return json(c, doc, 201);
}

async function show(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  return json(c, await whole(app, who, number(id)), 200);
}

async function update(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, UpdateBodySchema)) as UpdateBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  requireDraft(await fetch(who, id));
  const request: Obj = { documentId: id, meta: meta(body) as JsonValue };
  if (body.title != null) {
    if (body.title.trim() === "") throw invalid("title", "is required");
    setKey(request, "data", { title: body.title.trim() });
  }
  await who.engine.call("/document/update", request);
  publish(changeNew("document.updated", id, who));
  return json(c, await whole(app, who, id), 200);
}

async function remove(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  if (statusOf(await fetch(who, id)) === "pending") {
    throw OmzError.conflict("sign_not_draft", "the document is out for signature; void it first");
  }
  await who.engine.call("/document/delete", { documentId: id });
  await forget(app, id);
  publish(changeNew("document.deleted", id, who));
  return c.body(null, 204);
}

async function setRecipients(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, RecipientsBodySchema)) as RecipientsBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  checkRecipients(body.recipients);
  const current = await fetch(who, id);
  requireDraft(current);
  await applyRecipients(who, "document", id, recipientsOf(current), body.recipients);
  publish(changeNew("document.updated", id, who));
  return json(c, await whole(app, who, id), 200);
}

async function setFields(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, FieldsBodySchema)) as FieldsBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  const current = await fetch(who, id);
  requireDraft(current);
  await applyFields(who, "document", id, current, body.fields);
  publish(changeNew("document.updated", id, who));
  return json(c, await whole(app, who, id), 200);
}

async function send(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, SendBodySchema)) as SendBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  const draft = await whole(app, who, id);
  if (draft.status !== "draft") throw notDraft();
  const reason = unsendable(draft);
  if (reason !== null) {
    throw OmzError.conflict("sign_not_ready_to_send", `the document is not ready to send: ${reason}`);
  }
  const distribution: Distribution = body.distribution ?? "link";
  if (distribution === "email" && !(await hasSmtp(app))) {
    throw invalid("distribution", "email needs an SMTP server; share the links instead");
  }
  const sendMeta: Obj = { distributionMethod: distributionEngine(distribution) };
  if (body.subject != null) setKey(sendMeta, "subject", body.subject);
  if (body.message != null) setKey(sendMeta, "message", body.message);
  await who.engine.call("/document/distribute", { documentId: id, meta: sendMeta });
  publish(changeNew("document.sent", id, who));
  return json(c, await whole(app, who, id), 200);
}

async function links(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  const doc = document(await fetch(who, number(raw)), who.me(), who.publicUrl);
  const items: Link[] = [];
  for (const r of doc.recipients) {
    if (r.signing_url === null) continue;
    items.push({
      recipient_id: r.id,
      name: r.name,
      email: r.email,
      role: r.role,
      status: r.status,
      url: r.signing_url,
    });
  }
  const out: List<Link> = { items };
  return json(c, out, 200);
}

async function remind(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, RemindBodySchema)) as RemindBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  const doc = document(await fetch(who, id), who.me(), who.publicUrl);
  if (doc.status !== "pending") throw notPending();
  if (doc.distribution === "link") {
    throw OmzError.conflict(
      "sign_link_only",
      "this document goes out by link; share the link again (sign.documents_links)",
    );
  }
  const ids = body.recipient_ids;
  const wanted = doc.recipients
    .filter((r) => roleOpens(r.role) && r.status !== "signed" && r.status !== "declined")
    .filter((r) => ids == null || ids.includes(r.id))
    .map((r) => r.id);
  const numbers: number[] = [];
  for (const w of wanted) {
    const n = parseI64(w);
    if (n !== null) numbers.push(n);
  }
  if (numbers.length > 0) {
    await who.engine.call("/document/redistribute", { documentId: id, recipients: numbers });
  }
  const out: Reminded = { reminded: wanted };
  return json(c, out, 200);
}

async function voidDocument(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = (await jsonBody(c, VoidBodySchema)) as VoidBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const id = number(raw);
  const value = await fetch(who, id);
  if (statusOf(value) !== "pending") throw notPending();
  const envelope = idText(value, "envelopeId");
  const request: Obj = { envelopeId: envelope };
  if (body.reason != null && body.reason.trim() !== "") setKey(request, "reason", body.reason.trim());
  await who.engine.call("/envelope/cancel", request);
  publish(changeNew("document.voided", id, who));
  return json(c, await whole(app, who, id), 200);
}

async function auditTrail(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  const value = await fetch(who, number(raw));
  const envelope = idText(value, "envelopeId");
  const page = await who.engine.get<unknown>(`/envelope/${envelope}/audit-log`, [
    ["perPage", "100"],
    ["orderByColumn", "createdAt"],
    ["orderByDirection", "asc"],
  ]);
  const entries = asArray(get(page, "data"));
  const items: AuditEntry[] = entries === null ? [] : entries.map((entry) => auditEntry(entry, who.me()));
  const out: List<AuditEntry> = { items };
  return json(c, out, 200);
}

const WAITING_PAGES = 20;
/** How many senders' documents are read at once. */
const WAITING_SENDERS_AT_ONCE = 8;

/** The rows of `person`'s pending documents that wait for `email`, read page by page and document by document. */
async function waitingFrom(
  app: AppState,
  person: string,
  base: string,
  signal: AbortSignal,
  email: string,
  publicUrl: string | null,
): Promise<Waiting[]> {
  const want = email.trim().toLowerCase();
  const items: Waiting[] = [];
  const account = await known(app, person);
  if (account === null) return items;
  const engine = account.client(app, base, signal);
  for (let page = 1; page <= WAITING_PAGES; page += 1) {
    const found = await engine.get<unknown>("/document", [
      ["page", String(page)],
      ["perPage", "100"],
      ["orderByColumn", "createdAt"],
      ["orderByDirection", "desc"],
      ["status", documentStatusEngine("pending")],
    ]);
    for (const value of asArray(get(found, "data")) ?? []) {
      const brief = summary(value, account.person);
      if (!brief.recipients.some((r) => r.email.trim().toLowerCase() === want)) continue;
      const full = document(await engine.get<unknown>(`/document/${brief.id}`, []), account.person, publicUrl);
      items.push(...waitingIn(full, email));
    }
    const total = asU64(get(found, "totalPages")) ?? 1;
    if (page >= Number(total)) break;
  }
  return items;
}

/**
 * Pending documents of every sender, read with each sender's own account, that wait for the caller to sign.
 * Senders are read at once, at most 8 at a time.
 * Their rows join in sender order, so the answer and any error match reading them one after another.
 * The answer is kept for 30 s, until a document changes.
 */
async function waitingList(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const signal = c.req.raw.signal;
  const who = await caller(app, actor, "Read", signal);
  const email = who.me().email;
  const want = email.trim().toLowerCase();
  const base = stateBase(await load(app));
  const items: Waiting[] = [];
  if (base === null || base === undefined || want === "") return json(c, { items } satisfies List<Waiting>, 200);
  const key = JSON.stringify([base, who.publicUrl, email]);
  const at = performance.now();
  const since = waitingGeneration();
  const kept = keptWaiting(who.person, key, at);
  if (kept !== null) return json(c, { items: kept } satisfies List<Waiting>, 200);
  const people = await senders(app);
  const found = await mapInOrder(people, WAITING_SENDERS_AT_ONCE, (person) =>
    waitingFrom(app, person, base, signal, email, who.publicUrl),
  );
  for (const rows of found) items.push(...rows);
  items.sort((a, b) => b.sent_at.localeCompare(a.sent_at));
  keepWaiting(who.person, key, since, items, at);
  const out: List<Waiting> = { items };
  return json(c, out, 200);
}

export function routes(state: AppState): Hono<OmzEnv> {
  return new Hono<OmzEnv>()
    .get("/api/v1/sign/waiting", (c) => waitingList(state, c))
    .get("/api/v1/sign/documents", (c) => list(state, c))
    .post("/api/v1/sign/documents", uploadBodyLimit, (c) => create(state, c))
    .get("/api/v1/sign/documents/:id", (c) => show(state, c))
    .patch("/api/v1/sign/documents/:id", (c) => update(state, c))
    .delete("/api/v1/sign/documents/:id", (c) => remove(state, c))
    .put("/api/v1/sign/documents/:id/recipients", (c) => setRecipients(state, c))
    .put("/api/v1/sign/documents/:id/fields", (c) => setFields(state, c))
    .post("/api/v1/sign/documents/:id/send", (c) => send(state, c))
    .get("/api/v1/sign/documents/:id/links", (c) => links(state, c))
    .post("/api/v1/sign/documents/:id/remind", (c) => remind(state, c))
    .post("/api/v1/sign/documents/:id/void", (c) => voidDocument(state, c))
    .get("/api/v1/sign/documents/:id/audit", (c) => auditTrail(state, c));
}
