//! The Sign module's OpenAPI fragment merges utoipa's `AdminApi`, `DocumentsApi`, `FilesApi` and `TemplatesApi`.
//! It is generated from zod. Request bodies and query strings use the same schemas as the handlers, registered
//! unchanged. Answer schemas are generated from module interfaces for documents only, then checked against them.

import { z } from "zod";

import {
  type F64,
  f64Num,
  i32,
  i64,
  moduleOpenApi,
  named,
  type OpenApi,
  OpenApiRegistry,
  u16,
  u64,
  usize,
} from "../../core/index.ts";
import {
  type AdminStatus as AdminStatusT,
  type Can as CanT,
  CertificateBodySchema,
  type Counts as CountsT,
  type Info as InfoT,
  type Problem as ProblemT,
  ReconfigureSchema,
  type Synced as SyncedT,
  type You as YouT,
} from "./admin.ts";
import { type List, PagingSchema, type UploadForm as UploadFormT } from "./api.ts";
import type { Certificate as CertificateT } from "./cert.ts";
import {
  FieldsBodySchema,
  type Link as LinkT,
  type Waiting as WaitingT,
  ListQuerySchema,
  RecipientsBodySchema,
  type Reminded as RemindedT,
  RemindBodySchema,
  SendBodySchema,
  UpdateBodySchema,
  VoidBodySchema,
} from "./documents.ts";
import { PhaseSchema, type Smtp as SmtpT } from "./engine.ts";
import { registerNda } from "./nda/openapi.ts";
import {
  type EncodedFile as EncodedFileT,
  EncodingSchema,
  FileQuerySchema,
  KindSchema,
  ShareBodySchema,
} from "./files.ts";
import {
  type AuditActor as AuditActorT,
  type AuditEntry as AuditEntryT,
  DistributionSchema,
  type Document as DocumentT,
  type DocumentSummary as DocumentSummaryT,
  DocumentStatusSchema,
  type Field as FieldT,
  FieldInputSchema,
  FieldTypeSchema,
  type Items,
  type Person as PersonT,
  type PublicLink as PublicLinkT,
  type Recipient as RecipientT,
  type RecipientBrief as RecipientBriefT,
  RecipientInputSchema,
  RecipientStatusSchema,
  RoleSchema,
  type Share as ShareT,
  SigningOrderSchema,
  type StoredFile as StoredFileT,
  type Template as TemplateT,
  type TemplateRecipient as TemplateRecipientT,
  type TemplateSummary as TemplateSummaryT,
} from "./model.ts";
import {
  FilledSchema,
  LinkBodySchema,
  TemplateFileQuerySchema,
  TemplateUpdateSchema,
  ToggleBodySchema,
  UseBodySchema,
} from "./templates.ts";

/** Keys of `T` that may be `null` or left out: utoipa listed them as not required. */
type LooseKeys<T> = { [K in keyof T]-?: null extends T[K] ? K : undefined extends T[K] ? K : never }[keyof T];

/**
 * The zod schema for an answer `T` maps `F64` and `bigint` fields to numbers.
 * Fields that may be `null` become optional.
 */
type Doc<T> = T extends F64
  ? number
  : T extends bigint
    ? number | bigint
    : T extends (infer U)[]
      ? Doc<U>[]
      : T extends object
        ? { [K in Exclude<keyof T, LooseKeys<T>>]: Doc<T[K]> } & { [K in LooseKeys<T>]?: Doc<T[K]> | null }
        : T;

const registry = new OpenApiRegistry();

// Requests: the schemas the handlers validate with, registered as they are. The ones other schemas embed are named
// in place (core `named`), so every embedder writes a `$ref`, as utoipa did.

const S_Role = named(registry, "Role", RoleSchema);
const S_DocumentStatus = named(registry, "DocumentStatus", DocumentStatusSchema);
const S_FieldType = named(registry, "FieldType", FieldTypeSchema);
const S_Distribution = named(registry, "Distribution", DistributionSchema);
const S_SigningOrder = named(registry, "SigningOrder", SigningOrderSchema);
named(registry, "RecipientInput", RecipientInputSchema);
named(registry, "FieldInput", FieldInputSchema);
named(registry, "Filled", FilledSchema);
// utoipa referred to `Kind` and `Encoding` from the file queries without listing them in the components;
// `openapi()` leaves them out again.
named(registry, "Kind", KindSchema);
named(registry, "Encoding", EncodingSchema);

