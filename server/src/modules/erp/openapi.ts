// The ERP module's OpenAPI fragment is generated from Zod.
// Request bodies and queries register the same schemas the handlers parse.
// Response types get Zod schemas for documentation, checked against their TypeScript interfaces.

import { z } from "zod";

import { f64Num, i64, moduleOpenApi, named, type OpenApi, OpenApiRegistry, u64, usize } from "../../core/index.ts";
import { AddressesSchema, LogQuerySchema, RoleMapSchema } from "./admin.ts";
import type * as admin from "./admin.ts";
import { ActSchema, ApprovalQuerySchema } from "./approvals.ts";
import type * as approvals from "./approvals.ts";
import type * as docs from "./docs.ts";
import { DocumentQuerySchema, PaymentQuerySchema } from "./documents.ts";
import { InstallRequestSchema } from "./engine.ts";
import { CommentWriteSchema, SearchQuerySchema } from "./info.ts";
import type * as info from "./info.ts";
import { LinkWriteSchema } from "./links.ts";
import type * as links from "./links.ts";
import type { JsonMap, Money as MoneyT } from "./model.ts";
import { CustomerQuerySchema, GroupQuerySchema } from "./parties.ts";
import { RunReportSchema } from "./reports.ts";
import type * as reports from "./reports.ts";
import { CompanySchema, type Phase as PhaseT } from "./store.ts";
import {
  BillWriteSchema,
  CustomerWriteSchema,
  InvoiceWriteSchema,
  ItemWriteSchema,
  LineWriteSchema,
  PaymentWriteSchema,
  PurchaseOrderWriteSchema,
  ReceiptLineSchema,
  ReceiveWriteSchema,
  SupplierWriteSchema,
} from "./writes.ts";

/** Keys of `T` utoipa left out of `required`: its `Option` fields and the fields serde may skip. */
type OptionalKeys<T> = { [K in keyof T]-?: null extends T[K] ? K : undefined extends T[K] ? K : never }[keyof T];

/**
 * A wire type as the document reads it: every struct field utoipa left out of `required` is optional and nullable.
 * Maps (`serde_json` objects) stay as they are.
 */
type Documented<T> = T extends readonly (infer U)[]
  ? Documented<U>[]
  : T extends object
    ? string extends keyof T
      ? T
      : DocumentedStruct<T>
    : T;

type DocumentedStruct<T> = T extends object
    ? { [K in Exclude<keyof T, OptionalKeys<T>>]: Documented<T[K]> } & {
        [K in OptionalKeys<T>]?: Documented<T[K]> | null | undefined;
      }
    : T;

/** A `serde_json` map, which utoipa wrote as a bare `{"type": "object"}`. */
function opaque<T extends object>(): z.ZodType<T> {
  return z.custom<T>((v) => typeof v === "object" && v !== null).openapi({ type: "object" });
}

/** `Items<T>`: utoipa wrote the item schema inline in each page. */
function page<T extends z.ZodType>(item: T) {
  return z
    .object({ items: z.array(item), next_cursor: z.string().nullish() })
    .describe("A page of results; pass `next_cursor` back as `cursor` for the next one.");
}

const registry = new OpenApiRegistry();

// Answers.

const Person = registry.register(
  "Person",
  z
    .object({ email: z.string(), name: z.string() })
    .describe(
      "Someone in the books: their email and, when Omegastar Zero knows them, their name.",
    ) satisfies z.ZodType<docs.Person>,
);

const Money = registry.register(
  "Money",
  z
    .object({ amount: z.string(), currency: z.string() })
    .describe("An amount in a currency. `amount` is a decimal string such as `\"1250.00\"`.") satisfies z.ZodType<MoneyT>,
);

const PersonOrNull = Person.nullish();

const ApprovalShape = z
  .object({
    doctype: z.string().describe("`purchase_order`, `bill` or `invoice`."),
    id: z.string(),
    title: z.string().describe("The supplier's or customer's name."),
    total: Money,
    actions: z
      .array(z.string())
      .describe("What the caller may do, such as `Approve` and `Reject`; empty when they may not act."),
    requested_by: Person,
    modified: z.string(),
    desk_url: z.string(),
    workflow_state: z.string().nullish(),
  })
  .describe("A draft waiting for approval.") satisfies z.ZodType<Documented<approvals.Approval>>;
const Approval = registry.register("Approval", ApprovalShape);
const ApprovalPage = registry.register("Items_Approval", page(ApprovalShape));

const Common = registry.register(
  "Common",
  z
    .object({
      id: z.string(),
      state: z.string().describe("`draft`, `submitted` or `cancelled`."),
      status: z.string().describe("The status the books show, for people to read."),
      owner: Person,
      modified: z.string(),
      desk_url: z.string(),
      submitted_by: PersonOrNull,
      workflow_state: z.string().nullish(),
    })
    .describe("What every document carries.") satisfies z.ZodType<Documented<docs.Common>>,
);

