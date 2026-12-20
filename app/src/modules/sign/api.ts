import { ApiError, activeTransport, api, parseResponse, type Query, withQuery } from "../../api/client";
import type { RawResponse } from "../../api/transport";
import type {
  AdminStatus,
  AuditEntry,
  Certificate,
  DocumentPatch,
  DocumentStatus,
  DocumentSummary,
  FieldInput,
  FileJson,
  FileKind,
  Info,
  Items,
  PublicLink,
  RecipientInput,
  SendInput,
  Share,
  SignDocument,
  SigningLink,
  WaitingDocument,
  SigningOrder,
  Template,
  TemplateSummary,
  UseTemplateInput,
} from "./types";

export const SIGN_ROOT = "/api/v1/sign";
/** The largest PDF the server takes. */
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

const enc = encodeURIComponent;
const doc = (id: string) => `${SIGN_ROOT}/documents/${enc(id)}`;
const tpl = (id: string) => `${SIGN_ROOT}/templates/${enc(id)}`;

async function request(method: string, path: string, body?: Uint8Array, contentType?: string): Promise<RawResponse> {
  const headers: Record<string, string> = { Accept: "application/json, application/pdf" };
  if (contentType) headers["Content-Type"] = contentType;
  try {
    return await activeTransport().request(method, path, headers, body);
  } catch (error) {
    throw new ApiError(0, "network_error", error instanceof Error ? error.message : String(error), "Check that the server is reachable.");
  }
}

/** POSTs a PDF as `multipart/form-data` with its `file` and an optional `title`. */
async function uploadPdf<T>(path: string, file: Blob, title?: string): Promise<T> {
  const form = new FormData();
  form.append("file", file, file instanceof File ? file.name : "document.pdf");
  if (title?.trim()) form.append("title", title.trim());
  const encoded = new Response(form);
  const contentType = encoded.headers.get("content-type") ?? "multipart/form-data";
  return parseResponse<T>(await request("POST", path, new Uint8Array(await encoded.arrayBuffer()), contentType));
}

/** The bytes of a PDF at `path`; an error answer throws its `ApiError`. */
async function pdfBytes(path: string, query: Query): Promise<Uint8Array> {
  const response = await request("GET", withQuery(path, { ...query, encoding: "pdf" }));
  if (response.status >= 200 && response.status < 300 && !response.contentType.includes("json")) return response.body;
  return parseResponse<never>(response);
}

export interface ListQuery extends Query {
  status?: DocumentStatus;
  q?: string;
  limit?: number;
  cursor?: string;
}

