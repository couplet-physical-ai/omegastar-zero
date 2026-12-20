import { api } from "../../../api/client";
import { fromBase64 } from "../../../api/transport";
import { SIGN_ROOT } from "../api";
import type { NdaDocument, NdaKind, NdaList, NdaPreview, NdaSendInput, NdaSendResult, NdaSent, NdaSettings, NdaFieldKey } from "./types";

const nda = (kind: NdaKind) => `${SIGN_ROOT}/nda/${kind}`;

export interface PreviewInput {
  html?: string;
  title?: string;
  values?: Partial<Record<NdaFieldKey, string>>;
}

export const ndaApi = {
  list: () => api.get<NdaList>(`${SIGN_ROOT}/nda`),
  get: (kind: NdaKind) => api.get<NdaDocument>(nda(kind)),
  create: (kind: NdaKind, own?: { title?: string; html: string }) => api.post<NdaDocument>(`${SIGN_ROOT}/nda`, { kind, ...own }),
  update: (kind: NdaKind, patch: { title?: string; html?: string }) => api.patch<NdaDocument>(nda(kind), patch),
  remove: (kind: NdaKind) => api.del<void>(nda(kind)),
  reset: (kind: NdaKind) => api.post<NdaDocument>(`${nda(kind)}/reset`, {}),
  /** The PDF as it would go out, with sample values where none are given. */
  preview: async (kind: NdaKind, input: PreviewInput = {}): Promise<{ pdf: Uint8Array; pages: number }> => {
    const answer = await api.post<NdaPreview>(`${nda(kind)}/preview?encoding=base64`, input);
    return { pdf: fromBase64(answer.pdf_base64), pages: answer.pages };
  },
  send: (kind: NdaKind, input: NdaSendInput) => api.post<NdaSendResult>(`${nda(kind)}/send`, input),
  settings: () => api.get<NdaSettings>(`${SIGN_ROOT}/nda-settings`),
  setSettings: (body: { company: string | null; signer_name: string | null; signer_email: string | null }) =>
    api.put<NdaSettings>(`${SIGN_ROOT}/nda-settings`, body),
  /** The copy of an NDA as it was sent, or null when the document was not sent as one. */
  sent: (documentId: string) => api.get<NdaSent>(`${SIGN_ROOT}/documents/${encodeURIComponent(documentId)}/nda`),
};
