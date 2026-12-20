# Sign wire contract

The Sign module (`server/src/modules/sign`, app `app/src/modules/sign`) puts documents out for electronic signature.
The engine is Documenso Community Edition, run unmodified from its official image on K3s. People use the OMZ
screens and the `sign.*` operations, which the MCP server (`sign_*` tools) and the CLI (`omzero sign …`) also
offer. Documenso's own screens are not shown to people; recipients sign on its signing pages, at the links below.

Every operation lives under `/api/v1/sign`, has the tag `sign` and an operation id `sign.<verb>`.
Errors use [errors.md](errors.md).

Lists use keyset pagination: `?limit=` (1-100, default 50) and `?cursor=`, answering
`Items<T> = {items: T[], next_cursor: string|null}`.

## Permissions

| Permission | Grants |
|---|---|
| `sign:read` | `sign.info`, own documents and templates: list, get, files, audit trail, links |
| `sign:write` | create, edit, send, remind, void and delete documents; templates and their public links; share links |
| `sign:admin` | the `sign.admin_*` operations; editing, deleting and resetting the NDA and MNDA; the NDA settings |

Admins hold every permission. Each person with any `sign:*` permission gets a Documenso account and API token
that the server keeps (never shown). Every call reaches Documenso as the caller, so its audit trail names them.

## Shapes

```ts
type Role = "signer" | "approver" | "viewer" | "cc";
type DocumentStatus = "draft" | "pending" | "completed" | "declined" | "voided";
// waiting: a sequential signing order has not reached them yet; sent: their link works, not opened yet.
type RecipientStatus = "draft" | "waiting" | "sent" | "viewed" | "signed" | "declined";
type FieldType = "signature" | "initials" | "name" | "email" | "date" | "text" | "number"
               | "checkbox" | "radio" | "dropdown";
type Distribution = "link" | "email";   // link: nobody is emailed; you share each signing link yourself.
type SigningOrder = "parallel" | "sequential";

interface Person { person_id: string | null; name: string; email: string }

interface Recipient {
  id: string;                 // Documenso's recipient id, as a string
  name: string;
  email: string;
  role: Role;
  order: number | null;       // 1-based position when signing_order is sequential
  status: RecipientStatus;
  signing_url: string | null; // per-recipient link once the document is sent (signer/approver/viewer)
  signed_at: string | null;   // RFC 3339
  rejection_reason: string | null;
}

interface Field {
  id: string;
  recipient_id: string;
  type: FieldType;
  page: number;               // 1-based
  x: number; y: number;       // top-left corner, percent of the page width / height (0-100)
  width: number; height: number;  // percent of the page width / height
  required: boolean;
  label: string | null;
  placeholder: string | null;
  options: string[];          // radio, dropdown, checkbox: the choices (checkbox: one label per box)
  value: string | null;       // what the recipient entered, once signed
}

interface DocumentSummary {
  id: string;                 // opaque
  title: string;
  status: DocumentStatus;
  sender: Person;
  recipients: Array<Pick<Recipient, "id" | "name" | "email" | "role" | "status">>;
  signing_order: SigningOrder;
  distribution: Distribution;
  source: "upload" | "template" | "public_link";
  template_id: string | null;
  created_at: string; updated_at: string; completed_at: string | null;
}

interface Document extends DocumentSummary {
  recipients: Recipient[];
  fields: Field[];
  page_count: number | null;
  subject: string | null;     // email subject and message, when distribution is email
  message: string | null;
  redirect_url: string | null;
  stored: StoredFile[];       // copies kept by OMZ once completed: the signed PDF and the certificate
  shares: Share[];
}

interface StoredFile { kind: "signed" | "certificate"; size: number; sha256: string; stored_at: string }

interface Share {
  id: string;
  url: string;                // public: anyone with it can view and download the signed PDF until it expires
  created_at: string; expires_at: string; revoked_at: string | null;
  created_by: Person; views: number;
}

interface AuditEntry {
  at: string;
  type: string;               // Documenso's audit type, e.g. DOCUMENT_CREATED, DOCUMENT_OPENED, DOCUMENT_RECIPIENT_COMPLETED
  summary: string;            // one readable line: "Ada Lovelace signed"
  actor: { name: string | null; email: string | null };
  ip: string | null;
  user_agent: string | null;
}

interface TemplateSummary {
  id: string; title: string;
  recipients: Array<Pick<Recipient, "id" | "name" | "email" | "role" | "order">>;
  public_link: PublicLink | null;
  created_at: string; updated_at: string;
}
interface Template extends TemplateSummary { fields: Field[]; page_count: number | null; signing_order: SigningOrder }

interface PublicLink {          // Documenso direct template link: anyone with it fills in one recipient and signs
  url: string; enabled: boolean; recipient_id: string;
}
```

