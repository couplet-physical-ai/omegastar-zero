// Wire shapes of the erp.* operations; contract/erp.md is the source of truth.

export interface Money {
  /** A decimal string with a dot, such as "22680.00". */
  amount: string;
  currency: string;
}

export type DocState = "draft" | "submitted" | "cancelled";

export interface Items<T> {
  items: T[];
  next_cursor: string | null;
}

export interface ErpPerson {
  email: string;
  name: string;
}

export interface ErpInfo {
  configured: boolean;
  status?: "ready" | "installing" | "error";
  detail?: string | null;
  company: string | null;
  currency: string | null;
  desk_url: string | null;
  user: ErpPerson | null;
  roles: string[];
  can: { purchase: boolean; accounts: boolean; approve: boolean; admin: boolean };
  counts?: Partial<Record<Countable, number>>;
}

export type Countable = "purchase_orders" | "bills" | "invoices" | "payments" | "suppliers" | "customers" | "items" | "approvals";

interface Doc {
  id: string;
  state: DocState;
  status: string;
  workflow_state: string | null;
  owner: ErpPerson;
  submitted_by: ErpPerson | null;
  modified: string;
  desk_url: string;
}

export interface Line {
  item: string;
  item_name: string;
  description: string | null;
  qty: number;
  uom: string;
  rate: Money;
  amount: Money;
  received_qty?: number;
}

export interface LineWrite {
  item: string;
  qty: number;
  rate?: string;
  uom?: string;
  description?: string;
}

export interface PurchaseOrder extends Doc {
  supplier: string;
  supplier_name: string;
  date: string;
  required_by: string | null;
  total: Money;
  received_percent: number;
  billed_percent: number;
  notes: string | null;
  lines?: Line[];
}

export interface Bill extends Doc {
  supplier: string;
  supplier_name: string;
  bill_no: string | null;
  bill_date: string | null;
  posting_date: string;
  due_date: string | null;
  purchase_order: string | null;
  receipts: string[];
  total: Money;
  outstanding: Money;
  lines?: Line[];
}

export interface Invoice extends Doc {
  customer: string;
  customer_name: string;
  customer_ref: string | null;
  posting_date: string;
  due_date: string | null;
  total: Money;
  outstanding: Money;
  lines?: Line[];
}

export type DoctypeSlug = "purchase_order" | "bill" | "invoice" | "payment" | "supplier" | "customer" | "item";

export interface PaymentReference {
  doctype: DoctypeSlug;
  id: string;
  allocated: Money;
}

export interface Payment extends Doc {
  type: "pay" | "receive";
  party_type: "supplier" | "customer";
  party: string;
  party_name: string;
  date: string;
  amount: Money;
  mode: string | null;
  reference: string | null;
  reference_date?: string | null;
  references: PaymentReference[];
}

export interface Supplier {
  id: string;
  name: string;
  group: string | null;
  country: string | null;
  tax_id: string | null;
  email: string | null;
  phone: string | null;
  currency: string | null;
  disabled: boolean;
  outstanding?: Money | null;
  modified: string;
  desk_url: string;
}

export interface Customer {
  id: string;
  name: string;
  group: string | null;
  email: string | null;
  currency: string | null;
  disabled: boolean;
  outstanding?: Money | null;
  modified: string;
  desk_url: string;
}

export interface Item {
  id: string;
  name: string;
  group: string | null;
  uom: string;
  description: string | null;
  is_stock_item: boolean;
  rate: Money | null;
  disabled: boolean;
  modified: string;
  desk_url: string;
}

export interface Approval {
  doctype: DoctypeSlug;
  id: string;
  title: string;
  total: Money | null;
  workflow_state: string;
  actions: string[];
  requested_by: ErpPerson | null;
  modified: string;
}

export interface Report {
  name: string;
  description: string;
  filters: string[];
}

export interface ReportColumn {
  key: string;
  label: string;
  type: "text" | "date" | "number" | "money" | "link";
}

export interface ReportResult {
  columns: ReportColumn[];
  rows: Array<Record<string, string | number | null>>;
  currency: string | null;
  totals?: Record<string, string | number | null> | null;
}

export type LinkKind = "task" | "chat" | "doc";

export interface ErpLink {
  id: string;
  kind: LinkKind;
  target: string;
  title: string;
  url: string;
  detail: string | null;
  created_by: ErpPerson | null;
  created_at: string;
}

export interface SupplierWrite {
  name?: string;
  group?: string;
  country?: string;
  tax_id?: string;
  email?: string;
  phone?: string;
  currency?: string;
  disabled?: boolean;
}

export interface CustomerWrite {
  name?: string;
  group?: string;
  email?: string;
  currency?: string;
  disabled?: boolean;
}

export interface ItemWrite {
  code?: string;
  name?: string;
  group?: string;
  uom?: string;
  description?: string;
  is_stock_item?: boolean;
  rate?: string;
  disabled?: boolean;
}

export interface PurchaseOrderWrite {
  supplier?: string;
  date?: string;
  required_by?: string;
  lines?: LineWrite[];
  notes?: string;
}

export interface BillWrite {
  from_po?: string;
  supplier?: string;
  lines?: LineWrite[];
  bill_no?: string;
  bill_date?: string;
  due_date?: string;
}

export interface InvoiceWrite {
  customer?: string;
  posting_date?: string;
  due_date?: string;
  customer_ref?: string;
  lines?: LineWrite[];
}

export interface PaymentWrite {
  amount?: string;
  date?: string;
  mode?: string;
  reference?: string;
  reference_date?: string;
}