const Line = registry.register(
  "Line",
  z
    .object({
      item: z.string(),
      item_name: z.string(),
      qty: f64Num(),
      uom: z.string(),
      rate: Money,
      amount: Money,
      received_qty: f64Num(),
      description: z.string().nullish(),
    })
    .describe("One line of a purchase order, bill or invoice.") satisfies z.ZodType<Documented<docs.Line>>,
);

const BillShape = Common.and(
  z.object({
    supplier: z.string(),
    supplier_name: z.string(),
    receipts: z.array(z.string()),
    total: Money,
    outstanding: Money,
    bill_date: z.string().nullish(),
    bill_no: z.string().nullish().describe("The supplier's own invoice number."),
    due_date: z.string().nullish(),
    lines: z.array(Line).nullish(),
    posting_date: z.string().nullish(),
    purchase_order: z.string().nullish(),
  }),
) satisfies z.ZodType<Documented<docs.Bill>>;
const Bill = registry.register("Bill", BillShape);
const BillPage = registry.register("Items_Bill", page(BillShape));

const Column = registry.register(
  "Column",
  z.object({
    key: z.string(),
    label: z.string(),
    type: z.string().describe("`text`, `date`, `number`, `money` or `link`."),
  }) satisfies z.ZodType<reports.Column>,
);

const CommentShape = z
  .object({
    id: z.string(),
    body: z.string().describe("The comment as the ERP keeps it, which may hold simple HTML."),
    author: Person,
    created_at: z.string(),
  })
  .describe("A comment on a document.") satisfies z.ZodType<info.Comment>;
const Comment = registry.register("Comment", CommentShape);
const CommentPage = registry.register("Items_Comment", page(CommentShape));

// `Company` is a request schema too (`erp.admin_install`); `Status` names it.
const Company = named(registry, "Company", CompanySchema);

const CustomerShape = z.object({
  id: z.string(),
  name: z.string(),
  disabled: z.boolean(),
  outstanding: Money.describe("What the customer still owes on submitted invoices."),
  modified: z.string(),
  desk_url: z.string(),
  currency: z.string().nullish(),
  email: z.string().nullish(),
  group: z.string().nullish(),
}) satisfies z.ZodType<Documented<docs.Customer>>;
const Customer = registry.register("Customer", CustomerShape);
const CustomerPage = registry.register("Items_Customer", page(CustomerShape));

const FileShape = z
  .object({
    id: z.string(),
    name: z.string(),
    url: z.string().describe("Where the ERP serves it; a private file needs an ERP sign-in."),
    size: u64(),
    private: z.boolean(),
    created_at: z.string(),
  })
  .describe("A file attached to a document.") satisfies z.ZodType<info.File>;
registry.register("File", FileShape);
const FilePage = registry.register("Items_File", page(FileShape));

const HitShape = z
  .object({
    doctype: z.string(),
    id: z.string(),
    title: z.string(),
    url: z.string().describe("The app page that opens it."),
    desk_url: z.string(),
    status: z.string().nullish(),
  })
  .describe("One search hit.") satisfies z.ZodType<Documented<info.Hit>>;
registry.register("Hit", HitShape);
const HitPage = registry.register("Items_Hit", page(HitShape));

const Info = registry.register(
  "Info",
  z
    .object({
      configured: z
        .boolean()
        .describe("False while the ERP is installed but not ready; `status` and `detail` say why."),
      status: z.string().describe("`ready`, `installing` or `error`."),
      roles: z.array(z.string()).describe("The caller's roles in the ERP."),
      permissions: z.array(z.string()).describe("The caller's `erp:*` permissions in Omegastar Zero."),
      can: opaque<info.Can>(),
      company: z.string().nullish(),
      counts: z
        .custom<JsonMap | null>((v) => typeof v === "object")
        .openapi({ type: ["object", "null"], description: "How many documents of each type the caller can see." })
        .optional(),
      currency: z.string().nullish(),
      desk_url: z.string().nullish().describe("The ERP's own web interface, for rare admin work."),
      detail: z.string().nullish(),
      user: PersonOrNull,
    })
    .describe("The ERP and the caller.") satisfies z.ZodType<Documented<info.Info>>,
);

const InvoiceShape = Common.and(
  z.object({
    customer: z.string(),
    customer_name: z.string(),
    total: Money,
    outstanding: Money,
    customer_ref: z.string().nullish().describe("The customer's own order number."),
    due_date: z.string().nullish(),
    lines: z.array(Line).nullish(),
    posting_date: z.string().nullish(),
  }),
) satisfies z.ZodType<Documented<docs.Invoice>>;
const Invoice = registry.register("Invoice", InvoiceShape);
const InvoicePage = registry.register("Items_Invoice", page(InvoiceShape));