const S_CertificateBody = registry.register("CertificateBody", CertificateBodySchema);
const S_Reconfigure = registry.register("Reconfigure", ReconfigureSchema);
const S_FieldsBody = registry.register("FieldsBody", FieldsBodySchema);
const S_RecipientsBody = registry.register("RecipientsBody", RecipientsBodySchema);
const S_RemindBody = registry.register("RemindBody", RemindBodySchema);
const S_SendBody = registry.register("SendBody", SendBodySchema);
const S_UpdateBody = registry.register("UpdateBody", UpdateBodySchema);
const S_VoidBody = registry.register("VoidBody", VoidBodySchema);
const S_ShareBody = registry.register("ShareBody", ShareBodySchema);
const S_LinkBody = registry.register("LinkBody", LinkBodySchema);
const S_TemplateUpdate = registry.register("TemplateUpdate", TemplateUpdateSchema);
const S_ToggleBody = registry.register("ToggleBody", ToggleBodySchema);
const S_UseBody = registry.register("UseBody", UseBodySchema);

// The multipart form `readUpload` reads by hand: only its schema is used.
const S_UploadForm = registry.register(
  "UploadForm",
  z
    .object({
      file: z.string().openapi({ format: "binary", description: "The PDF, at most 20 MiB." }),
      title: z.string().nullish().describe("Defaults to the file name."),
    })
    .describe(
      "A PDF upload: `file` and an optional `title`. Only its schema is used; [`read_upload`] reads the form.",
    ) satisfies z.ZodType<Doc<UploadFormT>>,
);

// Answers: zod schemas for the document, checked against the module's types.

const S_Phase = registry.register("Phase", PhaseSchema.describe("Where an installation stands."));
const S_RecipientStatus = registry.register("RecipientStatus", RecipientStatusSchema);

const S_Certificate = registry.register(
  "Certificate",
  z
    .object({
      source: z.string().describe("`self_signed` or `custom`."),
      subject: z.string(),
      issuer: z.string(),
      not_after: z.string(),
      sha256: z.string().describe("SHA-256 of the certificate, hex."),
    })
    .describe("The certificate as admins see it.") satisfies z.ZodType<CertificateT>,
);

const S_Problem = registry.register(
  "Problem",
  z
    .object({ code: z.string(), message: z.string(), hint: z.string() })
    .describe("A problem an admin can fix.") satisfies z.ZodType<ProblemT>,
);

// `Smtp` as `AdminStatus` answers it: without the password, which is never shown.
const S_Smtp = registry.register(
  "Smtp",
  z
    .strictObject({
      host: z.string(),
      port: u16(),
      from_address: z.string(),
      from_name: z.string().nullish(),
      secure: z
        .boolean()
        .optional()
        .describe("Implicit TLS (port 465); otherwise STARTTLS when the server offers it."),
      username: z.string().nullish(),
    })
    .describe("An SMTP server for the engine's mail.") satisfies z.ZodType<
    Doc<Omit<SmtpT, "password" | "secure">> & { secure?: boolean }
  >,
);

const S_AdminStatus = registry.register(
  "AdminStatus",
  z
    .object({
      phase: S_Phase,
      enabled: z.boolean(),
      image: z.string().describe("The pinned engine image."),
      health: z.string().describe("`ready`, `starting`, `stopped` or `missing`."),
      people: i64().describe("How many people have a signing account."),
      certificate: S_Certificate.nullish(),
      error: z.string().nullish(),
      hook_url: z.string().nullish().describe("Where the engine sends its webhooks."),
      problem: S_Problem.nullish(),
      public_url: z.string().nullish(),
      smtp: S_Smtp.describe("SMTP server the engine mails through; the password is never shown.").nullish(),
      step: z.string().nullish().describe("What an installation is doing now."),
    })
    .describe("Sign as an admin sees it.") satisfies z.ZodType<
    Doc<Omit<AdminStatusT, "smtp">> & { smtp?: z.output<typeof S_Smtp> | null }
  >,
);

const S_AuditActor = registry.register(
  "AuditActor",
  z.object({ email: z.string().nullish(), name: z.string().nullish() }) satisfies z.ZodType<Doc<AuditActorT>>,
);

/** `AuditEntry`, inlined in `List_AuditEntry` as utoipa wrote it. */
const AuditEntry = z.object({
  at: z.string(),
  type: z.string(),
  summary: z.string(),
  actor: S_AuditActor,
  ip: z.string().nullish(),
  user_agent: z.string().nullish(),
}) satisfies z.ZodType<Doc<AuditEntryT>>;
registry.register("AuditEntry", AuditEntry);

