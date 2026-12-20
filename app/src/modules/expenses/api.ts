import { ApiError, api } from "../../api/client";

export const MAX_RECEIPT_BYTES = 20 * 1024 * 1024;
export const ACCEPT = "image/*,application/pdf,.heic,.heif";
export const METHODS = [
  { value: "personal_card", label: "Personal card" },
  { value: "company_card", label: "Company card" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other" },
];
export const STATUSES = [
  { value: "to_reimburse", label: "To reimburse" },
  { value: "reimbursed", label: "Reimbursed" },
  { value: "not_reimbursable", label: "Not reimbursable" },
];

export interface Receipt {
  id: string;
  expense_id: string;
  name: string;
  content_type: string;
  size: number;
  created_at: string;
}
export interface Expense {
  id: string;
  person_id: string;
  /** The person's name, when the server sends it; absent on older servers, null when the directory does not have them. */
  person_name?: string | null;
  spent_on: string;
  merchant: string;
  amount: string;
  currency: string;
  category: string | null;
  purpose: string;
  payment_method: string;
  notes: string;
  reimbursable: boolean | null;
  status: "to_reimburse" | "reimbursed" | "not_reimbursable";
  payout_reference: string | null;
  read_fields: string[];
  labels: { reimbursable: boolean; over_limit: boolean; needs_receipt: boolean };
  receipts: Receipt[];
}
export interface Totals {
  currency: string;
  amount: string;
  count: number;
}
export interface ExpensePage {
  items: Expense[];
  next_cursor: string | null;
  totals: Totals[];
}
export interface PolicyCategory {
  id?: string;
  name: string;
  reimbursable: boolean;
  limit: string | null;
}
export interface Policy {
  currency: string;
  receipt_required_above: string | null;
  categories: PolicyCategory[];
}
export interface ReadResult {
  fields: { spent_on?: string; merchant?: string; amount?: string; currency?: string; category?: string; purpose?: string };
  filled: string[];
  error: null | { code: string; message: string };
}
export interface Reading {
  api_key_set: boolean;
  model: string;
  base_url: string | null;
}
export interface Filters {
  person: string;
  category: string;
  status: string;
  month: string;
}

export const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(". ") : String(e));

export async function toBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The filters as query parameters; an empty filter is left out, so the server sees no value rather than "". */
export const filterQuery = (f: Filters) => ({
  person: f.person || undefined,
  category: f.category || undefined,
  status: f.status || undefined,
  month: f.month || undefined,
});

/** Shown for a HEIC or HEIF photo the browser could not turn into JPEG: it is kept as the receipt, but not read. */
export const PHOTO_NOT_READ = "This photo type cannot be read automatically, fill in the details.";

export async function readFile(file: File): Promise<ReadResult> {
  // A HEIC that `prepare` could not convert (desktop Chrome, for one) cannot be read: skip the request.
  if (isHeic(file)) return { fields: {}, filled: [], error: { code: "reading_unsupported", message: PHOTO_NOT_READ } };
  try {
    const data = await toBase64(file);
    return await api.post<ReadResult>("/api/v1/expenses/read", { name: file.name, content_type: file.type || undefined, data });
  } catch (e) {
    return { fields: {}, filled: [], error: { code: "reading_failed", message: errorText(e) } };
  }
}

export async function attach(id: string, file: File): Promise<void> {
  const data = await toBase64(file);
  await api.post(`/api/v1/expenses/${id}/receipts`, { name: file.name, content_type: file.type || undefined, data });
}

export const oversize = (file: File) => file.size > MAX_RECEIPT_BYTES;

export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const isHeic = (file: File) => /^image\/hei[cf]$/i.test(file.type) || /\.hei[cf]$/i.test(file.name);

/** HEIC and HEIF become JPEG where the browser can decode them (Safari, iOS); otherwise the file goes up as it is. */
export async function prepare(file: File): Promise<File> {
  if (!isHeic(file) || typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (!blob) return file;
    return new File([blob], file.name.replace(/\.hei[cf]$/i, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}
