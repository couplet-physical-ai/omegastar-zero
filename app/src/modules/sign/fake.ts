// An in-memory Sign API that follows contract/sign.md.
// The module's tests use it; the app itself never imports it.
import type { RawResponse } from "../../api/transport";
import { type NdaFake, createNdaFake } from "./nda/fake";
import type {
  AdminStatus,
  AuditEntry,
  Certificate,
  DocumentStatus,
  DocumentSummary,
  Field,
  FieldInput,
  Info,
  Person,
  Recipient,
  RecipientInput,
  Share,
  SignDocument,
  Template,
  TemplateSummary,
} from "./types";

export interface FakeAnswer {
  status: number;
  body?: unknown;
  bytes?: Uint8Array;
}

export interface FakeCall {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeSign {
  handle: (method: string, path: string, query: URLSearchParams, body: unknown) => FakeAnswer;
  /** A `Transport.request` for `/api/v1/sign/*`: decodes JSON and multipart bodies. */
  request: (method: string, path: string, headers: Record<string, string>, body?: Uint8Array) => Promise<RawResponse>;
  calls: FakeCall[];
  documents: SignDocument[];
  templates: Template[];
  admin: AdminStatus;
  info: Info;
  /** Turns the install on or off; while off, `sign.info` answers 404 `sign_not_installed`. */
  installed: boolean;
  /** The NDA and MNDA, the NDA settings and the copies of sent NDAs. */
  nda: NdaFake;
}

export interface FakeOptions {
  installed?: boolean;
  email?: boolean;
  /** How many `admin_status` polls an install takes. */
  installPolls?: number;
}

const ROOT = "/api/v1/sign";
const PUBLIC = "https://sign.zero.example.com";
const SERVER = "https://zero.example.com";
const NOW = "2026-12-16T15:00:00Z";

/** A tiny valid two-page PDF, enough for a viewer that is mocked in tests. */
export const SAMPLE_PDF = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

const fail = (status: number, code: string, message: string, fields?: Record<string, string>): FakeAnswer => ({
  status,
  body: { error: { code, message, hint: "", ...(fields ? { fields } : {}) } },
});
const ok = (body: unknown, status = 200): FakeAnswer => ({ status, body });
const gone: FakeAnswer = { status: 204 };

const YOU: Person = { person_id: "p-1", name: "Alice Test", email: "alice@example.com" };
const BEN: Person = { person_id: "p-2", name: "Ben Ortiz", email: "ben@example.com" };

const minutesAgo = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60000).toISOString();

function recipient(id: string, name: string, email: string, status: Recipient["status"], extra: Partial<Recipient> = {}): Recipient {
  return {
    id,
    name,
    email,
    role: "signer",
    order: null,
    status,
    signing_url: status === "draft" ? null : `${PUBLIC}/sign/tok-${id}`,
    signed_at: status === "signed" ? minutesAgo(90) : null,
    rejection_reason: null,
    ...extra,
  };
}

function field(id: string, recipientId: string, type: Field["type"], page: number, x: number, y: number, extra: Partial<Field> = {}): Field {
  return {
    id,
    recipient_id: recipientId,
    type,
    page,
    x,
    y,
    width: type === "signature" ? 24 : 18,
    height: type === "signature" ? 6 : 3.5,
    required: true,
    label: null,
    placeholder: null,
    options: [],
    value: null,
    ...extra,
  };
}

function document(id: string, title: string, status: DocumentStatus, recipients: Recipient[], fields: Field[], extra: Partial<SignDocument> = {}): SignDocument {
  return {
    id,
    title,
    status,
    sender: YOU,
    recipients,
    signing_order: "parallel",
    distribution: "link",
    source: "upload",
    template_id: null,
    created_at: minutesAgo(60 * 24 * 3),
    updated_at: minutesAgo(30),
    completed_at: null,
    fields,
    page_count: 2,
    subject: null,
    message: null,
    redirect_url: null,
    stored: [],
    shares: [],
    ...extra,
  };
}