const S_Can = registry.register(
  "Can",
  z
    .object({ read: z.boolean(), write: z.boolean(), admin: z.boolean() })
    .describe("What you may do.") satisfies z.ZodType<CanT>,
);

const S_Counts = registry.register(
  "Counts",
  z
    .object({ draft: u64(), pending: u64(), completed: u64(), declined: u64(), voided: u64() })
    .describe("How many of your documents have each status.") satisfies z.ZodType<Doc<CountsT>>,
);

const S_Field = registry.register(
  "Field",
  z.object({
    id: z.string(),
    recipient_id: z.string(),
    type: S_FieldType,
    page: i64(),
    x: f64Num(),
    y: f64Num(),
    width: f64Num(),
    height: f64Num(),
    required: z.boolean(),
    options: z.array(z.string()),
    label: z.string().nullish(),
    placeholder: z.string().nullish(),
    value: z.string().nullish(),
  }) satisfies z.ZodType<Doc<FieldT>>,
);

const S_Recipient = registry.register(
  "Recipient",
  z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    role: S_Role,
    status: S_RecipientStatus,
    order: i64().nullish(),
    rejection_reason: z.string().nullish(),
    signed_at: z.string().nullish(),
    signing_url: z.string().nullish(),
  }) satisfies z.ZodType<Doc<RecipientT>>,
);

const S_Person = registry.register(
  "Person",
  z.object({ name: z.string(), email: z.string(), person_id: z.uuid().nullish() }) satisfies z.ZodType<Doc<PersonT>>,
);

/** `Share`, inlined in `List_Share` as utoipa wrote it. */
const Share = z.object({
  id: z.uuid(),
  url: z.string(),
  created_at: z.string(),
  expires_at: z.string(),
  created_by: S_Person,
  views: i32(),
  revoked_at: z.string().nullish(),
}) satisfies z.ZodType<Doc<ShareT>>;
const S_Share = registry.register("Share", Share);

const S_StoredFile = registry.register(
  "StoredFile",
  z.object({
    kind: z.string().describe("`signed` or `certificate`."),
    size: i64(),
    sha256: z.string(),
    stored_at: z.string(),
  }) satisfies z.ZodType<StoredFileT>,
);

const S_Document = registry.register(
  "Document",
  z.object({
    id: z.string(),
    title: z.string(),
    status: S_DocumentStatus,
    sender: S_Person,
    recipients: z.array(S_Recipient),
    fields: z.array(S_Field),
    signing_order: S_SigningOrder,
    distribution: S_Distribution,
    source: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
    stored: z.array(S_StoredFile),
    shares: z.array(S_Share),
    completed_at: z.string().nullish(),
    message: z.string().nullish(),
    page_count: i64().nullish(),
    redirect_url: z.string().nullish(),
    subject: z.string().nullish(),
    template_id: z.string().nullish(),
  }) satisfies z.ZodType<Doc<DocumentT>>,
);

const S_RecipientBrief = registry.register(
  "RecipientBrief",
  z
    .object({ id: z.string(), name: z.string(), email: z.string(), role: S_Role, status: S_RecipientStatus })
    .describe("A recipient in a list.") satisfies z.ZodType<RecipientBriefT>,
);

/** `DocumentSummary`, inlined in `Items_DocumentSummary` as utoipa wrote it. */
const DocumentSummary = z.object({
  id: z.string(),
  title: z.string(),
  status: S_DocumentStatus,
  sender: S_Person,
  recipients: z.array(S_RecipientBrief),
  signing_order: S_SigningOrder,
  distribution: S_Distribution,
  source: z.string().describe("`upload`, `template` or `public_link`."),
  created_at: z.string(),
  updated_at: z.string(),
  completed_at: z.string().nullish(),
  template_id: z.string().nullish(),
}) satisfies z.ZodType<Doc<DocumentSummaryT>>;
registry.register("DocumentSummary", DocumentSummary);

const S_EncodedFile = registry.register(
  "EncodedFile",
  z
    .object({
      filename: z.string(),
      content_type: z.string(),
      size: usize(),
      sha256: z.string(),
      content_base64: z.string(),
    })
    .describe("A PDF as JSON.") satisfies z.ZodType<EncodedFileT>,
);

const S_You = registry.register(
  "You",
  z.object({ ready: z.boolean() }).describe("Whether you have an account in the engine.") satisfies z.ZodType<YouT>,
);

