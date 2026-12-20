// Templates combine a PDF with predefined recipients and fields for reuse.
// Their public link lets anyone fill one recipient's fields and sign through the engine's template page.

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  Multipart,
  OmzError,
  type OmzEnv,
  actorOf,
  json,
  jsonBody,
  bool,
  pathParam,
  queryParams,
  serde,
  string,
} from "../../core/index.ts";
import {
  type Caller,
  type Paging,
  PagingSchema,
  caller,
  pagingNext,
  pagingPage,
  pagingPerPage,
  readUpload,
  routeBodyLimit,
  uploadBodyLimit,
} from "./api.ts";
import {
  FieldsBodySchema,
  RecipientsBodySchema,
  applyFields,
  applyRecipients,
  number,
  parseI64,
  whole,
} from "./documents.ts";
import { type EncodedFile, type Encoding, EncodingSchema, fileName, item, pdfResponse, sha256 } from "./files.ts";
import { changeNew, publish } from "./live.ts";
import { asU64 as valueAsU64, get, type Int } from "./value.ts";
import {
  type Distribution,
  DistributionSchema,
  type Document,
  type Items,
  type JsonValue,
  type PublicLink,
  type SigningOrder,
  SigningOrderSchema,
  type Template,
  type TemplateSummary,
  checkRecipients,
  distributionEngine,
  idText,
  invalid,
  publicLink,
  signingOrderEngine,
  template,
  templateSummary,
} from "./model.ts";

type Ctx = Context<OmzEnv>;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/sign/templates", (c) => list(state, c));
  app.post("/api/v1/sign/templates", uploadBodyLimit, (c) => create(state, c));
  app.get("/api/v1/sign/templates/:id", (c) => show(state, c));
  app.patch("/api/v1/sign/templates/:id", (c) => update(state, c));
  app.delete("/api/v1/sign/templates/:id", (c) => remove(state, c));
  app.put("/api/v1/sign/templates/:id/recipients", (c) => setRecipients(state, c));
  app.put("/api/v1/sign/templates/:id/fields", (c) => setFields(state, c));
  app.post("/api/v1/sign/templates/:id/use", (c) => useTemplate(state, c));
  app.get("/api/v1/sign/templates/:id/file", (c) => file(state, c));
  app.post("/api/v1/sign/templates/:id/public-link", (c) => createLink(state, c));
  app.patch("/api/v1/sign/templates/:id/public-link", (c) => toggleLink(state, c));
  app.delete("/api/v1/sign/templates/:id/public-link", (c) => deleteLink(state, c));
  return app;
}

/** `encoding`. */
export interface TemplateFileQuery {
  /** `pdf` (default) answers the bytes; `base64` answers JSON, for agents. */
  encoding?: Encoding | null;
}

/** `Query<TemplateFileQuery>`: other keys are ignored. */
export const TemplateFileQuerySchema = serde(
  z.object({
    encoding: EncodingSchema.describe("`pdf` (default) answers the bytes; `base64` answers JSON, for agents.").nullish(),
  }),
  { name: "TemplateFileQuery" },
);


function notFound(): OmzError {
  return OmzError.notFound("template");
}

