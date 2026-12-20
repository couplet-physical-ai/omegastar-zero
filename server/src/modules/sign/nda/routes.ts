// NDA and MNDA in one click: the wording an admin edits, a preview, the NDA settings and sending.
//
// - An admin (sign:admin) edits the one-way NDA and the mutual MNDA as HTML with fill-in fields. The admin resets
//   either to the starter that ships with OMZ, deletes it or creates it again.
// - Anyone who may send documents in Sign (sign:write) sends one. OMZ fills the fields, renders the PDF
//   (`pdf.ts`) and creates the document in the engine as the sender. It adds the signers and their fields where
//   the signature block landed, and sends it. OMZ keeps a frozen copy of what was sent (`omz.sign_nda_sent`).
// - Counterparty details are personal data: nothing here logs them.

import { createHash } from "node:crypto";

import { type Context, Hono } from "hono";
import { z } from "zod";

import { type AppState, OmzError, type OmzEnv, actorOf, audit, json, jsonBody, pathParam, queryParams, serde, sortKeys, string } from "../../../core/index.ts";
import { caller } from "../api.ts";
import { applyFields, fetch, number, whole } from "../documents.ts";
import { hasSmtp } from "../engine.ts";
import { changeNew, publish } from "../live.ts";
import {
  type Distribution,
  type Document,
  type FieldInput,
  type RecipientInput,
  DistributionSchema,
  distributionEngine,
  engineRecipients,
  idText,
  invalid,
} from "../model.ts";
import { ADMIN, READ } from "../perms.ts";
import { type Block, FIELDS, type FieldKey, canonical, fieldsUsed, fill, readHtml } from "./body.ts";
import { type Party, type Placed, type SignerField, partyHeadings, render } from "./pdf.ts";
import { type Manifest, type NdaKind, KINDS, attributionRuns, isKind, starterById, starterOf } from "./starters.ts";
import * as store from "./store.ts";

// Shapes

/** A starter's provenance, as the app and agents see it. */
export interface NdaStarter {
  id: string;
  title: string;
  work: string;
  license: string;
  license_url: string;
  attribution: string;
  source_url: string;
  files: { name: string; role: string; url: string; sha256: string }[];
}

