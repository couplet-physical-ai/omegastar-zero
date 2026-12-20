// The shapes of the NDA routes (contract/sign.md, "NDA and MNDA").
import type { Distribution, SignDocument } from "../types";

/** `nda`: one-way, only the counterparty signs. `mnda`: mutual, both parties sign. */
export type NdaKind = "nda" | "mnda";

export type NdaFieldKey = "counterparty_name" | "counterparty_company" | "counterparty_email" | "effective_date" | "our_signer" | "our_company";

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

export interface NdaDocument {
  kind: NdaKind;
  title: string;
  /** The wording as HTML; each fill-in field is `<span data-field="key">`. */
  html: string;
  fields: NdaFieldKey[];
  starter: NdaStarter | null;
  modified: boolean;
  version: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface NdaList {
  items: NdaDocument[];
  fields: { key: NdaFieldKey; label: string }[];
}

export interface NdaSettings {
  company: string | null;
  signer_name: string | null;
  signer_email: string | null;
  company_default: string | null;
}

export interface NdaPreview {
  pdf_base64: string;
  pages: number;
  fields: { party: string; type: string; page: number; x: number; y: number; width: number; height: number }[];
}

export interface NdaSendInput {
  counterparty_name: string;
  counterparty_email: string;
  counterparty_company: string;
  effective_date?: string;
  distribution?: Distribution;
}

export interface NdaSent {
  document_id: string;
  kind: NdaKind;
  title: string;
  html: string;
  values: Record<NdaFieldKey, string>;
  starter: string | null;
  modified: boolean;
  version: number;
  pages: number;
  pdf_sha256: string;
  sent_by: string;
  sent_at: string;
}

export interface NdaSendResult {
  document: SignDocument;
  sent: NdaSent;
}

export const KIND_NAME: Record<NdaKind, string> = { nda: "NDA", mnda: "MNDA" };
export const KIND_ABOUT: Record<NdaKind, string> = {
  nda: "One-way. Only the other party signs.",
  mnda: "Mutual. Both parties sign.",
};

/** The fill-in fields, in the order the editor offers them. */
export const FIELDS: readonly { key: NdaFieldKey; label: string }[] = [
  { key: "counterparty_name", label: "Counterparty name" },
  { key: "counterparty_company", label: "Counterparty company" },
  { key: "counterparty_email", label: "Counterparty email" },
  { key: "effective_date", label: "Effective date" },
  { key: "our_signer", label: "Our signer" },
  { key: "our_company", label: "Our company" },
];

export const fieldLabel = (key: string): string => FIELDS.find((f) => f.key === key)?.label ?? key;