const ItemShape = z.object({
  id: z.string(),
  name: z.string(),
  is_stock_item: z.boolean(),
  rate: Money,
  disabled: z.boolean(),
  modified: z.string(),
  desk_url: z.string(),
  description: z.string().nullish(),
  group: z.string().nullish(),
  uom: z.string().nullish(),
}) satisfies z.ZodType<Documented<docs.Item>>;
const Item = registry.register("Item", ItemShape);
const ItemPage = registry.register("Items_Item", page(ItemShape));

const KeyShape = z
  .object({
    person_id: z.uuid(),
    user: z.string().describe("Their user in the ERP."),
    permissions: z.array(z.string()),
    roles: z.array(z.string()),
    updated_at: z.iso.datetime(),
    email: z.string().nullish(),
    name: z.string().nullish(),
  })
  .describe("A person's ERP key, without the key.") satisfies z.ZodType<Documented<admin.Key>>;
registry.register("Key", KeyShape);
const KeyPage = registry.register("Items_Key", page(KeyShape));

const LinkShape = z
  .object({
    id: z.uuid(),
    kind: z.string().describe("`task`, `chat` or `doc`."),
    target: z
      .string()
      .describe("A task id, a chat narrow such as `stream/procurement/topic/Calder`, or a page id."),
    title: z.string(),
    url: z.string().describe("The app path that opens it."),
    created_at: z.string(),
    created_by: PersonOrNull,
    detail: z.string().nullish(),
  })
  .describe("A link from a document to a task, chat topic or doc page.") satisfies z.ZodType<Documented<links.Link>>;
const Link = registry.register("Link", LinkShape);
const LinkPage = registry.register("Items_Link", page(LinkShape));

const Logs = registry.register(
  "Logs",
  z.object({ process: z.string(), text: z.string() }) satisfies z.ZodType<admin.Logs>,
);

const Settled = registry.register(
  "Settled",
  z
    .object({
      doctype: z
        .string()
        .describe("`bill`, `invoice` or `purchase_order`; the ERP's own type name for anything else."),
      id: z.string(),
      allocated: Money,
    })
    .describe("A document a payment settles, with the amount allocated to it.") satisfies z.ZodType<docs.Settled>,
);

const PaymentShape = Common.and(
  z.object({
    type: z.string().describe("`pay` or `receive`."),
    party_type: z.string().describe("`supplier` or `customer`."),
    party: z.string(),
    party_name: z.string(),
    amount: Money,
    references: z.array(Settled),
    date: z.string().nullish(),
    mode: z.string().nullish(),
    reference: z.string().nullish(),
  }),
) satisfies z.ZodType<Documented<docs.Payment>>;
const Payment = registry.register("Payment", PaymentShape);
const PaymentPage = registry.register("Items_Payment", page(PaymentShape));

const Phase = registry.register(
  "Phase",
  z.enum(["absent", "installing", "installed", "failed"]) satisfies z.ZodType<PhaseT>,
);

const PurchaseOrderShape = Common.and(
  z.object({
    supplier: z.string(),
    supplier_name: z.string(),
    total: Money,
    received_percent: f64Num(),
    billed_percent: f64Num(),
    date: z.string().nullish(),
    lines: z.array(Line).nullish().describe("Absent in lists."),
    notes: z.string().nullish(),
    required_by: z.string().nullish(),
  }),
) satisfies z.ZodType<Documented<docs.PurchaseOrder>>;
const PurchaseOrder = registry.register("PurchaseOrder", PurchaseOrderShape);
const PurchaseOrderPage = registry.register("Items_PurchaseOrder", page(PurchaseOrderShape));

const ReportShape = z.object({
  name: z.string(),
  description: z.string(),
  filters: z
    .array(z.string())
    .describe("What `erp.reports_run` takes: `from`, `to` and the keys of `filters`."),
}) satisfies z.ZodType<reports.Report>;
registry.register("Report", ReportShape);
const ReportPage = registry.register("Items_Report", page(ReportShape));

const ReportResult = registry.register(
  "ReportResult",
  z.object({
    columns: z.array(Column),
    rows: z.array(opaque<JsonMap>()),
    currency: z.string(),
    totals: opaque<JsonMap>().describe("The sum of each money column, for reports that list documents."),
  }) satisfies z.ZodType<reports.ReportResult>,
);

const Status = registry.register(
  "Status",
  z
    .object({
      phase: Phase,
      enabled: z.boolean(),
      health: z.string().describe("`missing`, `stopped`, `starting` or `ready`: what the processes are doing."),
      people: i64().describe("How many people have an ERP key."),
      company: Company.nullish(),
      desk_url: z.string().nullish().describe("Where people open the ERP's own web interface."),
      error: z.string().nullish(),
      image: z.string().nullish(),
      installed_at: z.iso.datetime().nullish(),
      step: z.string().nullish().describe("What an installation is doing now."),
    })
    .describe("The ERP as an admin sees it.") satisfies z.ZodType<Documented<admin.Status>>,
);