/** An NDA or MNDA document. */
export interface NdaDocument {
  kind: NdaKind;
  title: string;
  /** The wording as HTML; each fill-in field is `<span data-field="key">`. */
  html: string;
  /** The fill-in fields the wording uses. */
  fields: FieldKey[];
  /** The starter the wording came from, or null for an admin's own wording. */
  starter: NdaStarter | null;
  /** Whether the wording differs from its starter. */
  modified: boolean;
  version: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface NdaField {
  key: FieldKey;
  label: string;
}

export interface NdaList {
  items: NdaDocument[];
  /** Every fill-in field the wording may use. */
  fields: NdaField[];
}

/** What an admin set for sending NDAs, and what applies. */
export interface NdaSettingsOut {
  company: string | null;
  signer_name: string | null;
  signer_email: string | null;
  /** The workspace name, used as our company when `company` is unset. */
  company_default: string | null;
}

/** Where a signer's field lands, page from 1 and the rest in percent of the page. */
export interface NdaPlaced {
  /** `us` or `counterparty`. */
  party: string;
  type: SignerField;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NdaPreview {
  pdf_base64: string;
  pages: number;
  fields: NdaPlaced[];
}

/** The frozen copy of a sent NDA: the wording and values exactly as sent. */
export interface NdaSent {
  document_id: string;
  kind: NdaKind;
  title: string;
  html: string;
  values: Record<FieldKey, string>;
  starter: string | null;
  modified: boolean;
  version: number;
  pages: number;
  pdf_sha256: string;
  sent_by: string;
  sent_at: string;
}

export interface NdaSendResult {
  document: Document;
  sent: NdaSent;
}

// Requests

const opt = <T extends z.ZodType>(schema: T) => schema.nullish();

export const NdaKindSchema = serde(z.enum(["nda", "mnda"]), { name: "NdaKind" }).describe(
  "`nda`: one-way, only the counterparty signs. `mnda`: mutual, both parties sign.",
);

const ValuesSchema = z
  .object({
    counterparty_name: opt(string()),
    counterparty_company: opt(string()),
    counterparty_email: opt(string()),
    effective_date: opt(string()),
    our_signer: opt(string()),
    our_company: opt(string()),
  })
  .strict();

export const NdaCreateBodySchema = serde(
  z
    .object({
      kind: NdaKindSchema,
      title: opt(string()).describe("The title; the starter's title when left out."),
      html: opt(string()).describe("Your own wording as HTML; the starter that ships with OMZ when left out."),
    })
    .strict(),
  { name: "NdaCreateBody" },
).describe("A new NDA or MNDA document, from the starter or with your own wording.");

export type NdaCreateBody = z.output<typeof NdaCreateBodySchema>;

export const NdaUpdateBodySchema = serde(
  z
    .object({
      title: opt(string()),
      html: opt(string()).describe("The wording as HTML, fill-in fields as `<span data-field=\"key\"></span>`."),
    })
    .strict(),
  { name: "NdaUpdateBody" },
).describe("What `sign.nda_update` changes.");

export type NdaUpdateBody = z.output<typeof NdaUpdateBodySchema>;

export const NdaPreviewBodySchema = serde(
  z
    .object({
      title: opt(string()),
      html: opt(string()).describe("Wording to preview instead of the saved wording (unsaved edits)."),
      values: opt(ValuesSchema).describe("Field values; sample values fill the rest."),
    })
    .strict(),
  { name: "NdaPreviewBody" },
).describe("What to preview: the saved wording, or `html`, filled with `values` and sample values.");

export type NdaPreviewBody = z.output<typeof NdaPreviewBodySchema>;

export const NdaPreviewQuerySchema = serde(
  z.object({
    encoding: opt(z.enum(["pdf", "base64"])).describe("`pdf` (default) answers the PDF; `base64` answers JSON."),
  }),
  { name: "NdaPreviewQuery" },
);

export const NdaSendBodySchema = serde(
  z
    .object({
      counterparty_name: string(),
      counterparty_email: string(),
      counterparty_company: string(),
      effective_date: opt(string()).describe("As printed; today's date when left out."),
      distribution: opt(DistributionSchema).describe("`email` when the server can send email, else `link`."),
      subject: opt(string()),
      message: opt(string()),
    })
    .strict(),
  { name: "NdaSendBody" },
).describe("Who the NDA goes to.");

export type NdaSendBody = z.output<typeof NdaSendBodySchema>;

export const NdaSettingsBodySchema = serde(
  z
    .object({
      company: opt(string()).describe("Our company on every NDA; the workspace name when unset."),
      signer_name: opt(string()).describe("Who signs for us; the person sending when unset."),
      signer_email: opt(string()),
    })
    .strict(),
  { name: "NdaSettingsBody" },
).describe("What an admin sets for sending NDAs.");

export type NdaSettingsBody = z.output<typeof NdaSettingsBodySchema>;

// Helpers

const KIND_NAME: Record<NdaKind, string> = { nda: "NDA", mnda: "MNDA" };

function kindParam(c: Context<OmzEnv>): NdaKind {
  const raw = pathParam(c, "kind");
  if (!isKind(raw)) throw OmzError.notFound("NDA kind");
  return raw;
}

function starterInfo(manifest: Manifest): NdaStarter {
  return {
    id: manifest.id,
    title: manifest.title,
    work: manifest.work,
    license: manifest.license,
    license_url: manifest.license_url,
    attribution: manifest.attribution,
    source_url: manifest.source_url,
    files: manifest.files.map((f) => ({ name: f.name, role: f.role, url: f.url, sha256: f.sha256 })),
  };
}

/** Whether `html` differs from the starter `id` it came from. */
function isModified(starter: string | null, html: string): boolean {
  const found = starterById(starter);
  return found !== null && found.html !== html;
}

function view(row: store.NdaRow): NdaDocument {
  const found = starterById(row.starter);
  return {
    kind: row.kind,
    title: row.title,
    html: row.html,
    fields: fieldsUsed(readHtml(row.html)),
    starter: found === null ? null : starterInfo(found.manifest),
    modified: isModified(row.starter, row.html),
    version: row.version,
    updated_by: row.updated_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function title(raw: string | null | undefined, fallback: string): string {
  const text = (raw ?? "").trim();
  if (raw != null && text === "") throw invalid("title", "is required");
  if ([...text].length > 200) throw invalid("title", "is at most 200 characters");
  return text === "" ? fallback : text;
}

function wording(raw: string): string {
  const html = canonical(raw);
  if (html === "") throw invalid("html", "is empty");
  return html;
}

/** A plain one-line value: trimmed, at most `max` characters, no control characters. */
function line(name: string, raw: string | null | undefined, max: number): string {
  const text = (raw ?? "").replace(/\s+/gu, " ").trim();
  if (text === "") throw invalid(name, "is required");
  if ([...text].length > max) throw invalid(name, `is at most ${max} characters`);
  return text;
}

/** An email address as the engine takes one. */
function email(name: string, raw: string | null | undefined): string {
  const text = line(name, raw, 254);
  if (!z.email().safeParse(text).success) throw invalid(name, "is not an email address");
  return text;
}

const DATE = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** Today, as the NDA prints it. */
export function today(now: Date = new Date()): string {
  return DATE.format(now);
}

/** Where a person fixes a send refused for want of our company (the app shows the same line). */
export const NO_COMPANY_FIX = "Set your company name in Sign > NDAs > Our company first.";

/** Who signs for us and our company, from the NDA settings, the workspace name and the sender. */
async function ourSide(app: AppState, sender: { name: string; email: string } | null): Promise<{
  company: string | null;
  signer: { name: string; email: string } | null;
}> {
  const pool = app.db().sql;
  const cfg = await store.readSettings(pool);
  const company = cfg.company ?? (await store.workspaceName(pool));
  const signer =
    cfg.signer_name !== null && cfg.signer_email !== null ? { name: cfg.signer_name, email: cfg.signer_email } : sender;
  return { company, signer };
}

/** The signature block's columns: for the MNDA us then the counterparty, for the NDA the counterparty alone. */
function parties(kind: NdaKind, ours: string, theirs: string): Party[] {
  const headings = partyHeadings(kind);
  return kind === "mnda"
    ? [
        { heading: headings[0] ?? "PARTY 1", company: ours },
        { heading: headings[1] ?? "PARTY 2", company: theirs },
      ]
    : [{ heading: headings[0] ?? "RECIPIENT", company: theirs }];
}

function partyName(kind: NdaKind, party: number): string {
  return kind === "mnda" && party === 0 ? "us" : "counterparty";
}

/** The wording ready to render: fields filled, and a signature block at the end if it has none. */
function filled(html: string, values: Record<FieldKey, string>): Block[] {
  const blocks = fill(readHtml(html), values);
  if (!blocks.some((b) => b.kind === "signatures")) blocks.push({ kind: "signatures" });
  return blocks;
}

async function renderNda(kind: NdaKind, docTitle: string, html: string, starter: string | null, values: Record<FieldKey, string>) {
  const found = starterById(starter);
  return render({
    title: docTitle,
    kind,
    blocks: filled(html, values),
    parties: parties(kind, values.our_company, values.counterparty_company),
    footer: found === null ? null : attributionRuns(found.manifest, found.html !== html),
  });
}

function placed(kind: NdaKind, fields: readonly Placed[]): NdaPlaced[] {
  return fields.map((f) => ({ party: partyName(kind, f.party), type: f.field, page: f.page, x: f.x, y: f.y, width: f.width, height: f.height }));
}

const SAMPLE: Record<FieldKey, string> = {
  counterparty_name: "Jordan Example",
  counterparty_company: "Example Corp",
  counterparty_email: "jordan@example.com",
  effective_date: "",
  our_signer: "Your signer",
  our_company: "Your company",
};

// Handlers

async function list(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  actorOf(c).require(READ);
  const rows = await store.list(app.db().sql);
  const body: NdaList = { items: rows.map(view), fields: FIELDS.map((f) => ({ key: f.key, label: f.label })) };
  return json(c, body, 200);
}

async function show(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  actorOf(c).require(READ);
  const kind = kindParam(c);
  return json(c, view(await store.get(app.db().sql, kind)), 200);
}

async function create(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = (await jsonBody(c, NdaCreateBodySchema)) as NdaCreateBody;
  const kind = body.kind as NdaKind;
  const starter = starterOf(kind);
  const own = body.html != null;
  const html = own ? wording(body.html as string) : starter.html;
  const name = title(body.title, own ? KIND_NAME[kind] : starter.manifest.title);
  const row = await app.db().transaction(async (tx) => {
    const made = await store.create(tx, kind, name, html, own ? null : starter.manifest.id, actor.person() ?? null);
    await audit.record(tx, actor, "sign.nda.create", `sign.nda:${kind}`, { starter: !own });
    return made;
  });
  return json(c, view(row), 201);
}

async function update(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const kind = kindParam(c);
  const body = (await jsonBody(c, NdaUpdateBodySchema)) as NdaUpdateBody;
  const row = await app.db().transaction(async (tx) => {
    const current = await store.get(tx, kind);
    const next = {
      title: title(body.title, current.title),
      html: body.html == null ? current.html : wording(body.html),
      starter: current.starter,
    };
    const saved = await store.update(tx, kind, next, actor.person() ?? null);
    await audit.record(tx, actor, "sign.nda.update", `sign.nda:${kind}`, { version: saved.version });
    return saved;
  });
  return json(c, view(row), 200);
}

async function remove(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const kind = kindParam(c);
  await app.db().transaction(async (tx) => {
    if (!(await store.remove(tx, kind))) throw store.missing(kind);
    await audit.record(tx, actor, "sign.nda.delete", `sign.nda:${kind}`, {});
  });
  return c.body(null, 204);
}

async function reset(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const kind = kindParam(c);
  const starter = starterOf(kind);
  const row = await app.db().transaction(async (tx) => {
    const found = await store.find(tx, kind);
    const next = { title: starter.manifest.title, html: starter.html, starter: starter.manifest.id };
    const saved =
      found === null
        ? await store.create(tx, kind, next.title, next.html, next.starter, actor.person() ?? null)
        : await store.update(tx, kind, next, actor.person() ?? null);
    await audit.record(tx, actor, "sign.nda.reset", `sign.nda:${kind}`, { starter: starter.manifest.id });
    return saved;
  });
  return json(c, view(row), 200);
}

async function preview(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const kind = kindParam(c);
  const query = queryParams(c, NdaPreviewQuerySchema) as { encoding?: "pdf" | "base64" | null };
  const body = (await jsonBody(c, NdaPreviewBodySchema)) as NdaPreviewBody;
  const pool = app.db().sql;
  const saved = await store.find(pool, kind);
  const html = body.html != null ? wording(body.html) : saved?.html;
  if (html === undefined) throw store.missing(kind);
  // Unsaved wording keeps the starter of the saved document, so the preview shows the attribution it will carry.
  const starter = saved?.starter ?? (body.html != null && starterOf(kind).html === html ? starterOf(kind).manifest.id : null);
  const docTitle = title(body.title, saved?.title ?? KIND_NAME[kind]);
  const person = actor.person();
  const me = person === undefined || person === null ? null : await senderOf(app, person);
  const ours = await ourSide(app, me);
  const given = (body.values ?? {}) as Partial<Record<FieldKey, string | null>>;
  const values = { ...SAMPLE, effective_date: today() } as Record<FieldKey, string>;
  if (ours.company !== null) values.our_company = ours.company;
  if (ours.signer !== null) values.our_signer = ours.signer.name;
  for (const field of FIELDS) {
    const value = given[field.key];
    if (typeof value === "string" && value.trim() !== "") values[field.key] = value.replace(/\s+/gu, " ").trim().slice(0, 300);
  }
  const rendered = await renderNda(kind, docTitle, html, starter, values);
  if (query.encoding === "base64") {
    const out: NdaPreview = {
      pdf_base64: Buffer.from(rendered.pdf).toString("base64"),
      pages: rendered.pages,
      fields: placed(kind, rendered.fields),
    };
    return json(c, out, 200);
  }
  return new Response(rendered.pdf as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="${kind}-preview.pdf"`,
      "cache-control": "no-store",
    },
  });
}

/** The name and email OMZ knows for `person`, for the preview's our signer. */
async function senderOf(app: AppState, person: string): Promise<{ name: string; email: string } | null> {
  try {
    const rows = (await app
      .db()
      .sql.unsafe("SELECT name, email FROM omz.people WHERE id = $1", [person])) as unknown as { name: string; email: string }[];
    const row = rows[0];
    return row === undefined ? null : { name: row.name, email: row.email };
  } catch {
    return null;
  }
}

function clean(name: string, raw: string | null | undefined, max: number): string | null {
  return raw == null || raw.trim() === "" ? null : line(name, raw, max);
}

function settingsOut(cfg: store.NdaSettings, fallback: string | null): NdaSettingsOut {
  return { company: cfg.company, signer_name: cfg.signer_name, signer_email: cfg.signer_email, company_default: fallback };
}

async function settingsGet(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  actorOf(c).require(READ);
  const pool = app.db().sql;
  return json(c, settingsOut(await store.readSettings(pool), await store.workspaceName(pool)), 200);
}

async function settingsSet(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  const body = (await jsonBody(c, NdaSettingsBodySchema)) as NdaSettingsBody;
  const next: store.NdaSettings = {
    company: clean("company", body.company, 200),
    signer_name: clean("signer_name", body.signer_name, 200),
    signer_email: body.signer_email == null || body.signer_email.trim() === "" ? null : email("signer_email", body.signer_email),
  };
  if ((next.signer_name === null) !== (next.signer_email === null)) {
    throw invalid(next.signer_name === null ? "signer_name" : "signer_email", "our signer needs both a name and an email");
  }
  const pool = app.db().sql;
  await app.db().transaction(async (tx) => {
    await store.writeSettings(tx, next);
    await audit.record(tx, actor, "sign.nda.settings", "sign.nda", { company: next.company !== null, signer: next.signer_name !== null });
  });
  return json(c, settingsOut(next, await store.workspaceName(pool)), 200);
}

function sentOut(row: store.SentRow): NdaSent {
  return {
    document_id: String(row.document_id),
    kind: row.kind,
    title: row.title,
    html: row.html,
    values: row.field_values,
    starter: row.starter,
    modified: row.modified,
    version: row.version,
    pages: row.pages,
    pdf_sha256: row.pdf_sha256,
    sent_by: row.sent_by,
    sent_at: row.sent_at,
  };
}

/** The engine's field types for each signer field. */
function fieldInput(field: Placed, recipient: string): FieldInput {
  const type = field.field === "title" ? "text" : field.field;
  return {
    id: null,
    recipient_id: null,
    recipient_email: recipient,
    type,
    page: BigInt(field.page),
    x: field.x,
    y: field.y,
    width: field.width,
    height: field.height,
    required: field.field === "title" ? false : null,
    label: field.field === "title" ? "Title" : null,
    placeholder: null,
    options: [],
  } as FieldInput;
}

async function send(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const kind = kindParam(c);
  const body = (await jsonBody(c, NdaSendBodySchema)) as NdaSendBody;
  const who = await caller(app, actor, "Write", c.req.raw.signal);
  const counterparty = {
    name: line("counterparty_name", body.counterparty_name, 200),
    email: email("counterparty_email", body.counterparty_email),
    company: line("counterparty_company", body.counterparty_company, 200),
  };
  const effective = body.effective_date == null || body.effective_date.trim() === "" ? today() : line("effective_date", body.effective_date, 100);
  const pool = app.db().sql;
  const doc = await store.get(pool, kind);
  const me = who.me();
  const ours = await ourSide(app, { name: me.name, email: me.email });
  if (ours.company === null) {
    throw OmzError.domain(
      409,
      "sign_nda_no_company",
      `our company is not set. ${NO_COMPANY_FIX}`,
      "Only an admin can set it. The workspace name is used when there is one.",
    );
  }
  const signer = ours.signer ?? { name: me.name, email: me.email };
  const values: Record<FieldKey, string> = {
    counterparty_name: counterparty.name,
    counterparty_company: counterparty.company,
    counterparty_email: counterparty.email,
    effective_date: effective,
    our_signer: signer.name,
    our_company: ours.company,
  };
  const distribution: Distribution = body.distribution ?? ((await hasSmtp(app)) ? "email" : "link");
  if (distribution === "email" && !(await hasSmtp(app))) {
    throw invalid("distribution", "email needs an SMTP server; share the links instead");
  }
  const docTitle = `${doc.title}: ${counterparty.company}`.slice(0, 250);
  const rendered = await renderNda(kind, docTitle, doc.html, doc.starter, values);
  const sha256 = createHash("sha256").update(rendered.pdf).digest("hex");

  // The engine's own calls, as `sign.documents_create`, `sign.recipients_set`, `sign.fields_set`
  // and `sign.documents_send` make them.
  const payload = { meta: { distributionMethod: "NONE", signingOrder: "PARALLEL" }, title: docTitle };
  const created = await who.engine.upload<unknown>("/document/create", payload, `${kind}.pdf`, rendered.pdf);
  const id = number(idText(created, "id"));
  const frozen: Omit<store.SentRow, "sent_at"> = {
    document_id: id,
    kind,
    title: docTitle,
    html: doc.html,
    field_values: values,
    starter: doc.starter,
    modified: isModified(doc.starter, doc.html),
    version: doc.version,
    pages: rendered.pages,
    pdf_sha256: sha256,
    sent_by: who.person,
  };
  try {
    const recipients: RecipientInput[] = [];
    const emails: string[] = [];
    if (kind === "mnda") {
      recipients.push({ id: null, name: signer.name, email: signer.email, role: "signer", order: null });
      emails.push(signer.email);
    }
    recipients.push({ id: null, name: counterparty.name, email: counterparty.email, role: "signer", order: null });
    emails.push(counterparty.email);
    await who.engine.call(
      "/document/recipient/create-many",
      sortKeys({ documentId: id, recipients: engineRecipients(recipients) }),
    );
    const current = await fetch(who, id);
    const fields = rendered.fields.map((f) => fieldInput(f, emails[f.party] ?? counterparty.email));
    await applyFields(who, "document", id, current, fields);
    // The frozen copy is kept before the document goes out, so a sent NDA always has one.
    await store.saveSent(pool, frozen);
    const sendMeta: Record<string, unknown> = { distributionMethod: distributionEngine(distribution) };
    if (body.subject != null && body.subject.trim() !== "") sendMeta["subject"] = body.subject.trim();
    if (body.message != null && body.message.trim() !== "") sendMeta["message"] = body.message;
    try {
      await who.engine.call("/document/distribute", { documentId: id, meta: sortKeys(sendMeta) });
    } catch (error) {
      await store.forgetSent(pool, id);
      throw error;
    }
  } catch (error) {
    // The draft made for this click goes again, so a failed click leaves nothing behind in Sign.
    await who.engine.call("/document/delete", { documentId: id }).catch(() => undefined);
    throw error;
  }
  // Recorded once the engine has sent it, so a refused send leaves no record of a send.
  await audit.record(pool, actor, "sign.nda.send", `sign.document:${id}`, { kind, version: doc.version });
  const sent = await store.findSent(pool, id);
  if (sent === null) throw OmzError.notFound("NDA copy");
  publish(changeNew("document.created", id, who));
  publish(changeNew("document.sent", id, who));
  const out: NdaSendResult = { document: await whole(app, who, id), sent: sentOut(sent) };
  return json(c, out, 201);
}

async function sentCopy(app: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const who = await caller(app, actor, "Read", c.req.raw.signal);
  const id = number(raw);
  // The engine answers only for documents the caller may see.
  await fetch(who, id);
  const row = await store.findSent(app.db().sql, id);
  if (row === null) throw OmzError.notFound("NDA copy");
  return json(c, sentOut(row), 200);
}

export const NDA_PATH = "/api/v1/sign/nda";

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get(NDA_PATH, (c) => list(state, c));
  app.post(NDA_PATH, (c) => create(state, c));
  app.get(`${NDA_PATH}/:kind`, (c) => show(state, c));
  app.patch(`${NDA_PATH}/:kind`, (c) => update(state, c));
  app.delete(`${NDA_PATH}/:kind`, (c) => remove(state, c));
  app.post(`${NDA_PATH}/:kind/reset`, (c) => reset(state, c));
  app.post(`${NDA_PATH}/:kind/preview`, (c) => preview(state, c));
  app.post(`${NDA_PATH}/:kind/send`, (c) => send(state, c));
  app.get("/api/v1/sign/nda-settings", (c) => settingsGet(state, c));
  app.put("/api/v1/sign/nda-settings", (c) => settingsSet(state, c));
  app.get("/api/v1/sign/documents/:id/nda", (c) => sentCopy(state, c));
  return app;
}

export { KINDS };