const S_Info = registry.register(
  "Info",
  z
    .object({
      status: z.string().describe("`installing`, `running`, `stopped` or `failed`."),
      enabled: z.boolean(),
      email: z.boolean().describe("Whether the server can email recipients (distribution email)."),
      you: S_You,
      can: S_Can,
      counts: S_Counts.nullish(),
      public_url: z.string().nullish().describe("Where recipients open signing links."),
    })
    .describe("Sign for its users.") satisfies z.ZodType<Doc<InfoT>>,
);

const S_Items_DocumentSummary = registry.register(
  "Items_DocumentSummary",
  z
    .object({ items: z.array(DocumentSummary), next_cursor: z.string().nullish() })
    .describe("`{items, next_cursor}`.") satisfies z.ZodType<Doc<Items<DocumentSummaryT>>>,
);

const S_PublicLink = registry.register(
  "PublicLink",
  z.object({ url: z.string(), enabled: z.boolean(), recipient_id: z.string() }) satisfies z.ZodType<PublicLinkT>,
);

const S_TemplateRecipient = registry.register(
  "TemplateRecipient",
  z
    .object({ id: z.string(), name: z.string(), email: z.string(), role: S_Role, order: i64().nullish() })
    .describe("A template recipient in a list.") satisfies z.ZodType<Doc<TemplateRecipientT>>,
);

/** `TemplateSummary`, inlined in `Items_TemplateSummary` as utoipa wrote it. */
const TemplateSummary = z.object({
  id: z.string(),
  title: z.string(),
  recipients: z.array(S_TemplateRecipient),
  created_at: z.string(),
  updated_at: z.string(),
  public_link: S_PublicLink.nullish(),
}) satisfies z.ZodType<Doc<TemplateSummaryT>>;
registry.register("TemplateSummary", TemplateSummary);

const S_Items_TemplateSummary = registry.register(
  "Items_TemplateSummary",
  z
    .object({ items: z.array(TemplateSummary), next_cursor: z.string().nullish() })
    .describe("`{items, next_cursor}`.") satisfies z.ZodType<Doc<Items<TemplateSummaryT>>>,
);

/** `Link`, inlined (with its description) in `List_Link` as utoipa wrote it. */
const Link = z
  .object({
    recipient_id: z.string(),
    name: z.string(),
    email: z.string(),
    role: S_Role,
    status: S_RecipientStatus,
    url: z.string(),
  })
  .describe("One recipient's signing link.") satisfies z.ZodType<LinkT>;
registry.register("Link", Link);

const Waiting = z
  .object({
    document_id: z.string(),
    title: z.string(),
    sender: S_Person,
    recipient_id: z.string(),
    role: S_Role,
    status: S_RecipientStatus,
    url: z.string().describe("The same signing link the recipient's email holds."),
    sent_at: z.string(),
  })
  .describe("A sent document waiting for the signed-in person's signature, with their own signing link.") satisfies z.ZodType<
  Doc<WaitingT>
>;
registry.register("Waiting", Waiting);

const S_List_Waiting = registry.register(
  "List_Waiting",
  z.object({ items: z.array(Waiting) }).describe("`{items}` without paging.") satisfies z.ZodType<Doc<List<WaitingT>>>,
);

const S_List_AuditEntry = registry.register(
  "List_AuditEntry",
  z.object({ items: z.array(AuditEntry) }).describe("`{items}` without paging.") satisfies z.ZodType<
    Doc<List<AuditEntryT>>
  >,
);

const S_List_Link = registry.register(
  "List_Link",
  z.object({ items: z.array(Link) }).describe("`{items}` without paging.") satisfies z.ZodType<List<LinkT>>,
);

const S_List_Share = registry.register(
  "List_Share",
  z.object({ items: z.array(Share) }).describe("`{items}` without paging.") satisfies z.ZodType<Doc<List<ShareT>>>,
);

const S_Reminded = registry.register(
  "Reminded",
  z.object({ reminded: z.array(z.string()) }).describe("`{reminded}`.") satisfies z.ZodType<RemindedT>,
);

const S_Synced = registry.register(
  "Synced",
  z.object({ people: usize() }).describe("`{people}`.") satisfies z.ZodType<SyncedT>,
);

const S_Template = registry.register(
  "Template",
  z.object({
    id: z.string(),
    title: z.string(),
    recipients: z.array(S_TemplateRecipient),
    created_at: z.string(),
    updated_at: z.string(),
    fields: z.array(S_Field),
    signing_order: S_SigningOrder,
    page_count: i64().nullish(),
    public_link: S_PublicLink.nullish(),
  }) satisfies z.ZodType<Doc<TemplateT>>,
);