function seedDocuments(): SignDocument[] {
  return [
    document(
      "doc-nda",
      "Mutual NDA",
      "pending",
      [recipient("11", "Ada Lovelace", "ada@example.org", "signed"), recipient("12", "Grace Hopper", "grace@example.org", "viewed")],
      [field("f-1", "11", "signature", 2, 10, 70), field("f-2", "11", "date", 2, 40, 72), field("f-3", "12", "signature", 2, 55, 70)],
      { updated_at: minutesAgo(12) },
    ),
    document("doc-supply", "Supply agreement 2027", "draft", [recipient("21", "Ada Lovelace", "ada@example.org", "draft")], [field("f-4", "21", "signature", 1, 12, 80)], {
      updated_at: minutesAgo(45),
    }),
    document(
      "doc-offer",
      "Offer letter",
      "completed",
      [recipient("31", "Katherine Rowe", "katherine@example.org", "signed")],
      [field("f-5", "31", "signature", 1, 10, 75, { value: "signed" })],
      {
        completed_at: minutesAgo(60 * 20),
        updated_at: minutesAgo(60 * 20),
        stored: [
          { kind: "signed", size: 182_340, sha256: "9f2c1e7a", stored_at: minutesAgo(60 * 20) },
          { kind: "certificate", size: 41_002, sha256: "1b7e4d09", stored_at: minutesAgo(60 * 20) },
        ],
        shares: [
          {
            id: "sh-1",
            url: `${SERVER}${ROOT}/shared/shr-abc`,
            created_at: minutesAgo(60 * 10),
            expires_at: new Date(Date.now() + 6 * 86_400_000 + 60_000).toISOString(),
            revoked_at: null,
            created_by: YOU,
            views: 3,
          },
          {
            id: "sh-0",
            url: `${SERVER}${ROOT}/shared/shr-old`,
            created_at: minutesAgo(60 * 18),
            expires_at: new Date(Date.now() + 12 * 86_400_000).toISOString(),
            revoked_at: minutesAgo(60 * 12),
            created_by: YOU,
            views: 1,
          },
        ],
      },
    ),
    document("doc-lease", "Lease renewal", "declined", [recipient("41", "Tom Reyes", "tom@example.org", "declined", { rejection_reason: "The rent is wrong." })], [], {
      updated_at: minutesAgo(60 * 30),
      sender: BEN,
    }),
    document("doc-sow", "Consulting statement of work", "voided", [recipient("51", "Mina Park", "mina@example.org", "sent")], [], {
      updated_at: minutesAgo(60 * 50),
    }),
    document(
      "doc-vendor",
      "Vendor onboarding form",
      "pending",
      [
        recipient("61", "Sam Lee", "sam@example.org", "sent", { order: 1 }),
        recipient("62", "Ben Ortiz", "ben@example.com", "waiting", { order: 2, role: "approver" }),
        recipient("63", "Records Desk", "records@example.org", "waiting", { order: 3, role: "cc", signing_url: null }),
      ],
      [field("f-6", "61", "text", 1, 10, 30, { label: "Company" }), field("f-7", "62", "signature", 1, 10, 80)],
      { signing_order: "sequential", distribution: "email", source: "template", template_id: "tpl-nda", updated_at: minutesAgo(60 * 4), subject: "Please sign", message: null },
    ),
  ];
}

function seedTemplates(): Template[] {
  return [
    {
      id: "tpl-nda",
      title: "Mutual NDA template",
      recipients: [
        { id: "101", name: "Counterparty", email: "counterparty@example.org", role: "signer", order: null },
        { id: "102", name: "Alice Test", email: "alice@example.com", role: "signer", order: null },
      ],
      public_link: { url: `${PUBLIC}/d/pub-nda`, enabled: true, recipient_id: "101" },
      created_at: minutesAgo(60 * 24 * 20),
      updated_at: minutesAgo(60 * 24 * 2),
      fields: [field("tf-1", "101", "signature", 2, 10, 70), field("tf-2", "101", "name", 2, 10, 78), field("tf-3", "102", "signature", 2, 55, 70)],
      page_count: 2,
      signing_order: "parallel",
    },
    {
      id: "tpl-contractor",
      title: "Contractor agreement",
      recipients: [{ id: "201", name: "Contractor", email: "contractor@example.org", role: "signer", order: null }],
      public_link: null,
      created_at: minutesAgo(60 * 24 * 40),
      updated_at: minutesAgo(60 * 24 * 9),
      fields: [field("tf-4", "201", "signature", 1, 10, 80)],
      page_count: 1,
      signing_order: "parallel",
    },
  ];
}