export const signApi = {
  info: () => api.get<Info>(`${SIGN_ROOT}/info`),

  documents: (query: ListQuery = {}) => api.get<Items<DocumentSummary>>(`${SIGN_ROOT}/documents`, query),
  createDocument: (file: Blob, title?: string) => uploadPdf<SignDocument>(`${SIGN_ROOT}/documents`, file, title),
  document: (id: string) => api.get<SignDocument>(doc(id)),
  updateDocument: (id: string, patch: DocumentPatch) => api.patch<SignDocument>(doc(id), patch),
  deleteDocument: (id: string) => api.del<void>(doc(id)),
  setRecipients: (id: string, recipients: RecipientInput[]) => api.put<SignDocument>(`${doc(id)}/recipients`, { recipients }),
  setFields: (id: string, fields: FieldInput[]) => api.put<SignDocument>(`${doc(id)}/fields`, { fields }),
  send: (id: string, body: SendInput = {}) => api.post<SignDocument>(`${doc(id)}/send`, body),
  waiting: () => api.get<{ items: WaitingDocument[] }>(`${SIGN_ROOT}/waiting`),
  links: (id: string) => api.get<{ items: SigningLink[] }>(`${doc(id)}/links`),
  remind: (id: string, recipientIds?: string[]) =>
    api.post<{ reminded: string[] }>(`${doc(id)}/remind`, recipientIds ? { recipient_ids: recipientIds } : {}),
  void: (id: string, reason?: string) => api.post<SignDocument>(`${doc(id)}/void`, reason ? { reason } : {}),
  /** The PDF itself, as bytes, for the viewer and downloads. */
  file: (id: string, kind: FileKind) => pdfBytes(`${doc(id)}/file`, { kind }),
  /** The PDF with its name and checksum, base64 in JSON. */
  fileJson: (id: string, kind: FileKind) => api.get<FileJson>(`${doc(id)}/file`, { kind, encoding: "base64" }),
  audit: (id: string) => api.get<{ items: AuditEntry[] }>(`${doc(id)}/audit`),
  shares: (id: string) => api.get<{ items: Share[] }>(`${doc(id)}/shares`),
  createShare: (id: string, expiresInDays?: number) =>
    api.post<Share>(`${doc(id)}/shares`, expiresInDays ? { expires_in_days: expiresInDays } : {}),
  revokeShare: (shareId: string) => api.del<void>(`${SIGN_ROOT}/shares/${enc(shareId)}`),

  templates: (query: { q?: string; limit?: number; cursor?: string } = {}) =>
    api.get<Items<TemplateSummary>>(`${SIGN_ROOT}/templates`, query),
  createTemplate: (file: Blob, title?: string) => uploadPdf<Template>(`${SIGN_ROOT}/templates`, file, title),
  template: (id: string) => api.get<Template>(tpl(id)),
  /** `sign.templates_file`: the template's PDF, as bytes. */
  templateFile: (id: string) => pdfBytes(`${tpl(id)}/file`, {}),
  updateTemplate: (id: string, patch: { title?: string; signing_order?: SigningOrder }) => api.patch<Template>(tpl(id), patch),
  deleteTemplate: (id: string) => api.del<void>(tpl(id)),
  setTemplateRecipients: (id: string, recipients: RecipientInput[]) => api.put<Template>(`${tpl(id)}/recipients`, { recipients }),
  setTemplateFields: (id: string, fields: FieldInput[]) => api.put<Template>(`${tpl(id)}/fields`, { fields }),
  /** `sign.templates_use`: a new document from a template. */
  fromTemplate: (id: string, body: UseTemplateInput) => api.post<SignDocument>(`${tpl(id)}/use`, body),
  createPublicLink: (id: string, recipientId: string) => api.post<PublicLink>(`${tpl(id)}/public-link`, { recipient_id: recipientId }),
  updatePublicLink: (id: string, enabled: boolean) => api.patch<PublicLink>(`${tpl(id)}/public-link`, { enabled }),
  deletePublicLink: (id: string) => api.del<void>(`${tpl(id)}/public-link`),

  adminStatus: () => api.get<AdminStatus>(`${SIGN_ROOT}/admin/status`),
  adminInstall: () => api.post<AdminStatus>(`${SIGN_ROOT}/admin/install`, {}),
  adminEnable: () => api.post<AdminStatus>(`${SIGN_ROOT}/admin/enable`),
  adminDisable: () => api.post<AdminStatus>(`${SIGN_ROOT}/admin/disable`),
  adminRemove: () => api.post<AdminStatus>(`${SIGN_ROOT}/admin/remove`),
  adminReconfigure: (hookUrl: string) => api.post<AdminStatus>(`${SIGN_ROOT}/admin/reconfigure`, { hook_url: hookUrl }),
  adminSync: () => api.post<{ people: number }>(`${SIGN_ROOT}/admin/sync`),
  certificate: () => api.get<Certificate>(`${SIGN_ROOT}/admin/certificate`),
  setCertificate: (p12Base64: string, passphrase: string) =>
    api.put<Certificate>(`${SIGN_ROOT}/admin/certificate`, { p12_base64: p12Base64, passphrase }),
  resetCertificate: () => api.del<Certificate>(`${SIGN_ROOT}/admin/certificate`),

  /** Follows `GET /events` until the returned function runs: `{document_id, …}` per change, or a number for `lagged`. */
  events: (onData: (data: unknown) => void) => api.events(`${SIGN_ROOT}/events`, onData),
};

/** `sign.info` answers 404 `sign_not_installed` until an admin installs Sign. */
export const isNotInstalled = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 404 && error.code === "sign_not_installed";

/** Sign is installing or turned off. */
export const isNotReady = (error: unknown): boolean => error instanceof ApiError && error.code === "sign_not_ready";

/** A person-readable line for a failed call: the message, then the hint. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return [error.message, error.hint].filter(Boolean).join(" ");
  return error instanceof Error ? error.message : String(error);
}