const SupplierShape = z.object({
  id: z.string(),
  name: z.string(),
  disabled: z.boolean(),
  outstanding: Money.describe("What is still owed to the supplier on submitted bills."),
  modified: z.string(),
  desk_url: z.string(),
  country: z.string().nullish(),
  currency: z.string().nullish(),
  email: z.string().nullish(),
  group: z.string().nullish(),
  phone: z.string().nullish(),
  tax_id: z.string().nullish(),
}) satisfies z.ZodType<Documented<docs.Supplier>>;
const Supplier = registry.register("Supplier", SupplierShape);
const SupplierPage = registry.register("Items_Supplier", page(SupplierShape));

const Synced = registry.register(
  "Synced",
  z.object({
    disabled: z
      .array(z.string())
      .describe("ERP users turned off because no active person has their email."),
    kept: usize().describe("ERP users that still belong to an active person."),
  }) satisfies z.ZodType<admin.Synced>,
);

// Operations use request schemas from files that import this module's `index.ts`.
// The first `openapi()` call registers them after all module files load.
function operations(): void {
  const Act = registry.register("Act", ActSchema);
  const Addresses = registry.register("Addresses", AddressesSchema);
  const BillWrite = registry.register("BillWrite", BillWriteSchema);
  const CommentWrite = registry.register("CommentWrite", CommentWriteSchema);
  const CustomerWrite = registry.register("CustomerWrite", CustomerWriteSchema);
  const InstallRequest = registry.register("InstallRequest", InstallRequestSchema);
  const InvoiceWrite = registry.register("InvoiceWrite", InvoiceWriteSchema);
  const ItemWrite = registry.register("ItemWrite", ItemWriteSchema);
  named(registry, "LineWrite", LineWriteSchema);
  const LinkWrite = registry.register("LinkWrite", LinkWriteSchema);
  const PaymentWrite = registry.register("PaymentWrite", PaymentWriteSchema);
  const PurchaseOrderWrite = registry.register("PurchaseOrderWrite", PurchaseOrderWriteSchema);
  named(registry, "ReceiptLine", ReceiptLineSchema);
  const ReceiveWrite = registry.register("ReceiveWrite", ReceiveWriteSchema);
  // Also the answer of both role-map operations.
  const RoleMap = registry.register("RoleMap", RoleMapSchema);
  const RunReport = registry.register("RunReport", RunReportSchema);
  const SupplierWrite = registry.register("SupplierWrite", SupplierWriteSchema);

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/admin",
    tags: ["erp"],
    summary: "Show whether the ERP is installed and running, and what an installation is doing",
    operationId: "erp.admin_status",
    responses: {
      "200": { description: "The ERP's state", content: { "application/json": { schema: Status } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/admin",
    tags: ["erp"],
    summary: "Remove the ERP's processes, address, sign-in and keys; the books stay for a later install",
    operationId: "erp.admin_remove",
    responses: {
      "200": { description: "The ERP's state", content: { "application/json": { schema: Status } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/admin/disable",
    tags: ["erp"],
    summary: "Stop the ERP; the books stay and erp.admin_enable starts it again",
    operationId: "erp.admin_disable",
    "x-omz-destructive": true,
    responses: {
      "200": { description: "The ERP's state", content: { "application/json": { schema: Status } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/admin/enable",
    tags: ["erp"],
    summary: "Start the ERP again after erp.admin_disable",
    operationId: "erp.admin_enable",
    responses: {
      "200": { description: "The ERP's state", content: { "application/json": { schema: Status } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/admin/install",
    tags: ["erp"],
    summary: "Install the ERP for a company; it runs in the background and erp.admin_status follows it",
    operationId: "erp.admin_install",
    request: {
      body: {
        content: {
          "application/json": { schema: InstallRequest },
        },
        required: true,
      },
    },
    responses: {
      "202": { description: "Installing", content: { "application/json": { schema: Status } } },
      "409": { description: "erp_busy: another ERP change is running" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/admin/keys",
    tags: ["erp"],
    summary: "List who has an ERP key, with their permissions and ERP roles",
    operationId: "erp.admin_keys_list",
    responses: {
      "200": { description: "The keys", content: { "application/json": { schema: KeyPage } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/admin/keys/{person}",
    tags: ["erp"],
    summary: "Revoke a person's ERP key; their next call issues a new one if they still hold an erp permission",
    operationId: "erp.admin_keys_revoke",
    request: {
      params: z.object({
        "person": z.uuid().openapi({ param: {"description":"The person's id"} }),
      }),
    },
    responses: {
      "204": { description: "Revoked" },
      "404": { description: "The person has no ERP key" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/admin/logs",
    tags: ["erp"],
    summary: "Read the last lines of one of the ERP's processes",
    operationId: "erp.admin_logs",
    request: {
      query: LogQuerySchema,
    },
    responses: {
      "200": { description: "The lines", content: { "application/json": { schema: Logs } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/admin/reconfigure",
    tags: ["erp"],
    summary: "Apply the address, sign-in, role map and webhooks to the ERP again",
    description: "Saves url and hook_url first when given. Without hook_url, webhooks go to the daemon's internal listener, which on K3s is at the daemon's address.",
    operationId: "erp.admin_reconfigure",
    request: {
      body: {
        description: "Addresses to save first; none to keep them",
        content: {
          "application/json": { schema: Addresses.nullable() },
        },
      },
    },
    responses: {
      "200": { description: "The ERP's state", content: { "application/json": { schema: Status } } },
      "422": { description: "An address is not http or https" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/admin/role-map",
    tags: ["erp"],
    summary: "Show which ERP roles each erp permission gives",
    operationId: "erp.admin_role_map_get",
    responses: {
      "200": { description: "The role map", content: { "application/json": { schema: RoleMap } } },
    },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/erp/admin/role-map",
    tags: ["erp"],
    summary: "Change which ERP roles each erp permission gives; people get them at their next call",
    operationId: "erp.admin_role_map_set",
    "x-omz-destructive": true,
    request: {
      body: {
        content: {
          "application/json": { schema: RoleMap },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The role map", content: { "application/json": { schema: RoleMap } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/admin/users/sync",
    tags: ["erp"],
    summary: "Turn off the ERP users of people who left or were deactivated, and revoke their keys",
    operationId: "erp.admin_users_sync",
    "x-omz-destructive": true,
    responses: {
      "200": { description: "What changed", content: { "application/json": { schema: Synced } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/approvals",
    tags: ["erp"],
    summary: "List purchase orders, bills and invoices waiting for approval, newest first",
    operationId: "erp.approvals_list",
    request: {
      query: ApprovalQuerySchema,
    },
    responses: {
      "200": { description: "A page of approvals", content: { "application/json": { schema: ApprovalPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/approvals/{doctype}/{id}",
    tags: ["erp"],
    summary: "Approve or reject a draft, or take another action of its approval workflow",
    operationId: "erp.approvals_act",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill or invoice"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: Act },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The approval after the action", content: { "application/json": { schema: Approval } } },
      "422": { description: "Not an action of this approval" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/bills",
    tags: ["erp"],
    summary: "List bills from suppliers, newest first, without their lines",
    operationId: "erp.bills_list",
    request: {
      query: DocumentQuerySchema,
    },
    responses: {
      "200": { description: "A page of bills", content: { "application/json": { schema: BillPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/bills",
    tags: ["erp"],
    summary: "Draft a bill from a submitted purchase order (from_po) or from a supplier and lines",
    operationId: "erp.bills_create",
    request: {
      body: {
        content: {
          "application/json": { schema: BillWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The draft", content: { "application/json": { schema: Bill } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/bills/{id}",
    tags: ["erp"],
    summary: "Get a bill with its lines",
    operationId: "erp.bills_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The bill's id"} }),
      }),
    },
    responses: {
      "200": { description: "The bill", content: { "application/json": { schema: Bill } } },
      "404": { description: "No such bill" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/bills/{id}",
    tags: ["erp"],
    summary: "Delete a draft bill; a submitted one is cancelled instead",
    operationId: "erp.bills_delete",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The bill's id"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "404": { description: "No such bill" },
      "409": { description: "erp_not_draft: it was submitted or cancelled" },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/erp/bills/{id}",
    tags: ["erp"],
    summary: "Change a draft bill: bill_no, bill_date, due_date or lines",
    operationId: "erp.bills_update",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The bill's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: BillWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The draft", content: { "application/json": { schema: Bill } } },
      "409": { description: "erp_not_draft" },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/bills/{id}/cancel",
    tags: ["erp"],
    summary: "Cancel a submitted bill; its postings are reversed",
    operationId: "erp.bills_cancel",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The bill's id"} }),
      }),
    },
    responses: {
      "200": { description: "The cancelled bill", content: { "application/json": { schema: Bill } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/bills/{id}/payments",
    tags: ["erp"],
    summary: "Pay a submitted bill; without amount, what is outstanding",
    operationId: "erp.bills_pay",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The bill's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: PaymentWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The submitted payment", content: { "application/json": { schema: Payment } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/bills/{id}/submit",
    tags: ["erp"],
    summary: "Submit a draft bill: it posts to the books as owed to the supplier",
    operationId: "erp.bills_submit",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The bill's id"} }),
      }),
    },
    responses: {
      "200": { description: "The submitted bill", content: { "application/json": { schema: Bill } } },
      "409": { description: "erp_not_draft" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/customers",
    tags: ["erp"],
    summary: "List customers with what each still owes",
    operationId: "erp.customers_list",
    request: {
      query: CustomerQuerySchema,
    },
    responses: {
      "200": { description: "A page of customers", content: { "application/json": { schema: CustomerPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/customers",
    tags: ["erp"],
    summary: "Add a customer",
    operationId: "erp.customers_create",
    request: {
      body: {
        content: {
          "application/json": { schema: CustomerWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The new customer", content: { "application/json": { schema: Customer } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/customers/{id}",
    tags: ["erp"],
    summary: "Get a customer",
    operationId: "erp.customers_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The customer's id"} }),
      }),
    },
    responses: {
      "200": { description: "The customer", content: { "application/json": { schema: Customer } } },
      "404": { description: "No such customer" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/customers/{id}",
    tags: ["erp"],
    summary: "Delete a customer no document uses; one in use answers 409 erp_linked, so disable it instead",
    operationId: "erp.customers_delete",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The customer's id"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "404": { description: "No such customer" },
      "409": { description: "erp_linked: documents use it; set disabled with erp.customers_update instead" },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/erp/customers/{id}",
    tags: ["erp"],
    summary: "Change a customer, or disable one; fields left out stay as they are",
    operationId: "erp.customers_update",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The customer's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: CustomerWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The customer", content: { "application/json": { schema: Customer } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/info",
    tags: ["erp"],
    summary: "Describe the ERP and what the caller may do in it",
    operationId: "erp.info",
    responses: {
      "200": { description: "The ERP and the caller", content: { "application/json": { schema: Info } } },
      "404": { description: "erp_not_installed" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/invoices",
    tags: ["erp"],
    summary: "List invoices to customers, newest first, without their lines",
    operationId: "erp.invoices_list",
    request: {
      query: DocumentQuerySchema,
    },
    responses: {
      "200": { description: "A page of invoices", content: { "application/json": { schema: InvoicePage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/invoices",
    tags: ["erp"],
    summary: "Draft an invoice to a customer",
    operationId: "erp.invoices_create",
    request: {
      body: {
        content: {
          "application/json": { schema: InvoiceWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The draft", content: { "application/json": { schema: Invoice } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/invoices/{id}",
    tags: ["erp"],
    summary: "Get an invoice with its lines",
    operationId: "erp.invoices_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The invoice's id"} }),
      }),
    },
    responses: {
      "200": { description: "The invoice", content: { "application/json": { schema: Invoice } } },
      "404": { description: "No such invoice" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/invoices/{id}",
    tags: ["erp"],
    summary: "Delete a draft invoice; a submitted one is cancelled instead",
    operationId: "erp.invoices_delete",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The invoice's id"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "404": { description: "No such invoice" },
      "409": { description: "erp_not_draft: it was submitted or cancelled" },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/erp/invoices/{id}",
    tags: ["erp"],
    summary: "Change a draft invoice; lines sent replace the lines it has",
    operationId: "erp.invoices_update",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The invoice's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: InvoiceWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The draft", content: { "application/json": { schema: Invoice } } },
      "409": { description: "erp_not_draft" },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/invoices/{id}/cancel",
    tags: ["erp"],
    summary: "Cancel a submitted invoice; its postings are reversed",
    operationId: "erp.invoices_cancel",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The invoice's id"} }),
      }),
    },
    responses: {
      "200": { description: "The cancelled invoice", content: { "application/json": { schema: Invoice } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/invoices/{id}/payments",
    tags: ["erp"],
    summary: "Record a customer's payment of a submitted invoice; without amount, what is outstanding",
    operationId: "erp.invoices_pay",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The invoice's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: PaymentWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The submitted payment", content: { "application/json": { schema: Payment } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/invoices/{id}/submit",
    tags: ["erp"],
    summary: "Submit a draft invoice: it posts to the books as owed by the customer",
    operationId: "erp.invoices_submit",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The invoice's id"} }),
      }),
    },
    responses: {
      "200": { description: "The submitted invoice", content: { "application/json": { schema: Invoice } } },
      "409": { description: "erp_not_draft" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/items",
    tags: ["erp"],
    summary: "List items: what the company buys and sells",
    operationId: "erp.items_list",
    request: {
      query: GroupQuerySchema,
    },
    responses: {
      "200": { description: "A page of items", content: { "application/json": { schema: ItemPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/items",
    tags: ["erp"],
    summary: "Add an item",
    operationId: "erp.items_create",
    request: {
      body: {
        content: {
          "application/json": { schema: ItemWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The new item", content: { "application/json": { schema: Item } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/items/{id}",
    tags: ["erp"],
    summary: "Get an item",
    operationId: "erp.items_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The item code"} }),
      }),
    },
    responses: {
      "200": { description: "The item", content: { "application/json": { schema: Item } } },
      "404": { description: "No such item" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/items/{id}",
    tags: ["erp"],
    summary: "Delete an item no document or stock uses; one in use answers 409 erp_linked, so disable it instead",
    operationId: "erp.items_delete",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The item code"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "404": { description: "No such item" },
      "409": { description: "erp_linked: documents use it; set disabled with erp.items_update instead" },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/erp/items/{id}",
    tags: ["erp"],
    summary: "Change an item; the code stays, fields left out stay as they are",
    operationId: "erp.items_update",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The item code"} }),
      }),
      body: {
        content: {
          "application/json": { schema: ItemWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The item", content: { "application/json": { schema: Item } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/payments",
    tags: ["erp"],
    summary: "List payments to suppliers and from customers, newest first",
    operationId: "erp.payments_list",
    request: {
      query: PaymentQuerySchema,
    },
    responses: {
      "200": { description: "A page of payments", content: { "application/json": { schema: PaymentPage } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/payments/{id}",
    tags: ["erp"],
    summary: "Get a payment with the documents it settles",
    operationId: "erp.payments_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The payment's id"} }),
      }),
    },
    responses: {
      "200": { description: "The payment", content: { "application/json": { schema: Payment } } },
      "404": { description: "No such payment" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/payments/{id}/cancel",
    tags: ["erp"],
    summary: "Cancel a submitted payment; the documents it settled are owed again",
    operationId: "erp.payments_cancel",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The payment's id"} }),
      }),
    },
    responses: {
      "200": { description: "The cancelled payment", content: { "application/json": { schema: Payment } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/purchase-orders",
    tags: ["erp"],
    summary: "List purchase orders, newest first, without their lines",
    operationId: "erp.pos_list",
    request: {
      query: DocumentQuerySchema,
    },
    responses: {
      "200": { description: "A page of purchase orders", content: { "application/json": { schema: PurchaseOrderPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/purchase-orders",
    tags: ["erp"],
    summary: "Draft a purchase order; submit it to place the order",
    operationId: "erp.pos_create",
    request: {
      body: {
        content: {
          "application/json": { schema: PurchaseOrderWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The draft", content: { "application/json": { schema: PurchaseOrder } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/purchase-orders/{id}",
    tags: ["erp"],
    summary: "Get a purchase order with its lines",
    operationId: "erp.pos_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The purchase order's id"} }),
      }),
    },
    responses: {
      "200": { description: "The purchase order", content: { "application/json": { schema: PurchaseOrder } } },
      "404": { description: "No such purchase order" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/purchase-orders/{id}",
    tags: ["erp"],
    summary: "Delete a draft purchase order; a submitted one is cancelled instead",
    operationId: "erp.pos_delete",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The purchase order's id"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "404": { description: "No such purchase order" },
      "409": { description: "erp_not_draft: it was submitted or cancelled" },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/erp/purchase-orders/{id}",
    tags: ["erp"],
    summary: "Change a draft purchase order; lines sent replace the lines it has",
    operationId: "erp.pos_update",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The purchase order's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: PurchaseOrderWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The draft", content: { "application/json": { schema: PurchaseOrder } } },
      "409": { description: "erp_not_draft: it was submitted" },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/purchase-orders/{id}/cancel",
    tags: ["erp"],
    summary: "Cancel a submitted purchase order",
    operationId: "erp.pos_cancel",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The purchase order's id"} }),
      }),
    },
    responses: {
      "200": { description: "The cancelled purchase order", content: { "application/json": { schema: PurchaseOrder } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/purchase-orders/{id}/receipts",
    tags: ["erp"],
    summary: "Record goods received against a submitted purchase order; without lines, everything still to receive",
    operationId: "erp.pos_receive",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The purchase order's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: ReceiveWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The purchase order after the receipt", content: { "application/json": { schema: PurchaseOrder } } },
      "409": { description: "erp_not_submitted" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/purchase-orders/{id}/submit",
    tags: ["erp"],
    summary: "Submit a draft purchase order: the order is placed with the supplier",
    operationId: "erp.pos_submit",
    "x-omz-destructive": true,
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The purchase order's id"} }),
      }),
    },
    responses: {
      "200": { description: "The submitted purchase order", content: { "application/json": { schema: PurchaseOrder } } },
      "409": { description: "erp_not_draft" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/reports",
    tags: ["erp"],
    summary: "List the reports erp.reports_run runs",
    operationId: "erp.reports_list",
    responses: {
      "200": { description: "The reports", content: { "application/json": { schema: ReportPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/reports/{name}/run",
    tags: ["erp"],
    summary: "Run a report for a period; without dates, the fiscal year so far",
    operationId: "erp.reports_run",
    "x-omz-read-only": true,
    request: {
      params: z.object({
        "name": z.string().openapi({ param: {"description":"The report's name, as erp.reports_list shows it"} }),
      }),
      body: {
        content: {
          "application/json": { schema: RunReport },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The report's columns, rows and totals", content: { "application/json": { schema: ReportResult } } },
      "404": { description: "Not one of the reports" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/search",
    tags: ["erp"],
    summary: "Find documents, suppliers, customers and items by id or name",
    operationId: "erp.search",
    request: {
      query: SearchQuerySchema,
    },
    responses: {
      "200": { description: "The hits, grouped by type", content: { "application/json": { schema: HitPage } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/suppliers",
    tags: ["erp"],
    summary: "List suppliers with what is still owed to each",
    operationId: "erp.suppliers_list",
    request: {
      query: GroupQuerySchema,
    },
    responses: {
      "200": { description: "A page of suppliers", content: { "application/json": { schema: SupplierPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/suppliers",
    tags: ["erp"],
    summary: "Add a supplier",
    operationId: "erp.suppliers_create",
    request: {
      body: {
        content: {
          "application/json": { schema: SupplierWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The new supplier", content: { "application/json": { schema: Supplier } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/suppliers/{id}",
    tags: ["erp"],
    summary: "Get a supplier",
    operationId: "erp.suppliers_get",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The supplier's id"} }),
      }),
    },
    responses: {
      "200": { description: "The supplier", content: { "application/json": { schema: Supplier } } },
      "404": { description: "No such supplier" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/suppliers/{id}",
    tags: ["erp"],
    summary: "Delete a supplier no document uses; one in use answers 409 erp_linked, so disable it instead",
    operationId: "erp.suppliers_delete",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The supplier's id"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "404": { description: "No such supplier" },
      "409": { description: "erp_linked: documents use it; set disabled with erp.suppliers_update instead" },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/erp/suppliers/{id}",
    tags: ["erp"],
    summary: "Change a supplier; fields left out stay as they are",
    operationId: "erp.suppliers_update",
    request: {
      params: z.object({
        "id": z.string().openapi({ param: {"description":"The supplier's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: SupplierWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The supplier", content: { "application/json": { schema: Supplier } } },
      "422": { description: "A field is wrong; error.fields names it" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/{doctype}/{id}/comments",
    tags: ["erp"],
    summary: "List the comments on a document, newest first",
    operationId: "erp.comments_list",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
      }),
    },
    responses: {
      "200": { description: "The comments", content: { "application/json": { schema: CommentPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/{doctype}/{id}/comments",
    tags: ["erp"],
    summary: "Comment on a document",
    operationId: "erp.comments_create",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: CommentWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The comment", content: { "application/json": { schema: Comment } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/{doctype}/{id}/comments/{comment}",
    tags: ["erp"],
    summary: "Delete a comment on a document: your own, or anyone's as an ERP admin",
    operationId: "erp.comments_delete",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
        "comment": z.string().openapi({ param: {"description":"The comment's id"} }),
      }),
    },
    responses: {
      "204": { description: "Deleted" },
      "403": { description: "Someone else's comment, and the caller has no erp:admin" },
      "404": { description: "No such comment on the document" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/{doctype}/{id}/files",
    tags: ["erp"],
    summary: "List the files attached to a document, newest first",
    operationId: "erp.files_list",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
      }),
    },
    responses: {
      "200": { description: "The files", content: { "application/json": { schema: FilePage } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/erp/{doctype}/{id}/links",
    tags: ["erp"],
    summary: "List the tasks, chat topics and doc pages linked to a document",
    operationId: "erp.links_list",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
      }),
    },
    responses: {
      "200": { description: "The links, newest first", content: { "application/json": { schema: LinkPage } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/erp/{doctype}/{id}/links",
    tags: ["erp"],
    summary: "Link a document to a task, chat topic or doc page",
    operationId: "erp.links_create",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
      }),
      body: {
        content: {
          "application/json": { schema: LinkWrite },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The link", content: { "application/json": { schema: Link } } },
      "409": { description: "already_exists: the document already links there" },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/erp/{doctype}/{id}/links/{link}",
    tags: ["erp"],
    summary: "Remove a link from a document",
    operationId: "erp.links_delete",
    request: {
      params: z.object({
        "doctype": z.string().openapi({ param: {"description":"purchase_order, bill, invoice, payment, supplier, customer or item"} }),
        "id": z.string().openapi({ param: {"description":"The document's id"} }),
        "link": z.uuid().openapi({ param: {"description":"The link's id"} }),
      }),
    },
    responses: {
      "204": { description: "Removed" },
      "404": { description: "No such link on the document" },
    },
  });
}

let declared = false;

export function openapi(): OpenApi {
  if (!declared) {
    operations();
    declared = true;
  }
  return moduleOpenApi(registry, {
    title: "omz-erp",
    description: "Omegastar Zero ERP module: runs ERPNext as a separate service and serves the ERP API",
  });
}