// Operations.

const DocumentId = z.object({ id: z.string().openapi({ param: { description: "Document id" } }) });
const TemplateId = z.object({ id: z.string().openapi({ param: { description: "Template id" } }) });

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/admin/certificate",
  tags: ["sign"],
  summary: "Show the certificate completed documents are signed with",
  description: "Shows the signing certificate: self_signed (made for this server on install) or custom (from a certificate authority), its subject, issuer, expiry and SHA-256.",
  operationId: "sign.admin_certificate_get",
  responses: {
    "200": { description: "The certificate", content: { "application/json": { schema: S_Certificate } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/sign/admin/certificate",
  tags: ["sign"],
  summary: "Sign with a certificate from a certificate authority",
  description: "Replaces the self-signed signing certificate with a PKCS#12 file (p12_base64) and its passphrase, such as a document-signing certificate from a certificate authority, so PDF readers trust signed documents. Restarts the engine.",
  operationId: "sign.admin_certificate_set",
  request: {
    body: {
      content: {
        "application/json": { schema: S_CertificateBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The new certificate", content: { "application/json": { schema: S_Certificate } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/sign/admin/certificate",
  tags: ["sign"],
  summary: "Go back to a new self-signed certificate",
  description: "Replaces the signing certificate with a new self-signed one and restarts the engine. Documents signed before keep the signature they have.",
  operationId: "sign.admin_certificate_reset",
  "x-omz-destructive": true,
  responses: {
    "200": { description: "The new certificate", content: { "application/json": { schema: S_Certificate } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/admin/disable",
  tags: ["sign"],
  summary: "Stop Sign; its data stays",
  description: "Stops the signing engine: signing links stop working until sign.admin_enable. Documents and templates stay.",
  operationId: "sign.admin_disable",
  "x-omz-destructive": true,
  responses: {
    "200": { description: "Sign", content: { "application/json": { schema: S_AdminStatus } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/admin/enable",
  tags: ["sign"],
  summary: "Start Sign again after sign.admin_disable",
  description: "Starts the signing engine again and waits until it answers. Documents, templates and links are as they were.",
  operationId: "sign.admin_enable",
  responses: {
    "200": { description: "Sign", content: { "application/json": { schema: S_AdminStatus } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/admin/install",
  tags: ["sign"],
  summary: "Install Sign; it runs in the background",
  description: "Installs Sign: a database and role of its own, a self-signed signing certificate, the signing engine on K3s and its host, then a signing account for every person. It runs in the background; sign.admin_status follows it.",
  operationId: "sign.admin_install",
  responses: {
    "202": { description: "Installing", content: { "application/json": { schema: S_AdminStatus } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/admin/reconfigure",
  tags: ["sign"],
  summary: "Apply Sign's address, certificate, SMTP server and webhook address again",
  description: "Restarts the signing engine with the current domain, certificate and settings. Give hook_url to send webhooks elsewhere (empty: the daemon's own address), public_url when recipients reach the Sign host at another address (a port forward or a proxy; empty: automatic), and smtp {host, port, username, password, secure, from_address, from_name} to email recipients ({} forgets it).",
  operationId: "sign.admin_reconfigure",
  request: {
    body: {
      content: {
        "application/json": { schema: S_Reconfigure },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Sign", content: { "application/json": { schema: S_AdminStatus } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/admin/remove",
  tags: ["sign"],
  summary: "Remove the signing engine and its host; the data stays",
  description: "Removes the signing engine and its host. Its database, certificate and people's accounts stay, so installing again brings every document back.",
  operationId: "sign.admin_remove",
  "x-omz-destructive": true,
  responses: {
    "200": { description: "Sign", content: { "application/json": { schema: S_AdminStatus } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/admin/status",
  tags: ["sign"],
  summary: "Show whether Sign is installed and running",
  description: "Shows the installation phase and step, the engine's health and pinned image, where signing links open, where webhooks go, the SMTP server, how many people have a signing account, the signing certificate and any problem.",
  operationId: "sign.admin_status",
  responses: {
    "200": { description: "Sign", content: { "application/json": { schema: S_AdminStatus } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/admin/sync",
  tags: ["sign"],
  summary: "Make a signing account for everyone now",
  description: "Makes the signing account of every active person who has none yet (otherwise made on their first Sign call) and answers how many people have one. People who left lose theirs within a minute either way.",
  operationId: "sign.admin_sync",
  responses: {
    "200": { description: "How many people have an account", content: { "application/json": { schema: S_Synced } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/documents",
  tags: ["sign"],
  summary: "List your documents out for signature",
  description: "Lists the documents you sent or drafted, newest first, each with its status and every recipient's status. Filter with status (draft, pending, completed, declined, voided) and q (words in the title); page with limit and cursor.",
  operationId: "sign.documents_list",
  request: {
    query: ListQuerySchema,
  },
  responses: {
    "200": { description: "A page of documents", content: { "application/json": { schema: S_Items_DocumentSummary } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/documents",
  tags: ["sign"],
  summary: "Upload a PDF as a new draft",
  description: "Uploads a PDF (multipart field file, at most 20 MiB; optional title) as a new draft document. Then add recipients (sign.recipients_set), place fields (sign.fields_set) and send it (sign.documents_send).",
  operationId: "sign.documents_create",
  request: {
    body: {
      content: {
        "multipart/form-data": { schema: S_UploadForm },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The new draft", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/documents/{id}",
  tags: ["sign"],
  summary: "Show a document with its recipients and fields",
  description: "Shows one of your documents: status, each recipient with role, signing order, status and their own signing link (once sent), every field, the signed copies OMZ keeps once it completes, and its share links.",
  operationId: "sign.documents_get",
  request: {
    params: DocumentId,
  },
  responses: {
    "200": { description: "The document", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/sign/documents/{id}",
  tags: ["sign"],
  summary: "Delete a document that is not out for signature",
  description: "Deletes a draft, or removes a completed, declined or voided document from your list. A pending document must be voided first (sign.documents_void). Copies OMZ kept and its share links go too.",
  operationId: "sign.documents_delete",
  request: {
    params: DocumentId,
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/sign/documents/{id}",
  tags: ["sign"],
  summary: "Change a draft's title and settings",
  description: "Changes a draft's title, email subject and message, signing order (parallel or sequential), distribution (link: you share each signing link yourself; email), redirect_url after signing and email reminders. Drafts only.",
  operationId: "sign.documents_update",
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_UpdateBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The document", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/documents/{id}/audit",
  tags: ["sign"],
  summary: "A document's audit trail",
  description: "Lists what happened to the document, oldest first: created, sent, opened, each field filled, each recipient completing or declining, completed or voided, with who did it, when, and from which address and browser.",
  operationId: "sign.documents_audit",
  request: {
    params: DocumentId,
  },
  responses: {
    "200": { description: "The audit trail", content: { "application/json": { schema: S_List_AuditEntry } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/sign/documents/{id}/fields",
  tags: ["sign"],
  summary: "Place a draft's fields",
  description: "Replaces a draft's fields: type (signature, initials, name, email, date, text, number, checkbox, radio, dropdown), the recipient (recipient_id or recipient_email), page (1-based) and x, y, width, height as percent of the page, required, label, placeholder and options (choices of checkbox, radio and dropdown).",
  operationId: "sign.fields_set",
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_FieldsBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The document", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/documents/{id}/file",
  tags: ["sign"],
  summary: "Download a document's PDF",
  description: "Downloads the original PDF, the signed PDF (completed documents; digitally signed) or the signing certificate (the audit summary). encoding=base64 answers JSON with filename, size, sha256 and content_base64, for agents.",
  operationId: "sign.documents_file",
  request: {
    params: DocumentId,
    query: FileQuerySchema,
  },
  responses: {
    "200": { description: "The PDF as JSON, with encoding=base64", content: { "application/json": { schema: S_EncodedFile } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/documents/{id}/links",
  tags: ["sign"],
  summary: "Each recipient's signing link",
  description: "Lists each recipient's own signing link of a sent document, to paste into a chat, a text message or an email yourself. Anyone holding a link signs as that recipient, so send each only to its recipient.",
  operationId: "sign.documents_links",
  request: {
    params: DocumentId,
  },
  responses: {
    "200": { description: "The links", content: { "application/json": { schema: S_List_Link } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/sign/documents/{id}/recipients",
  tags: ["sign"],
  summary: "Set a draft's recipients",
  description: "Replaces a draft's recipients with the list given: name, email, role (signer, approver, viewer, cc) and order (1-based, for a sequential signing order). Keep a recipient's id to keep their fields; a recipient left out is removed.",
  operationId: "sign.recipients_set",
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_RecipientsBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The document", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/documents/{id}/remind",
  tags: ["sign"],
  summary: "Email a reminder to recipients who have not signed",
  description: "Emails the signing request again to the recipients given (default: everyone who has not signed). Only for documents sent by email; for link distribution share the link again (sign.documents_links).",
  operationId: "sign.documents_remind",
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_RemindBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Who was reminded", content: { "application/json": { schema: S_Reminded } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/documents/{id}/send",
  tags: ["sign"],
  summary: "Send a draft out for signature",
  description: "Sends a draft. With distribution link (the default) nobody is emailed: the answer holds each recipient's signing_url, to paste anywhere. With email the engine mails each recipient their link (needs SMTP, see sign.info email).",
  operationId: "sign.documents_send",
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_SendBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The document, out for signature", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/documents/{id}/shares",
  tags: ["sign"],
  summary: "List a document's share links",
  description: "Lists the links to a completed document's signed PDF: each url (anyone holding it can view and download the PDF), when it expires, whether it was revoked, who made it and how often it was opened.",
  operationId: "sign.shares_list",
  request: {
    params: DocumentId,
  },
  responses: {
    "200": { description: "The share links", content: { "application/json": { schema: S_List_Share } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/documents/{id}/shares",
  tags: ["sign"],
  summary: "Make a link to a completed document's signed PDF",
  description: "Makes a link anyone can open to view and download the signed PDF of a completed document, without signing in, until it expires (expires_in_days 1 to 90, default 7) or you revoke it (sign.shares_revoke).",
  operationId: "sign.shares_create",
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_ShareBody },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The share link", content: { "application/json": { schema: S_Share } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/documents/{id}/void",
  tags: ["sign"],
  summary: "Void a document out for signature",
  description: "Cancels a pending document: its signing links stop working and nobody can sign it any more. The reason is kept in the audit trail. The document stays in your list as voided.",
  operationId: "sign.documents_void",
  "x-omz-destructive": true,
  request: {
    params: DocumentId,
    body: {
      content: {
        "application/json": { schema: S_VoidBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The voided document", content: { "application/json": { schema: S_Document } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/waiting",
  tags: ["sign"],
  summary: "Documents waiting for your signature",
  description: "Lists the documents out for signature where you are a recipient (matched by your email) and have not signed or declined yet, from every sender, each with your own signing link: the same link your email holds.",
  operationId: "sign.waiting_list",
  responses: {
    "200": { description: "Documents waiting for you", content: { "application/json": { schema: S_List_Waiting } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/info",
  tags: ["sign"],
  summary: "Whether Sign runs, where signing links open and what you may do",
  description: "Says whether Sign is installed and running, the address recipients open signing links at, whether email distribution works, whether your signing account exists, your permissions and how many of your documents are drafts, pending, completed, declined and voided. 404 sign_not_installed before an admin installs it.",
  operationId: "sign.info",
  responses: {
    "200": { description: "Sign", content: { "application/json": { schema: S_Info } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/sign/shares/{share_id}",
  tags: ["sign"],
  summary: "Revoke a share link",
  description: "Stops a share link from working at once. The link stays listed as revoked; the document and its PDFs are not touched. Only the person who made the link, or someone who can see the document, may revoke it.",
  operationId: "sign.shares_revoke",
  request: {
    params: z.object({ share_id: z.uuid().openapi({ param: { description: "Share link id" } }) }),
  },
  responses: {
    "204": { description: "Revoked" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/templates",
  tags: ["sign"],
  summary: "List your templates",
  description: "Lists your templates, newest first, with their recipient slots and whether each has a public link. Filter with q (words in the title); page with limit and cursor.",
  operationId: "sign.templates_list",
  request: {
    query: PagingSchema,
  },
  responses: {
    "200": { description: "A page of templates", content: { "application/json": { schema: S_Items_TemplateSummary } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/templates",
  tags: ["sign"],
  summary: "Upload a PDF as a new template",
  description: "Uploads a PDF (multipart field file, at most 20 MiB; optional title) as a new template. Then give it recipient slots (sign.template_recipients_set; names and emails may stay empty), place fields (sign.template_fields_set) and use it.",
  operationId: "sign.templates_create",
  request: {
    body: {
      content: {
        "multipart/form-data": { schema: S_UploadForm },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The new template", content: { "application/json": { schema: S_Template } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/templates/{id}",
  tags: ["sign"],
  summary: "Show a template",
  description: "Shows a template: its recipient slots with roles and order, every field, the signing order and its public link (the url anyone can open to fill in and sign, and whether it is on).",
  operationId: "sign.templates_get",
  request: {
    params: TemplateId,
  },
  responses: {
    "200": { description: "The template", content: { "application/json": { schema: S_Template } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/sign/templates/{id}",
  tags: ["sign"],
  summary: "Delete a template",
  description: "Deletes a template and turns off its public link. Documents already made from it stay as they are, with their signatures and audit trails.",
  operationId: "sign.templates_delete",
  request: {
    params: TemplateId,
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/sign/templates/{id}",
  tags: ["sign"],
  summary: "Rename a template or change its signing order",
  description: "Changes a template's title and its signing order (parallel: everyone at once; sequential: one after the other in the recipients' order). Documents already made from it keep theirs.",
  operationId: "sign.templates_update",
  request: {
    params: TemplateId,
    body: {
      content: {
        "application/json": { schema: S_TemplateUpdate },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The template", content: { "application/json": { schema: S_Template } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/sign/templates/{id}/fields",
  tags: ["sign"],
  summary: "Place a template's fields",
  description: "Replaces a template's fields, each for one recipient slot (recipient_id or recipient_email), with type, page and x, y, width, height as percent of the page, as sign.fields_set does for a document.",
  operationId: "sign.template_fields_set",
  request: {
    params: TemplateId,
    body: {
      content: {
        "application/json": { schema: S_FieldsBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The template", content: { "application/json": { schema: S_Template } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/sign/templates/{id}/file",
  tags: ["sign"],
  summary: "Download a template's PDF",
  description: "Downloads the PDF a template was made from, for placing its fields. encoding=base64 answers JSON with filename, size, sha256 and content_base64, for agents.",
  operationId: "sign.templates_file",
  request: {
    params: TemplateId,
    query: TemplateFileQuerySchema,
  },
  responses: {
    "200": { description: "The PDF as JSON, with encoding=base64", content: { "application/json": { schema: S_EncodedFile } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/templates/{id}/public-link",
  tags: ["sign"],
  summary: "Make a public 'anyone with the link can sign' link",
  description: "Makes the template's public link: anyone who opens it types their name and email into the given signer slot, signs, and a new document is made and completed for them. For one-off forms; other slots must have real recipients.",
  operationId: "sign.public_link_create",
  request: {
    params: TemplateId,
    body: {
      content: {
        "application/json": { schema: S_LinkBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The public link", content: { "application/json": { schema: S_PublicLink } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/sign/templates/{id}/public-link",
  tags: ["sign"],
  summary: "Delete a template's public link",
  description: "Deletes the public link: its address stops working for good. A new public link gets a new address. The template and documents already signed through the link stay.",
  operationId: "sign.public_link_delete",
  request: {
    params: TemplateId,
  },
  responses: {
    "204": { description: "Deleted" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/sign/templates/{id}/public-link",
  tags: ["sign"],
  summary: "Turn a template's public link on or off",
  description: "Turns the public link on or off without changing its address: while off, opening it shows nothing to sign. Documents already signed through it stay.",
  operationId: "sign.public_link_update",
  request: {
    params: TemplateId,
    body: {
      content: {
        "application/json": { schema: S_ToggleBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The public link", content: { "application/json": { schema: S_PublicLink } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/sign/templates/{id}/recipients",
  tags: ["sign"],
  summary: "Set a template's recipient slots",
  description: "Replaces a template's recipient slots: role (signer, approver, viewer, cc), order, and a name and email that may be placeholders such as Client and client@example.com, replaced when the template is used. Keep ids to keep fields.",
  operationId: "sign.template_recipients_set",
  request: {
    params: TemplateId,
    body: {
      content: {
        "application/json": { schema: S_RecipientsBody },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The template", content: { "application/json": { schema: S_Template } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/sign/templates/{id}/use",
  tags: ["sign"],
  summary: "Make a document from a template",
  description: "Makes a new document from a template, each recipient slot filled with a real name and email, as a draft or, with send true, sent at once (distribution link by default: the answer holds every signing_url).",
  operationId: "sign.templates_use",
  request: {
    params: TemplateId,
    body: {
      content: {
        "application/json": { schema: S_UseBody },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The new document", content: { "application/json": { schema: S_Document } } },
  },
});

registerNda(registry, S_Document);

export function openapi(): OpenApi {
  const doc = moduleOpenApi(registry, {
    title: "omz-sign",
    description:
      "Omegastar Zero Sign module: runs Documenso Community Edition as a separate service and serves the Sign API",
  });
  // utoipa's `$ref`s to `Kind` and `Encoding` had no component behind them.
  const schemas = doc.components?.schemas as Record<string, unknown> | undefined;
  if (schemas !== undefined) {
    delete schemas.Kind;
    delete schemas.Encoding;
  }
  return doc;
}