Recipient input: `{id?: string, name: string, email: string, role: Role, order?: number}`.
Field input: `{id?: string, recipient_id?: string, recipient_email?: string, type, page, x, y, width, height,
required?: boolean, label?: string, placeholder?: string, options?: string[]}`.
One of `recipient_id` or `recipient_email` names the recipient.

## Operations

| Op | Route | Body / query | Answer |
|---|---|---|---|
| `sign.info` | GET `/info` | | `Info` (below); 404 `sign_not_installed` before install |
| `sign.documents_list` | GET `/documents` | `status?`, `q?`, `limit`, `cursor` | `Items<DocumentSummary>`, newest first |
| `sign.documents_create` | POST `/documents` | multipart: `file` (PDF, ≤ 20 MiB), `title?` | 201 `Document` (draft) |
| `sign.documents_get` | GET `/documents/{id}` | | `Document` |
| `sign.documents_update` | PATCH `/documents/{id}` | `{title?, subject?, message?, signing_order?, distribution?, redirect_url?, remind_every_days?}` | `Document`; draft only |
| `sign.documents_delete` | DELETE `/documents/{id}` | | 204; a draft is deleted, a sent one must be voided first (409 `sign_not_draft`) |
| `sign.recipients_set` | PUT `/documents/{id}/recipients` | `{recipients: RecipientInput[]}` (replaces the list) | `Document`; draft only |
| `sign.fields_set` | PUT `/documents/{id}/fields` | `{fields: FieldInput[]}` (replaces the list) | `Document`; draft only |
| `sign.documents_send` | POST `/documents/{id}/send` | `{distribution?, subject?, message?}` | `Document` with each `signing_url` |
| `sign.documents_links` | GET `/documents/{id}/links` | | `{items: [{recipient_id, name, email, role, status, url}]}` |
| `sign.documents_remind` | POST `/documents/{id}/remind` | `{recipient_ids?: string[]}` | `{reminded: string[]}`; email only (409 `sign_link_only` when distribution is link) |
| `sign.documents_void` | POST `/documents/{id}/void` | `{reason?}` | `Document` (voided); pending only |
| `sign.documents_file` | GET `/documents/{id}/file` | `kind=original|signed|certificate`, `encoding=pdf|base64` | `application/pdf`, or JSON `{filename, content_type, size, sha256, content_base64}` |
| `sign.documents_audit` | GET `/documents/{id}/audit` | | `{items: AuditEntry[]}`, oldest first |
| `sign.waiting_list` | GET `/waiting` | | `{items: [{document_id, title, sender, recipient_id, role, status, url, sent_at}]}`: pending documents from every sender where you (by email, any case) are a recipient who has not signed or declined; `url` is your signing link |
| `sign.shares_list` | GET `/documents/{id}/shares` | | `{items: Share[]}` |
| `sign.shares_create` | POST `/documents/{id}/shares` | `{expires_in_days?: 1-90, default 7}` | 201 `Share`; completed documents only (409 `sign_not_completed`) |
| `sign.shares_revoke` | DELETE `/shares/{share_id}` | | 204 |
| `sign.templates_list` | GET `/templates` | `q?`, `limit`, `cursor` | `Items<TemplateSummary>` |
| `sign.templates_create` | POST `/templates` | multipart: `file`, `title?` | 201 `Template` |
| `sign.templates_get` | GET `/templates/{id}` | | `Template` |
| `sign.templates_update` | PATCH `/templates/{id}` | `{title?, signing_order?}` | `Template` |
| `sign.templates_delete` | DELETE `/templates/{id}` | | 204 |
| `sign.template_recipients_set` | PUT `/templates/{id}/recipients` | `{recipients: RecipientInput[]}`; names/emails may be placeholders | `Template` |
| `sign.template_fields_set` | PUT `/templates/{id}/fields` | `{fields: FieldInput[]}` | `Template` |
| `sign.templates_file` | GET `/templates/{id}/file` | `encoding=pdf|base64` | the template's PDF, as `sign.documents_file` |
| `sign.templates_use` | POST `/templates/{id}/use` | `{title?, recipients: [{id, name, email}], send?: bool, distribution?}` | 201 `Document` |
| `sign.public_link_create` | POST `/templates/{id}/public-link` | `{recipient_id}` | `PublicLink`; the recipient must be a signer |
| `sign.public_link_update` | PATCH `/templates/{id}/public-link` | `{enabled: bool}` | `PublicLink` |
| `sign.public_link_delete` | DELETE `/templates/{id}/public-link` | | 204 |
| `sign.admin_status` | GET `/admin/status` | | `AdminStatus` |
| `sign.admin_install` | POST `/admin/install` | `{}` | 202 `AdminStatus`; runs in the background |
| `sign.admin_enable` | POST `/admin/enable` | | `AdminStatus` |
| `sign.admin_disable` | POST `/admin/disable` | | `AdminStatus`; data stays |
| `sign.admin_remove` | POST `/admin/remove` | | `AdminStatus`; data stays for a later install |
| `sign.admin_reconfigure` | POST `/admin/reconfigure` | `{hook_url?: string, public_url?: string, smtp?: Smtp | {}}` (empty URL = automatic; `{}` forgets SMTP) | `AdminStatus` |
| `sign.admin_sync` | POST `/admin/sync` | | `{people: number}`; provisions everyone with `sign:*` now |
| `sign.admin_certificate_get` | GET `/admin/certificate` | | `Certificate` |
| `sign.admin_certificate_set` | PUT `/admin/certificate` | `{p12_base64, passphrase}` | `Certificate`; a CA-issued certificate replaces the self-signed one |
| `sign.admin_certificate_reset` | DELETE `/admin/certificate` | | `Certificate`; a new self-signed one |

