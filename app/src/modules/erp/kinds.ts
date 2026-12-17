import type { Query } from "../../api/client";
import { endOfMonth, todayDate } from "./format";
import type { Countable, DoctypeSlug, ErpInfo } from "./types";

export type ListTab = "purchase-orders" | "bills" | "invoices" | "payments" | "suppliers" | "customers" | "items";
export type TabId = "approvals" | ListTab | "reports";

export interface Filter {
  id: string;
  label: string;
  /** The list operation's query for this chip. */
  query: (today: string) => Query;
}

export interface ListKind {
  tab: ListTab;
  doctype: DoctypeSlug;
  label: string;
  /** For buttons and titles: "bill", "purchase order". */
  noun: string;
  /** The operation id's verb prefix: `erp.<op>_list`. */
  op: string;
  count: Countable;
  filters: readonly Filter[];
  /** What the caller needs to create one. */
  create: "purchase" | "accounts";
  /** Whether it is a document with submit and cancel. */
  submittable: boolean;
}

const status = (id: string, label: string, value = id): Filter => ({ id, label, query: () => ({ status: value }) });
const ALL: Filter = { id: "all", label: "All", query: () => ({}) };

export const LIST_KINDS: Record<ListTab, ListKind> = {
  "purchase-orders": {
    tab: "purchase-orders",
    doctype: "purchase_order",
    label: "Purchase orders",
    noun: "purchase order",
    op: "pos",
    count: "purchase_orders",
    create: "purchase",
    submittable: true,
    filters: [
      ALL,
      status("awaiting_approval", "Awaiting approval"),
      status("draft", "Draft"),
      status("to_receive", "To receive"),
      status("to_bill", "To bill"),
      status("completed", "Completed"),
    ],
  },
  bills: {
    tab: "bills",
    doctype: "bill",
    label: "Bills",
    noun: "bill",
    op: "bills",
    count: "bills",
    create: "accounts",
    submittable: true,
    filters: [
      ALL,
      status("awaiting_approval", "Awaiting approval"),
      status("draft", "Draft"),
      status("unpaid", "Unpaid"),
      status("overdue", "Overdue"),
      status("paid", "Paid"),
      { id: "due_month", label: "Due this month", query: (today) => ({ status: "unpaid", due_before: endOfMonth(today) }) },
    ],
  },
  invoices: {
    tab: "invoices",
    doctype: "invoice",
    label: "Invoices",
    noun: "invoice",
    op: "invoices",
    count: "invoices",
    create: "accounts",
    submittable: true,
    filters: [ALL, status("draft", "Draft"), status("unpaid", "Unpaid"), status("overdue", "Overdue"), status("paid", "Paid")],
  },
  payments: {
    tab: "payments",
    doctype: "payment",
    label: "Payments",
    noun: "payment",
    op: "payments",
    count: "payments",
    create: "accounts",
    submittable: false,
    filters: [
      ALL,
      { id: "pay", label: "Paid out", query: () => ({ type: "pay" }) },
      { id: "receive", label: "Received", query: () => ({ type: "receive" }) },
    ],
  },
  suppliers: {
    tab: "suppliers",
    doctype: "supplier",
    label: "Suppliers",
    noun: "supplier",
    op: "suppliers",
    count: "suppliers",
    create: "purchase",
    submittable: false,
    filters: [ALL],
  },
  customers: {
    tab: "customers",
    doctype: "customer",
    label: "Customers",
    noun: "customer",
    op: "customers",
    count: "customers",
    create: "accounts",
    submittable: false,
    filters: [ALL],
  },
  items: {
    tab: "items",
    doctype: "item",
    label: "Items",
    noun: "item",
    op: "items",
    count: "items",
    create: "purchase",
    submittable: false,
    filters: [ALL],
  },
};

export const DOCTYPE_TAB: Record<DoctypeSlug, ListTab> = {
  purchase_order: "purchase-orders",
  bill: "bills",
  invoice: "invoices",
  payment: "payments",
  supplier: "suppliers",
  customer: "customers",
  item: "items",
};

export const LIST_TABS: readonly ListTab[] = ["purchase-orders", "bills", "invoices", "payments", "suppliers", "customers", "items"];

/** The tabs in order: the approvals queue first for people who approve, the reports last. */
export function tabsFor(info: ErpInfo): TabId[] {
  return [...(info.can.approve ? (["approvals"] as const) : []), ...LIST_TABS, "reports"];
}

export function isTab(value: string | undefined): value is TabId {
  return value === "approvals" || value === "reports" || LIST_TABS.includes(value as ListTab);
}

export interface ErpRoute {
  tab: TabId | null;
  /** The open document's id. */
  id: string | null;
}

/** Reads `/erp`, `/erp/bills` and `/erp/bills/ACC-PINV-2026-00003`. */
export function parseRoute(path: string): ErpRoute {
  const [, root, tab, ...rest] = path.split("/");
  if (root !== "erp" || !isTab(tab)) return { tab: null, id: null };
  const raw = rest.join("/");
  let id: string | null = null;
  if (raw && tab !== "approvals" && tab !== "reports") {
    try {
      id = decodeURIComponent(raw);
    } catch {
      id = raw;
    }
  }
  return { tab, id };
}

export function routePath(tab: TabId, id?: string | null): string {
  return id ? `/erp/${tab}/${encodeURIComponent(id)}` : `/erp/${tab}`;
}

export function tabLabel(tab: TabId): string {
  if (tab === "approvals") return "Approvals";
  if (tab === "reports") return "Reports";
  return LIST_KINDS[tab].label;
}

/** Whether the caller's ERP role lets them create this kind. */
export function canCreate(kind: ListKind, info: ErpInfo): boolean {
  return kind.create === "purchase" ? info.can.purchase || info.can.admin : info.can.accounts || info.can.admin;
}

const shellWord = (value: string): string => (/^[\w.:/@-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/** The same list as an `omzero` command and an MCP tool, for the hint under each list. */
export function agentHint(kind: ListKind, query: Query): { cli: string; mcp: string } {
  const flags = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => ` --${key} ${shellWord(String(value))}`)
    .join("");
  return { cli: `omzero erp ${kind.op}-list${flags}`, mcp: `erp_${kind.op}_list` };
}

/** The query of a list view: the chip's, plus the search text. */
export function listQuery(kind: ListKind, filter: string, search: string, today = todayDate()): Query {
  const chosen = kind.filters.find((entry) => entry.id === filter) ?? kind.filters[0];
  const query: Query = { ...chosen?.query(today) };
  const q = search.trim();
  if (q) query.q = q;
  return query;
}
