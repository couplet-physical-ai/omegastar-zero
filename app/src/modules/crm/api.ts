import { ApiError, api } from "../../api/client";
import { formatMoney } from "../erp/format";

export const BASE = "/api/v1/crm";

export type Kind = "companies" | "people" | "deals";
export type Stage = "new" | "screening" | "meeting" | "proposal" | "customer";
export type EngineState = "ready" | "installing" | "off" | "unreachable";
/** What `crm.status` answers. A failed install adds why it failed, how many tries ran and when the next one starts. */
export interface CrmStatus {
  state: EngineState;
  error?: string | null;
  attempts?: number | null;
  retry_at?: string | null;
}

export const STAGES: { value: Stage; label: string }[] = [
  { value: "new", label: "New" },
  { value: "screening", label: "Screening" },
  { value: "meeting", label: "Meeting" },
  { value: "proposal", label: "Proposal" },
  { value: "customer", label: "Customer" },
];
export const STAGE_LABEL: Record<string, string> = Object.fromEntries(STAGES.map((s) => [s.value, s.label]));

interface Stamped {
  id: string;
  created_at: string;
  updated_at: string;
}
export interface Company extends Stamped {
  name: string;
  domain: string | null;
  /** The person who owns the account: an id from People, or null. */
  owner_id: string | null;
}
export interface Person extends Stamped {
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  company_id: string | null;
}
export interface Deal extends Stamped {
  name: string;
  stage: Stage;
  amount: number | null;
  currency: string | null;
  close_date: string | null;
  company_id: string | null;
  person_id: string | null;
  /** The person who owns the deal: an id from People, or null. */
  owner_id: string | null;
}
export interface Note extends Stamped {
  title: string;
  body: string;
  company_id: string | null;
  person_id: string | null;
  deal_id: string | null;
}
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
export type RecordOf<K extends Kind> = K extends "companies" ? Company : K extends "people" ? Person : Deal;

/** The query key a note list takes for a record of this kind. */
export const NOTE_KEY: Record<Kind, "company_id" | "person_id" | "deal_id"> = {
  companies: "company_id",
  people: "person_id",
  deals: "deal_id",
};

/** The most pages `listAll` reads (200 records each), so a board or a picker never loads without end. */
export const ALL_PAGES = 25;
/** Records per page `readAll` asks for. */
export const ALL_PAGE_SIZE = 200;

/** One page of `listAll`: the records read so far, and whether the cap stopped the read before the end. */
export interface Slice<T> {
  items: T[];
  capped: boolean;
}

export const crm = {
  status: () => api.get<CrmStatus>(`${BASE}/status`),
  /** Admin: stops the engine; the records stay on the server. */
  adminRemove: () => api.post<CrmStatus>(`${BASE}/admin/remove`),
  /** Admin: removes the engine and deletes every record for good. */
  adminPurge: (confirm: string) => api.post<CrmStatus>(`${BASE}/admin/purge`, { confirm }),
  /** Every record of `kind`, following `next_cursor`, for the board and the pickers. */
  listAll: async <K extends Kind>(kind: K): Promise<RecordOf<K>[]> => (await crm.readAll(kind)).items,
  /**
   * Like `listAll`, and `onPage` hears the records after every page so a screen can paint the first page at once.
   * `capped` is true when `ALL_PAGES` pages were read and more remain. `query` narrows the list, such as owner_id=.
   */
  readAll: async <K extends Kind>(
    kind: K,
    onPage?: (items: RecordOf<K>[]) => void,
    live: () => boolean = () => true,
    query: Record<string, string | undefined> = {},
  ): Promise<Slice<RecordOf<K>>> => {
    const out: RecordOf<K>[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < ALL_PAGES; n++) {
      const page = await api.get<Page<RecordOf<K>>>(`${BASE}/${kind}`, { ...query, limit: ALL_PAGE_SIZE, cursor });
      out.push(...page.items);
      if (!live()) break;
      onPage?.([...out]);
      if (!page.next_cursor) return { items: out, capped: false };
      cursor = page.next_cursor;
    }
    return { items: out, capped: true };
  },
  /** One record by id, for the name of a picker's current choice. */
  get: <K extends Kind>(kind: K, id: string) => api.get<RecordOf<K>>(`${BASE}/${kind}/${encodeURIComponent(id)}`),
  list: <K extends Kind>(kind: K, query: Record<string, string | number | undefined> = {}) =>
    api.get<Page<RecordOf<K>>>(`${BASE}/${kind}`, { limit: 200, ...query }),
  create: <K extends Kind>(kind: K, input: Record<string, unknown>) => api.post<RecordOf<K>>(`${BASE}/${kind}`, input),
  update: <K extends Kind>(kind: K, id: string, patch: Record<string, unknown>) =>
    api.patch<RecordOf<K>>(`${BASE}/${kind}/${encodeURIComponent(id)}`, patch),
  remove: (kind: Kind | "notes", id: string) => api.del<void>(`${BASE}/${kind}/${encodeURIComponent(id)}`),
  notes: (kind: Kind, id: string) => api.get<Page<Note>>(`${BASE}/notes`, { [NOTE_KEY[kind]]: id, limit: 200 }),
  addNote: (kind: Kind, id: string, body: string) => api.post<Note>(`${BASE}/notes`, { title: "", body, [NOTE_KEY[kind]]: id }),
};

/** Server answers people should read in plain words; the server's own message and hint are written for agents. */
const PLAIN: Record<string, string> = {
  crm_unavailable: "CRM is not answering right now. Try again in a moment.",
  crm_busy: "Another change is running. Try again in a minute.",
  crm_confirm: "Type crm to confirm.",
  engine_database_foreign: "A database with the CRM's name belongs to something else on this server, so it stays. Nothing was deleted.",
};
export const errorText = (e: unknown) =>
  e instanceof ApiError ? (Object.hasOwn(PLAIN, e.code) ? (PLAIN[e.code] as string) : [e.message, e.hint].filter(Boolean).join(". ")) : String(e);

export const personName = (p: Pick<Person, "first_name" | "last_name">) => [p.first_name, p.last_name].filter(Boolean).join(" ");

/** A deal amount in the person's locale through the shared money formatter (an unknown currency keeps its code). */
export function money(amount: number | null, currency: string | null): string {
  if (amount === null) return "";
  return formatMoney({ amount: String(amount), currency: currency || "USD" });
}

/** A form value as a field: blank text clears an optional field (null). */
export const orNull = (text: string) => (text.trim() ? text.trim() : null);