/** A template id that is not a number names no template; why it does not parse says nothing more. */
export function templateNumber(id: string): number {
  try {
    return number(id);
  } catch {
    throw notFound();
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof OmzError && error.kind === "not_found";
}

async function fetchTemplate(me: Caller, id: number): Promise<unknown> {
  try {
    return await me.engine.get<unknown>(`/template/${id}`, []);
  } catch (error) {
    throw isNotFound(error) ? notFound() : error;
  }
}

async function wholeTemplate(me: Caller, id: number): Promise<Template> {
  return template(await fetchTemplate(me, id), me.publicUrl);
}

/** serde_json's `Value::as_u64`. */
function asU64(value: unknown): Int | null {
  return valueAsU64(value) ?? null;
}

function field(value: unknown, key: string): unknown {
  return get(value, key);
}


async function list(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const paging: Paging = queryParams(c, PagingSchema);
  const me = await caller(app, actor, "Read", c.req.raw.signal);
  const params: Array<[string, string]> = [
    ["page", String(pagingPage(paging))],
    ["perPage", String(pagingPerPage(paging))],
  ];
  const q = paging.q;
  if (q !== null && q !== undefined && q.trim() !== "") params.push(["query", q.trim()]);
  const page = await me.engine.get<unknown>("/template", params);
  const data = field(page, "data");
  const items = Array.isArray(data) ? data.map((t) => templateSummary(t, me.publicUrl)) : [];
  const total = asU64(field(page, "totalPages")) ?? 1;
  const answer: Items<TemplateSummary> = { items, next_cursor: pagingNext(paging, total) };
  return json(c, answer);
}

async function create(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const form = Multipart.from(c);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const upload = await readUpload(form, routeBodyLimit(c));
  const payload = { meta: { distributionMethod: "NONE", signingOrder: "PARALLEL" }, title: upload.title };
  const created = await me.engine.upload<unknown>("/template/create", payload, upload.file_name, upload.pdf);
  const id = templateNumber(idText(created, "id"));
  return json(c, await wholeTemplate(me, id), 201);
}

async function show(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const me = await caller(app, actor, "Read", c.req.raw.signal);
  return json(c, await wholeTemplate(me, templateNumber(id)));
}

/** What `sign.templates_update` changes. */
export interface TemplateUpdate {
  title?: string | null;
  signing_order?: SigningOrder | null;
}

/** `Option<T>` as serde reads it: absent or `null` is `None`. */
function option<T extends z.ZodType>(schema: T) {
  return schema.nullish();
}

export const TemplateUpdateSchema = serde(
  z
    .object({
      title: option(string()),
      signing_order: option(SigningOrderSchema),
    })
    .strict(),
  { name: "TemplateUpdate" },
).describe("What `sign.templates_update` changes.");

async function update(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body: TemplateUpdate = await jsonBody(c, TemplateUpdateSchema);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  await fetchTemplate(me, id);
  const request: Record<string, JsonValue> = {};
  if (body.title != null) {
    if (body.title.trim() === "") throw invalid("title", "is required");
    request.data = { title: body.title.trim() };
  }
  if (body.signing_order != null) {
    request.meta = { signingOrder: signingOrderEngine(body.signing_order) };
  }
  request.templateId = id;
  await me.engine.call("/template/update", request);
  return json(c, await wholeTemplate(me, id));
}

async function remove(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  await fetchTemplate(me, id);
  await me.engine.call("/template/delete", { templateId: id });
  return c.body(null, 204);
}

async function setRecipients(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = await jsonBody(c, RecipientsBodySchema);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  checkRecipients(body.recipients);
  const current = await fetchTemplate(me, id);
  const recipients = field(current, "recipients");
  await applyRecipients(me, "template", id, Array.isArray(recipients) ? recipients : [], body.recipients);
  return json(c, await wholeTemplate(me, id));
}

async function setFields(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body = await jsonBody(c, FieldsBodySchema);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  const current = await fetchTemplate(me, id);
  await applyFields(me, "template", id, current, body.fields);
  return json(c, await wholeTemplate(me, id));
}

/** One recipient slot filled in. */
export interface Filled {
  /** The template recipient's id. */
  id: string;
  name: string;
  email: string;
}

export const FilledSchema = serde(
  z.object({ id: string().describe("The template recipient's id."), name: string(), email: string() }).strict(),
  { name: "Filled" },
).describe("One recipient slot filled in.");

/** What `sign.templates_use` takes. */
export interface UseBody {
  title?: string | null;
  recipients: Filled[];
  /** Send at once; default false (a draft). */
  send?: boolean | null;
  /** `link` (default) or `email`. */
  distribution?: Distribution | null;
}

export const UseBodySchema = serde(
  z
    .object({
      title: option(string()),
      recipients: z.array(FilledSchema),
      send: option(bool()).describe("Send at once; default false (a draft)."),
      distribution: option(DistributionSchema.describe("`link` (default) or `email`.")),
    })
    .strict(),
  { name: "UseBody" },
).describe("What `sign.templates_use` takes.");

async function useTemplate(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body: UseBody = await jsonBody(c, UseBodySchema);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  await fetchTemplate(me, id);
  const recipients: JsonValue[] = [];
  for (const [index, filled] of body.recipients.entries()) {
    const slot = parseI64(filled.id);
    if (slot === null) throw invalid(`recipients[${index}].id`, "is a template recipient id");
    if (filled.email.trim() === "" || !filled.email.includes("@")) {
      throw invalid(`recipients[${index}].email`, "is not an email address");
    }
    recipients.push({ email: filled.email.trim(), id: slot, name: filled.name.trim() });
  }
  const distribution = body.distribution ?? "link";
  const over: Record<string, JsonValue> = { distributionMethod: distributionEngine(distribution) };
  if (body.title != null && body.title.trim() !== "") over.title = body.title.trim();
  const made = await me.engine.post<unknown>("/template/use", {
    distributeDocument: body.send ?? false,
    override: over,
    recipients,
    templateId: id,
  });
  const docId = number(idText(made, "id"));
  publish(changeNew("document.created", docId, me));
  const doc: Document = await whole(app, me, docId);
  return json(c, doc, 201);
}

async function file(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const query: TemplateFileQuery = queryParams(c, TemplateFileQuerySchema);
  const me = await caller(app, actor, "Read", c.req.raw.signal);
  const value = await fetchTemplate(me, templateNumber(raw));
  const bytes = await me.engine.bytes(`/envelope/item/${item(value)}/download`, [["version", "original"]]);
  const title = field(value, "title");
  const name = fileName(typeof title === "string" ? title : "", "original");
  if ((query.encoding ?? "pdf") === "base64") {
    const encoded: EncodedFile = {
      filename: name,
      content_type: "application/pdf",
      size: bytes.length,
      sha256: sha256(bytes),
      content_base64: Buffer.from(bytes).toString("base64"),
    };
    return json(c, encoded);
  }
  return pdfResponse(bytes, name, "Inline");
}

/** `{recipient_id}`. */
export interface LinkBody {
  /** The template's signer slot that whoever opens the link fills in. */
  recipient_id: string;
}

export const LinkBodySchema = serde(
  z
    .object({
      recipient_id: string().describe("The template's signer slot that whoever opens the link fills in."),
    })
    .strict(),
  { name: "LinkBody" },
).describe("`{recipient_id}`.");

function linkOf(me: Caller, value: unknown): PublicLink {
  const link = publicLink(value, me.publicUrl);
  if (link === null) throw OmzError.notFound("public link");
  return link;
}

async function createLink(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body: LinkBody = await jsonBody(c, LinkBodySchema);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  const current = template(await fetchTemplate(me, id), me.publicUrl);
  const slot = current.recipients.find((r) => r.id === body.recipient_id);
  if (slot === undefined) throw invalid("recipient_id", "names no recipient of this template");
  if (slot.role !== "signer") throw invalid("recipient_id", "must be a signer");
  const recipient = parseI64(body.recipient_id);
  if (recipient === null) throw invalid("recipient_id", "is a template recipient id");
  if (current.public_link !== null) {
    await me.engine.call("/template/direct/delete", { templateId: id });
  }
  await me.engine.call("/template/direct/create", { directRecipientId: recipient, templateId: id });
  return json(c, linkOf(me, await fetchTemplate(me, id)));
}

/** `{enabled}`. */
export interface ToggleBody {
  enabled: boolean;
}

export const ToggleBodySchema = serde(z.object({ enabled: bool() }).strict(), { name: "ToggleBody" }).describe(
  "`{enabled}`.",
);

async function toggleLink(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const body: ToggleBody = await jsonBody(c, ToggleBodySchema);
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  linkOf(me, await fetchTemplate(me, id));
  await me.engine.call("/template/direct/toggle", { enabled: body.enabled, templateId: id });
  return json(c, linkOf(me, await fetchTemplate(me, id)));
}

async function deleteLink(app: AppState, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const raw = pathParam(c, "id");
  const me = await caller(app, actor, "Write", c.req.raw.signal);
  const id = templateNumber(raw);
  linkOf(me, await fetchTemplate(me, id));
  await me.engine.call("/template/direct/delete", { templateId: id });
  return c.body(null, 204);
}