| `sign.nda_list` | GET `/nda` | | `{items: NdaDocument[], fields: [{key, label}]}` |
| `sign.nda_create` | POST `/nda` | `{kind, title?, html?}`; without `html`, the starter | 201 `NdaDocument`; 409 `sign_nda_exists` (sign:admin) |
| `sign.nda_get` | GET `/nda/{kind}` | | `NdaDocument`; 404 `sign_nda_missing` after a delete |
| `sign.nda_update` | PATCH `/nda/{kind}` | `{title?, html?}` | `NdaDocument` (sign:admin) |
| `sign.nda_delete` | DELETE `/nda/{kind}` | | 204 (sign:admin) |
| `sign.nda_reset` | POST `/nda/{kind}/reset` | | `NdaDocument` back to the starter, made again if deleted (sign:admin) |
| `sign.nda_preview` | POST `/nda/{kind}/preview` | `{title?, html?, values?}`; `encoding=pdf|base64` | `application/pdf`, or JSON `NdaPreview` |
| `sign.nda_send` | POST `/nda/{kind}/send` | `{counterparty_name, counterparty_email, counterparty_company, effective_date?, distribution?, subject?, message?}` | 201 `{document: Document, sent: NdaSent}` (sign:write) |
| `sign.nda_settings_get` | GET `/nda-settings` | | `NdaSettings` |
| `sign.nda_settings_set` | PUT `/nda-settings` | `{company?, signer_name?, signer_email?}`; empty clears | `NdaSettings` (sign:admin) |
| `sign.nda_sent_get` | GET `/documents/{id}/nda` | | `NdaSent`; 404 for a document not sent as an NDA |

Logs, backup and restore are the `services.*` operations with id `sign` (`omzero services backup --id sign`).

### NDA and MNDA

`kind` is `nda` (one-way: only the counterparty signs) or `mnda` (mutual: our signer and the counterparty sign).
There is at most one document of each kind. Each starts as the starter that ships with OMZ, loaded the first time
Sign is asked about NDAs; once deleted it stays deleted until created again.

Wording is HTML: `p`, `h1`-`h3`, `ul`, `ol`, `li`, `table` with `tr`, `td`, `th` and `colspan`, `strong`, `em`, `u`,
`a href` (http, https, mailto) and `br`. It may also hold a fill-in field `<span data-field="key"></span>`,
the signature block `<div data-signatures=""></div>` (once, at the top level) and a page break
`<div data-page-break=""></div>`. The server keeps nothing else and answers its canonical form. Field keys:
`counterparty_name`, `counterparty_company`, `counterparty_email`, `effective_date`, `our_signer`, `our_company`.
Wording without a signature block gets one at the end.

`nda_send` fills the fields, renders the PDF (US Letter) and makes the engine calls that `documents_create`,
`recipients_set`, `fields_set` and `documents_send` make. Each signer gets a signature, name, title (optional text),
email and date field on their column of the signature block.

Our signer is the NDA settings' signer, else the caller. Our company is the settings' company, else the workspace name
(`platform.workspace.name`). With neither, the answer is 409 `sign_nda_no_company`, whose message ends
"Set your company name in Sign > NDAs > Our company first." The app's send dialog shows that line before a send,
with a button to the setting for admins.

