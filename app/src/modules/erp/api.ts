import { api, type Query } from "../../api/client";
import type {
  Approval,
  Bill,
  BillWrite,
  Customer,
  CustomerWrite,
  DoctypeSlug,
  ErpInfo,
  ErpLink,
  Invoice,
  InvoiceWrite,
  Item,
  Items,
  ItemWrite,
  LinkKind,
  Payment,
  PaymentWrite,
  PurchaseOrder,
  PurchaseOrderWrite,
  Report,
  ReportResult,
  Supplier,
  SupplierWrite,
} from "./types";

export const ERP_ROOT = "/api/v1/erp";

const enc = encodeURIComponent;

/** The collection path of each document type, under `/api/v1/erp`. */
export const COLLECTIONS = {
  purchase_order: "purchase-orders",
  bill: "bills",
  invoice: "invoices",
  payment: "payments",
  supplier: "suppliers",
  customer: "customers",
  item: "items",
} as const satisfies Record<DoctypeSlug, string>;

export interface DocTypes {
  purchase_order: PurchaseOrder;
  bill: Bill;
  invoice: Invoice;
  payment: Payment;
  supplier: Supplier;
  customer: Customer;
  item: Item;
}

export interface WriteTypes {
  purchase_order: PurchaseOrderWrite;
  bill: BillWrite;
  invoice: InvoiceWrite;
  payment: PaymentWrite;
  supplier: SupplierWrite;
  customer: CustomerWrite;
  item: ItemWrite;
}

export type Submittable = "purchase_order" | "bill" | "invoice";
/** The types `erp.*_delete` takes: purchase orders, bills and invoices (drafts only), suppliers, customers and items. */
export type Deletable = Submittable | "supplier" | "customer" | "item";
/** What can be disabled instead of deleted. */
export type Party = "supplier" | "customer" | "item";

export const docPath = (doctype: DoctypeSlug, id?: string): string =>
  id === undefined ? `${ERP_ROOT}/${COLLECTIONS[doctype]}` : `${ERP_ROOT}/${COLLECTIONS[doctype]}/${enc(id)}`;

export const erpApi = {
  info: () => api.get<ErpInfo>(`${ERP_ROOT}/info`),
  /** `erp.admin_install`: installs the ERP for a company; `erp.info` follows it. */
  adminInstall: (body: { company: { name: string } }) => api.post<unknown>(`${ERP_ROOT}/admin/install`, body),
  list: <K extends DoctypeSlug>(doctype: K, query: Query = {}) => api.get<Items<DocTypes[K]>>(docPath(doctype), query),
  get: <K extends DoctypeSlug>(doctype: K, id: string) => api.get<DocTypes[K]>(docPath(doctype, id)),
  create: <K extends Exclude<DoctypeSlug, "payment">>(doctype: K, body: WriteTypes[K]) => api.post<DocTypes[K]>(docPath(doctype), body),
  update: <K extends Exclude<DoctypeSlug, "payment">>(doctype: K, id: string, body: WriteTypes[K]) =>
    api.patch<DocTypes[K]>(docPath(doctype, id), body),
  submit: <K extends Submittable>(doctype: K, id: string) => api.post<DocTypes[K]>(`${docPath(doctype, id)}/submit`),
  cancel: <K extends Submittable | "payment">(doctype: K, id: string) => api.post<DocTypes[K]>(`${docPath(doctype, id)}/cancel`),
  remove: (doctype: Deletable, id: string) => api.del<void>(docPath(doctype, id)),
  setDisabled: <K extends Party>(doctype: K, id: string, disabled: boolean) => api.patch<DocTypes[K]>(docPath(doctype, id), { disabled }),
  receive: (id: string) => api.post<PurchaseOrder>(`${docPath("purchase_order", id)}/receipts`, {}),
  pay: (doctype: "bill" | "invoice", id: string, body: PaymentWrite) => api.post<Payment>(`${docPath(doctype, id)}/payments`, body),
  customers: (query: Query = {}) => api.get<Items<Customer>>(`${ERP_ROOT}/customers`, query),
  createCustomer: (body: CustomerWrite) => api.post<Customer>(`${ERP_ROOT}/customers`, body),
  approvals: (query: Query = {}) => api.get<Items<Approval>>(`${ERP_ROOT}/approvals`, { mine: true, ...query }),
  act: (doctype: DoctypeSlug, id: string, action: string) =>
    api.post<Approval>(`${ERP_ROOT}/approvals/${enc(doctype)}/${enc(id)}`, { action }),
  reports: () => api.get<Items<Report>>(`${ERP_ROOT}/reports`),
  runReport: (name: string, body: { from?: string; to?: string; filters?: Record<string, string> }) =>
    api.post<ReportResult>(`${ERP_ROOT}/reports/${enc(name)}/run`, body),
  links: (doctype: DoctypeSlug, id: string) => api.get<Items<ErpLink>>(`${ERP_ROOT}/${enc(doctype)}/${enc(id)}/links`),
  addLink: (doctype: DoctypeSlug, id: string, body: { kind: LinkKind; target: string; title: string }) =>
    api.post<ErpLink>(`${ERP_ROOT}/${enc(doctype)}/${enc(id)}/links`, body),
  removeLink: (doctype: DoctypeSlug, id: string, link: string) =>
    api.del<void>(`${ERP_ROOT}/${enc(doctype)}/${enc(id)}/links/${enc(link)}`),
};
