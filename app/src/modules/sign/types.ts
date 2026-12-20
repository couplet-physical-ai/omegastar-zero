// The Sign wire shapes, as contract/sign.md defines them.

export type Role = "signer" | "approver" | "viewer" | "cc";
export type DocumentStatus = "draft" | "pending" | "completed" | "declined" | "voided";
export type RecipientStatus = "draft" | "waiting" | "sent" | "viewed" | "signed" | "declined";
export type FieldType = "signature" | "initials" | "name" | "email" | "date" | "text" | "number" | "checkbox" | "radio" | "dropdown";
export type Distribution = "link" | "email";
export type SigningOrder = "parallel" | "sequential";
export type FileKind = "original" | "signed" | "certificate";

export interface Items<T> {
  items: T[];
  next_cursor: string | null;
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
  order: number | null;
  status: RecipientStatus;
  signing_url: string | null;
  signed_at: string | null;
  rejection_reason: string | null;
}

export interface Field {
  id: string;
  recipient_id: string;
  type: FieldType;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required: boolean;
  label: string | null;
  placeholder: string | null;
  options: string[];
  value: string | null;
}

export type RecipientBrief = Pick<Recipient, "id" | "name" | "email" | "role" | "status">;

export interface DocumentSummary {
  id: string;
  title: string;
  status: DocumentStatus;
  sender: Person;
  recipients: RecipientBrief[];
  signing_order: SigningOrder;
  distribution: Distribution;
  source: "upload" | "template" | "public_link";
  template_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface StoredFile {
  kind: "signed" | "certificate";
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

export interface SignDocument extends Omit<DocumentSummary, "recipients"> {
  recipients: Recipient[];
  fields: Field[];
  page_count: number | null;
  subject: string | null;
  message: string | null;
  redirect_url: string | null;
  stored: StoredFile[];
  shares: Share[];
}

export interface AuditEntry {
  at: string;
  type: string;
  summary: string;
  actor: { name: string | null; email: string | null };
  ip: string | null;
  user_agent: string | null;
}

export interface PublicLink {
  url: string;
  enabled: boolean;
  recipient_id: string;
}

export type TemplateRecipient = Pick<Recipient, "id" | "name" | "email" | "role" | "order">;

export interface TemplateSummary {
  id: string;
  title: string;
  recipients: TemplateRecipient[];
  public_link: PublicLink | null;
  created_at: string;
  updated_at: string;
}

export interface Template extends TemplateSummary {
  fields: Field[];
  page_count: number | null;
  signing_order: SigningOrder;
}

export interface RecipientInput {
  id?: string;
  name: string;
  email: string;
  role: Role;
  order?: number;
}

export interface FieldInput {
  id?: string;
  recipient_id?: string;
  recipient_email?: string;
  type: FieldType;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required?: boolean;
  label?: string;
  placeholder?: string;
  options?: string[];
}

export interface DocumentPatch {
  title?: string;
  subject?: string;
  message?: string;
  signing_order?: SigningOrder;
  distribution?: Distribution;
  redirect_url?: string;
  remind_every_days?: number;
}

export interface SendInput {
  distribution?: Distribution;
  subject?: string;
  message?: string;
}

export interface SigningLink {
  recipient_id: string;
  name: string;
  email: string;
  role: Role;
  status: RecipientStatus;
  url: string;
}

/** `sign.waiting_list`: a sent document waiting for your signature, with your own signing link. */
export interface WaitingDocument {
  document_id: string;
  title: string;
  sender: Person;
  recipient_id: string;
  role: Role;
  status: RecipientStatus;
  url: string;
  sent_at: string;
}

export interface UseTemplateInput {
  title?: string;
  recipients: Array<{ id: string; name: string; email: string }>;
  send?: boolean;
  distribution?: Distribution;
}

export interface FileJson {
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
  content_base64: string;
}

export type StatusCounts = Record<DocumentStatus, number>;

export interface Info {
  status: "installing" | "running" | "stopped" | "failed";
  enabled: boolean;
  public_url: string | null;
  email: boolean;
  you: { ready: boolean };
  can: { read: boolean; write: boolean; admin: boolean };
  counts: StatusCounts | null;
}

export interface Certificate {
  source: "self_signed" | "custom";
  subject: string;
  issuer: string;
  not_after: string;
  sha256: string;
}

export interface Smtp {
  host: string;
  port: number;
  username: string | null;
  /** Write-only. */
  password?: string;
  secure: boolean;
  from_address: string;
  from_name: string | null;
}

export interface AdminStatus {
  phase: "absent" | "installing" | "installed" | "failed";
  enabled: boolean;
  step: string | null;
  error: string | null;
  image: string;
  health: "ready" | "starting" | "stopped" | "missing" | "failed";
  public_url: string | null;
  hook_url: string | null;
  people: number;
  smtp: Smtp | null;
  certificate: Certificate | null;
  problem: { code: string; message: string; hint: string } | null;
}

export type SignEventName =
  | "document.created"
  | "document.updated"
  | "document.sent"
  | "document.viewed"
  | "document.signed"
  | "document.completed"
  | "document.declined"
  | "document.voided"
  | "document.deleted";

export interface SignEvent {
  event?: SignEventName | "lagged";
  document_id?: string;
  recipient_id?: string;
  actor_name?: string;
}