`distribution` defaults to `email` when the server has SMTP, else `link`. A send the engine refuses deletes its draft.
A PDF made from a starter carries the starter's attribution on every page, and says it was changed when the wording
differs from the starter.

```ts
interface NdaDocument {
  kind: "nda" | "mnda"; title: string; html: string;
  fields: string[];               // the field keys the wording uses
  starter: NdaStarter | null;     // null for wording of your own
  modified: boolean;              // differs from its starter
  version: number; updated_by: string | null; created_at: string; updated_at: string;
}
interface NdaStarter { id: string; title: string; work: string; license: string; license_url: string;
  attribution: string; source_url: string; files: { name: string; role: string; url: string; sha256: string }[] }
interface NdaSettings { company: string | null; signer_name: string | null; signer_email: string | null;
  company_default: string | null }   // the workspace name
interface NdaPreview { pdf_base64: string; pages: number;
  fields: { party: "us" | "counterparty"; type: string; page: number; x: number; y: number; width: number; height: number }[] }
interface NdaSent {               // frozen when sent; editing the wording never changes it
  document_id: string; kind: "nda" | "mnda"; title: string; html: string;
  values: Record<string, string>; starter: string | null; modified: boolean; version: number;
  pages: number; pdf_sha256: string; sent_by: string; sent_at: string;
}
```

```ts
interface Info {
  status: "installing" | "running" | "stopped" | "failed";
  enabled: boolean;
  public_url: string | null;      // where recipients open signing links
  email: boolean;                 // the server has SMTP, so distribution "email" works
  you: { ready: boolean };        // your Documenso account exists
  can: { read: boolean; write: boolean; admin: boolean };
  counts: { draft: number; pending: number; completed: number; declined: number; voided: number } | null;
}
interface AdminStatus {
  phase: "absent" | "installing" | "installed" | "failed";
  enabled: boolean; step: string | null; error: string | null;
  image: string; health: "ready" | "starting" | "stopped" | "missing" | "failed";
  public_url: string | null; hook_url: string | null; people: number;
  smtp: Smtp | null;
  certificate: Certificate | null;
  problem: { code: string; message: string; hint: string } | null;
}
interface Smtp { host: string; port: number; username: string | null; password?: string /* write-only */;
  secure: boolean; from_address: string; from_name: string | null }
interface Certificate { source: "self_signed" | "custom"; subject: string; issuer: string; not_after: string; sha256: string }
```

Error codes: 404 `sign_not_installed`, and 409 `sign_not_ready` while installing or off.
Other 409s: `sign_not_draft`, `sign_not_pending`, `sign_not_completed`, `sign_link_only`, `sign_busy`,
`sign_not_ready_to_send` for a signer without a field, `sign_nda_exists` and `sign_nda_no_company`.
404 `sign_nda_missing` names an NDA kind that was deleted.
422 `sign_invalid` comes with `error.fields`.
502 `sign_engine` means Documenso refused or failed, and its message carries Documenso's words.

## Not operations

- `GET /api/v1/sign/events`: server-sent events for open screens (`sign:read`). Event names
  `document.created|updated|sent|viewed|signed|completed|declined|voided|deleted`, data
  `{document_id, recipient_id?, actor_name?}`; `lagged` with the number missed. The app reloads what changed.
- `POST /api/v1/sign/hooks`: Documenso's webhooks (header `X-Documenso-Secret`).
  They turn into events, and into notifications to the sender (kind module, url `/sign/documents/<id>`)
  for viewed, signed, completed and declined.
- `GET /api/v1/sign/shared/{token}`: anonymous; the signed PDF of a share, inline (`?download=1` attaches it),
  404 once expired or revoked.

## Links

- Signing links are `<public_url>/sign/<recipient token>`; public links are `<public_url>/d/<token>`.
- `public_url`: with a domain, `https://sign.<domain>`; without one, the server's address on Sign's dedicated port
  (7446-7499, pinned certificate, so browsers warn). The server reverse-proxies that host to Documenso and serves only
  the recipient pages there: Documenso's sign-in, sign-up, password, settings, admin and API pages answer 404. A page
  opened under another name of the same host (its IP and port beside the domain) still signs: a same-origin `Origin`
  passes on as the canonical one.
- Share links are `<server public URL>/api/v1/sign/shared/<token>`.

## App routes

`/sign` documents, `/sign/waiting` documents waiting for your signature, `/sign/documents/<id>` detail, `/sign/documents/<id>/edit` field editor, `/sign/templates`,
`/sign/templates/<id>`, `/sign/templates/<id>/edit`, `/sign/nda` NDA and MNDA, `/sign/nda/<nda|mnda>` wording
(edited by sign:admin), `/sign/admin` (sign:admin).