const SELF_SIGNED: Certificate = {
  source: "self_signed",
  subject: "CN=Sign",
  issuer: "CN=Sign",
  not_after: "2036-12-16T00:00:00Z",
  sha256: "aa11bb22cc33dd44",
};

function summary(doc: SignDocument): DocumentSummary {
  const { fields: _f, page_count: _p, subject: _s, message: _m, redirect_url: _r, stored: _st, shares: _sh, ...rest } = doc;
  return { ...rest, recipients: doc.recipients.map(({ id, name, email, role, status }) => ({ id, name, email, role, status })) };
}

function templateSummary(template: Template): TemplateSummary {
  const { fields: _f, page_count: _p, signing_order: _o, ...rest } = template;
  return rest;
}

function pageOf<T>(items: T[], query: URLSearchParams) {
  const limit = Math.min(100, Math.max(1, Number(query.get("limit") ?? 50)));
  const start = Number(query.get("cursor") ?? 0);
  const slice = items.slice(start, start + limit);
  return { items: slice, next_cursor: start + limit < items.length ? String(start + limit) : null };
}

/** Decodes a multipart body far enough for tests: the `title` and the file's name. */
function multipart(bytes: Uint8Array): { title: string | null; file: string | null; size: number } {
  const text = new TextDecoder("latin1").decode(bytes);
  const title = /name="title"\r\n\r\n([^\r]*)\r\n/.exec(text)?.[1] ?? null;
  const file = /name="file"; filename="([^"]*)"/.exec(text)?.[1] ?? null;
  return { title, file, size: bytes.length };
}

export function createFakeSign(options: FakeOptions = {}): FakeSign {
  let seq = 1000;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;
  const documents = seedDocuments();
  const templates = seedTemplates();
  const audits = new Map<string, AuditEntry[]>();
  const installPolls = options.installPolls ?? 2;
  let polls = 0;

  const admin: AdminStatus = {
    phase: options.installed === false ? "absent" : "installed",
    enabled: options.installed !== false,
    step: null,
    error: null,
    image: "documenso/documenso:v1",
    health: options.installed === false ? "missing" : "ready",
    public_url: PUBLIC,
    hook_url: `${SERVER}${ROOT}/hooks`,
    people: 4,
    smtp: null,
    certificate: options.installed === false ? null : SELF_SIGNED,
    problem: null,
  };

  const info: Info = {
    status: "running",
    enabled: true,
    public_url: PUBLIC,
    email: options.email ?? false,
    you: { ready: true },
    can: { read: true, write: true, admin: true },
    counts: null,
  };

  const fake: FakeSign = {
    handle,
    request,
    calls: [],
    documents,
    templates,
    admin,
    info,
    installed: options.installed !== false,
    nda: createNdaFake((title, people) => {
      const doc = createDoc(
        title,
        "upload",
        null,
        people.map((person) => recipient(nextId("rcp"), person.name, person.email, "draft")),
        [],
      );
      sendDoc(doc, "link");
      return doc;
    }),
  };

  const counts = () => {
    const all = { draft: 0, pending: 0, completed: 0, declined: 0, voided: 0 };
    for (const doc of documents) all[doc.status] += 1;
    return all;
  };

  const auditOf = (doc: SignDocument): AuditEntry[] => {
    const existing = audits.get(doc.id);
    if (existing) return existing;
    const entries: AuditEntry[] = [
      { at: doc.created_at, type: "DOCUMENT_CREATED", summary: `${doc.sender.name} created the document`, actor: { name: doc.sender.name, email: doc.sender.email }, ip: "203.0.113.4", user_agent: null },
    ];
    if (doc.status !== "draft") {
      entries.push({ at: minutesAgo(60 * 6), type: "DOCUMENT_SENT", summary: `${doc.sender.name} sent the document`, actor: { name: doc.sender.name, email: doc.sender.email }, ip: null, user_agent: null });
    }
    for (const person of doc.recipients) {
      if (person.status === "viewed" || person.status === "signed") {
        entries.push({ at: minutesAgo(60 * 3), type: "DOCUMENT_OPENED", summary: `${person.name} opened the document`, actor: { name: person.name, email: person.email }, ip: "198.51.100.7", user_agent: "Mozilla/5.0" });
      }
      if (person.status === "signed") {
        entries.push({ at: minutesAgo(90), type: "DOCUMENT_RECIPIENT_COMPLETED", summary: `${person.name} signed`, actor: { name: person.name, email: person.email }, ip: "198.51.100.7", user_agent: "Mozilla/5.0" });
      }
    }
    audits.set(doc.id, entries);
    return entries;
  };

  const log = (doc: SignDocument, type: string, summaryText: string) => {
    auditOf(doc).push({ at: new Date().toISOString(), type, summary: summaryText, actor: { name: YOU.name, email: YOU.email }, ip: null, user_agent: null });
  };

  const findDoc = (id: string) => documents.find((doc) => doc.id === decodeURIComponent(id));
  const findTemplate = (id: string) => templates.find((template) => template.id === decodeURIComponent(id));

  const toRecipients = (inputs: RecipientInput[], old: Recipient[]): Recipient[] | FakeAnswer => {
    const fields: Record<string, string> = {};
    inputs.forEach((input, index) => {
      if (!input.name?.trim()) fields[`recipients[${index}].name`] = "A name is needed.";
      if (!/^[^@\s]+@[^@\s]+$/.test(input.email ?? "")) fields[`recipients[${index}].email`] = "This is not an email address.";
    });
    if (Object.keys(fields).length) return fail(422, "sign_invalid", Object.values(fields)[0] ?? "Invalid", fields);
    return inputs.map((input) => {
      const before = old.find((person) => person.id === input.id);
      return {
        ...(before ?? recipient(nextId("r"), input.name, input.email, "draft")),
        id: before?.id ?? String(++seq),
        name: input.name,
        email: input.email,
        role: input.role,
        order: input.order ?? null,
      };
    });
  };

  const toFields = (inputs: FieldInput[], people: Array<{ id: string; email: string }>): Field[] | FakeAnswer => {
    const out: Field[] = [];
    for (const [index, input] of inputs.entries()) {
      const owner = people.find((person) => person.id === input.recipient_id || person.email === input.recipient_email);
      if (!owner) return fail(422, "sign_invalid", "A field names no recipient.", { [`fields[${index}].recipient_id`]: "No such recipient." });
      out.push({
        id: input.id ?? nextId("f"),
        recipient_id: owner.id,
        type: input.type,
        page: input.page,
        x: input.x,
        y: input.y,
        width: input.width,
        height: input.height,
        required: input.required ?? false,
        label: input.label ?? null,
        placeholder: input.placeholder ?? null,
        options: input.options ?? [],
        value: null,
      });
    }
    return out;
  };

  const createDoc = (title: string, source: SignDocument["source"], templateId: string | null, recipients: Recipient[], fields: Field[]): SignDocument => {
    const doc = document(nextId("doc"), title, "draft", recipients, fields, {
      source,
      template_id: templateId,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    documents.unshift(doc);
    return doc;
  };

  const sendDoc = (doc: SignDocument, distribution: SignDocument["distribution"]) => {
    doc.status = "pending";
    doc.distribution = distribution;
    doc.updated_at = new Date().toISOString();
    const sequential = doc.signing_order === "sequential";
    const first = Math.min(...doc.recipients.map((person) => person.order ?? 1));
    for (const person of doc.recipients) {
      person.status = person.role === "cc" || (sequential && (person.order ?? 1) > first) ? "waiting" : "sent";
      person.signing_url = person.role === "cc" ? null : `${PUBLIC}/sign/tok-${person.id}`;
    }
    log(doc, "DOCUMENT_SENT", `${YOU.name} sent the document`);
  };

  function documentRoutes(method: string, rest: string[], query: URLSearchParams, body: Record<string, unknown>): FakeAnswer {
    const [id, sub] = rest;
    if (!id) {
      if (method === "GET") {
        const status = query.get("status");
        const q = (query.get("q") ?? "").toLowerCase();
        const items = documents
          .filter((doc) => !status || doc.status === status)
          .filter((doc) => !q || doc.title.toLowerCase().includes(q) || doc.recipients.some((person) => person.name.toLowerCase().includes(q)))
          .toSorted((a, b) => b.updated_at.localeCompare(a.updated_at))
          .map(summary);
        return ok(pageOf(items, query));
      }
      if (method === "POST") {
        const title = (body.title as string | null) || ((body.file as string | null) ?? "Untitled").replace(/\.pdf$/i, "");
        return ok(createDoc(title, "upload", null, [], []), 201);
      }
    }
    const doc = id ? findDoc(id) : undefined;
    if (!doc) return fail(404, "not_found", "document not found");
    const draftOnly = () => (doc.status === "draft" ? null : fail(409, "sign_not_draft", "Only a draft can change."));
    switch (`${method} ${sub ?? ""}`) {
      case "GET ":
        return ok(doc);
      case "PATCH ": {
        const blocked = draftOnly();
        if (blocked) return blocked;
        Object.assign(doc, body, { updated_at: new Date().toISOString() });
        return ok(doc);
      }
      case "DELETE ":
        if (doc.status !== "draft" && doc.status !== "voided") return fail(409, "sign_not_draft", "Void the document before deleting it.");
        documents.splice(documents.indexOf(doc), 1);
        return gone;
      case "PUT recipients": {
        const blocked = draftOnly();
        if (blocked) return blocked;
        const next = toRecipients((body.recipients as RecipientInput[]) ?? [], doc.recipients);
        if (!Array.isArray(next)) return next;
        doc.recipients = next;
        doc.fields = doc.fields.filter((item) => next.some((person) => person.id === item.recipient_id));
        return ok(doc);
      }
      case "PUT fields": {
        const blocked = draftOnly();
        if (blocked) return blocked;
        const next = toFields((body.fields as FieldInput[]) ?? [], doc.recipients);
        if (!Array.isArray(next)) return next;
        doc.fields = next;
        return ok(doc);
      }
      case "POST send": {
        const blocked = draftOnly();
        if (blocked) return blocked;
        if (!doc.recipients.length) return fail(422, "sign_invalid", "Add a recipient before sending.", { recipients: "Add a recipient." });
        const distribution = (body.distribution as SignDocument["distribution"]) ?? "link";
        if (distribution === "email" && !info.email) return fail(422, "sign_invalid", "The server cannot send email.", { distribution: "No SMTP." });
        if (typeof body.subject === "string") doc.subject = body.subject;
        if (typeof body.message === "string") doc.message = body.message;
        sendDoc(doc, distribution);
        return ok(doc);
      }
      case "GET links":
        return ok({
          items: doc.recipients
            .filter((person) => person.signing_url)
            .map((person) => ({ recipient_id: person.id, name: person.name, email: person.email, role: person.role, status: person.status, url: person.signing_url })),
        });
      case "POST remind": {
        if (doc.status !== "pending") return fail(409, "sign_not_pending", "Only a document out for signature can be reminded.");
        if (doc.distribution === "link") return fail(409, "sign_link_only", "This document is shared by links, so nobody is emailed.");
        const ids = (body.recipient_ids as string[] | undefined) ?? doc.recipients.filter((person) => person.status !== "signed" && person.role !== "cc").map((person) => person.id);
        return ok({ reminded: ids });
      }
      case "POST void":
        if (doc.status !== "pending") return fail(409, "sign_not_pending", "Only a document out for signature can be voided.");
        doc.status = "voided";
        doc.updated_at = new Date().toISOString();
        log(doc, "DOCUMENT_CANCELLED", `${YOU.name} voided the document${body.reason ? `: ${String(body.reason)}` : ""}`);
        return ok(doc);
      case "GET file": {
        const kind = query.get("kind") ?? "original";
        if (kind !== "original" && doc.status !== "completed") return fail(409, "sign_not_completed", "The document is not completed yet.");
        if (query.get("encoding") === "base64") {
          return ok({ filename: `${doc.title}.pdf`, content_type: "application/pdf", size: SAMPLE_PDF.length, sha256: "00", content_base64: btoa(String.fromCharCode(...SAMPLE_PDF)) });
        }
        return { status: 200, bytes: SAMPLE_PDF };
      }
      case "GET audit":
        return ok({ items: auditOf(doc) });
      case "GET shares":
        return ok({ items: doc.shares });
      case "POST shares": {
        if (doc.status !== "completed") return fail(409, "sign_not_completed", "Only a completed document can be shared.");
        const days = Number(body.expires_in_days ?? 7);
        if (!Number.isInteger(days) || days < 1 || days > 90) return fail(422, "sign_invalid", "Pick 1 to 90 days.", { expires_in_days: "1 to 90" });
        const share: Share = {
          id: nextId("sh"),
          url: `${SERVER}${ROOT}/shared/${nextId("shr")}`,
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + days * 86_400_000).toISOString(),
          revoked_at: null,
          created_by: YOU,
          views: 0,
        };
        doc.shares.unshift(share);
        return ok(share, 201);
      }
      default:
        return fail(404, "not_found", "no such route");
    }
  }

  function templateRoutes(method: string, rest: string[], query: URLSearchParams, body: Record<string, unknown>): FakeAnswer {
    const [id, sub] = rest;
    if (!id) {
      if (method === "GET") {
        const q = (query.get("q") ?? "").toLowerCase();
        return ok(pageOf(templates.filter((template) => !q || template.title.toLowerCase().includes(q)).map(templateSummary), query));
      }
      if (method === "POST") {
        const template: Template = {
          id: nextId("tpl"),
          title: (body.title as string | null) || ((body.file as string | null) ?? "Untitled").replace(/\.pdf$/i, ""),
          recipients: [],
          public_link: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          fields: [],
          page_count: 2,
          signing_order: "parallel",
        };
        templates.unshift(template);
        return ok(template, 201);
      }
    }
    const template = id ? findTemplate(id) : undefined;
    if (!template) return fail(404, "not_found", "template not found");
    switch (`${method} ${sub ?? ""}`) {
      case "GET ":
        return ok(template);
      case "PATCH ":
        Object.assign(template, body, { updated_at: new Date().toISOString() });
        return ok(template);
      case "DELETE ":
        templates.splice(templates.indexOf(template), 1);
        return gone;
      case "PUT recipients": {
        const next = toRecipients((body.recipients as RecipientInput[]) ?? [], template.recipients.map((person) => ({ ...recipient(person.id, person.name, person.email, "draft"), ...person })));
        if (!Array.isArray(next)) return next;
        template.recipients = next.map(({ id: rid, name, email, role, order }) => ({ id: rid, name, email, role, order }));
        template.fields = template.fields.filter((item) => template.recipients.some((person) => person.id === item.recipient_id));
        if (template.public_link && !template.recipients.some((person) => person.id === template.public_link?.recipient_id)) template.public_link = null;
        return ok(template);
      }
      case "PUT fields": {
        const next = toFields((body.fields as FieldInput[]) ?? [], template.recipients);
        if (!Array.isArray(next)) return next;
        template.fields = next;
        return ok(template);
      }
      case "GET file":
        if (query.get("encoding") === "base64") {
          return ok({ filename: `${template.title}.pdf`, content_type: "application/pdf", size: SAMPLE_PDF.length, sha256: "00", content_base64: btoa(String.fromCharCode(...SAMPLE_PDF)) });
        }
        return { status: 200, bytes: SAMPLE_PDF };
      case "POST use": {
        const given = (body.recipients as Array<{ id: string; name: string; email: string }>) ?? [];
        const people = template.recipients.map((person) => {
          const filled = given.find((entry) => entry.id === person.id);
          return recipient(String(++seq), filled?.name ?? person.name, filled?.email ?? person.email, "draft", { role: person.role, order: person.order });
        });
        const fields = template.fields.map((item) => {
          const at = template.recipients.findIndex((person) => person.id === item.recipient_id);
          return { ...item, id: nextId("f"), recipient_id: people[at]?.id ?? item.recipient_id };
        });
        const doc = createDoc((body.title as string) || template.title, "template", template.id, people, fields);
        doc.signing_order = template.signing_order;
        if (body.send) sendDoc(doc, (body.distribution as SignDocument["distribution"]) ?? "link");
        return ok(doc, 201);
      }
      case "POST public-link": {
        const owner = template.recipients.find((person) => person.id === body.recipient_id);
        if (!owner || owner.role !== "signer") return fail(422, "sign_invalid", "A public link needs a signer.", { recipient_id: "Pick a signer." });
        template.public_link = { url: `${PUBLIC}/d/${nextId("pub")}`, enabled: true, recipient_id: owner.id };
        return ok(template.public_link);
      }
      case "PATCH public-link":
        if (!template.public_link) return fail(404, "not_found", "no public link");
        template.public_link = { ...template.public_link, enabled: Boolean(body.enabled) };
        return ok(template.public_link);
      case "DELETE public-link":
        template.public_link = null;
        return gone;
      default:
        return fail(404, "not_found", "no such route");
    }
  }

  function adminRoutes(method: string, verb: string, body: Record<string, unknown>): FakeAnswer {
    switch (`${method} ${verb}`) {
      case "GET status":
        if (admin.phase === "installing") {
          polls += 1;
          admin.step = polls >= installPolls ? null : "Starting the signing service";
          if (polls >= installPolls) {
            Object.assign(admin, { phase: "installed", enabled: true, health: "ready", certificate: SELF_SIGNED });
            fake.installed = true;
          }
        }
        return ok(admin);
      case "POST install":
        if (admin.phase === "installing") return fail(409, "sign_busy", "An install is running.");
        polls = 0;
        Object.assign(admin, { phase: "installing", step: "Pulling the image", health: "starting", error: null });
        return ok(admin, 202);
      case "POST enable":
        Object.assign(admin, { enabled: true, health: "ready" });
        info.enabled = true;
        return ok(admin);
      case "POST disable":
        Object.assign(admin, { enabled: false, health: "stopped" });
        info.enabled = false;
        return ok(admin);
      case "POST remove":
        Object.assign(admin, { phase: "absent", enabled: false, health: "missing" });
        fake.installed = false;
        return ok(admin);
      case "POST reconfigure":
        admin.hook_url = (body.hook_url as string) || `${SERVER}${ROOT}/hooks`;
        return ok(admin);
      case "POST sync":
        return ok({ people: admin.people });
      case "GET certificate":
        return admin.certificate ? ok(admin.certificate) : fail(404, "not_found", "no certificate");
      case "PUT certificate":
        if (!body.p12_base64 || typeof body.passphrase !== "string") return fail(422, "sign_invalid", "A .p12 and its passphrase are needed.", { p12_base64: "Pick a file." });
        if (body.passphrase === "wrong") return fail(422, "sign_invalid", "The passphrase does not open this certificate.", { passphrase: "Wrong passphrase." });
        admin.certificate = { source: "custom", subject: "CN=Signing, O=Example", issuer: "CN=Example CA", not_after: "2028-01-31T00:00:00Z", sha256: "ff00ee11" };
        return ok(admin.certificate);
      case "DELETE certificate":
        admin.certificate = { ...SELF_SIGNED, sha256: "aa11bb22cc33dd55" };
        return ok(admin.certificate);
      default:
        return fail(404, "not_found", "no such route");
    }
  }

  function handle(method: string, path: string, query: URLSearchParams, rawBody: unknown): FakeAnswer {
    const body = (rawBody ?? {}) as Record<string, unknown>;
    fake.calls.push({ method, path, body: rawBody });
    if (!path.startsWith(ROOT)) return fail(404, "not_found", "Not found");
    const parts = path.slice(ROOT.length).split("/").filter(Boolean);
    const [head, ...rest] = parts;
    if (head === "admin") return adminRoutes(method, rest[0] ?? "", body);
    if (!fake.installed) return fail(404, "sign_not_installed", "Sign is not installed.");
    if (head === "info") return ok({ ...info, counts: counts() });
    if (!info.enabled || info.status !== "running") return fail(409, "sign_not_ready", "Sign is not ready.");
    const nda = fake.nda.handle(method, parts, body);
    if (nda) return nda;
    if (head === "documents") return documentRoutes(method, rest, query, body);
    if (head === "templates") return templateRoutes(method, rest, query, body);
    if (head === "shares" && method === "DELETE") {
      for (const doc of documents) {
        const share = doc.shares.find((entry) => entry.id === rest[0]);
        if (share) {
          share.revoked_at = new Date().toISOString();
          return gone;
        }
      }
      return fail(404, "not_found", "share not found");
    }
    return fail(404, "not_found", "Not found");
  }

  async function request(method: string, path: string, headers: Record<string, string>, bytes?: Uint8Array): Promise<RawResponse> {
    const url = new URL(path, "http://app.test");
    const type = headers["Content-Type"] ?? "";
    let body: unknown;
    if (bytes?.length) body = type.startsWith("multipart/") ? multipart(bytes) : JSON.parse(new TextDecoder().decode(bytes));
    const answer = handle(method, url.pathname, url.searchParams, body);
    if (answer.bytes) return { status: answer.status, contentType: "application/pdf", body: answer.bytes };
    if (answer.body === undefined) return { status: answer.status, contentType: "", body: new Uint8Array() };
    return { status: answer.status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(answer.body)) };
  }

  return fake;
}
