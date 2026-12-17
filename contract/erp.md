# ERP API

The wire shapes of the `erp.*` operations that the app's ERP pages, the `omzero erp` commands and the `erp_*` MCP tools share. The server proxies each call to the ERP service as the caller, with that person's own key, so the books record who did what.

Every path below starts with `/api/v1/erp`. Errors follow [errors.md](errors.md).

## Common shapes

| Shape | JSON |
|-------|------|
| `Money` | `{"amount": "22680.00", "currency": "USD"}`. `amount` is a decimal string with a dot, never a JSON number. |
| Date | `"2026-12-16"`, a calendar date with no time zone. |
| Time | RFC 3339, as `"2026-12-16T09:30:00Z"`. |
| `DocState` | `"draft"`, `"submitted"` or `"cancelled"`. Only a draft may be edited. Submit turns a draft into a posted document; cancel reverses a submitted one. |
| `Items<T>` | `{"items": [T], "next_cursor": "…" \| null}`. Pass `cursor` to get the next page; `limit` is 50 by default and at most 200. |
| `Person` | `{"email": "ada@example.com", "name": "Ada Lovelace"}`. |

Every document also carries:

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | The document's name in the books, such as `PUR-ORD-2026-00003`. It goes into paths as is, URL-encoded. |
| `state` | `DocState` | |
| `status` | string | The status the books show, such as `Unpaid`, `Overdue`, `Paid`, `To Receive and Bill` or `Completed`. For people to read; programs match on `state` and the list filters. |
| `workflow_state` | string or null | The approval step, such as `Pending`, `Approved` or `Rejected`, when an approval workflow covers the document type. |
| `owner` | `Person` | Who created it. |
| `submitted_by` | `Person` or null | Who submitted it. |
| `modified` | Time | |
| `desk_url` | string | The document's address in the ERP service's own web interface. |

### Lines

Purchase orders, bills and invoices have `lines`:

```json
{"item": "CER-MEDIA-1T", "item_name": "Ceramic media, 1 t bag", "description": null, "qty": 12, "uom": "Nos",
 "rate": {"amount": "1890.00", "currency": "USD"}, "amount": {"amount": "22680.00", "currency": "USD"}, "received_qty": 12}
```

`qty` and `received_qty` are JSON numbers. A line sent in a create or update body has `item`, `qty` and optionally `rate` (a decimal string), `uom` and `description`. Without `rate` the server takes the item's price.

## Validation errors

A body the books refuse answers `422` with code `erp_invalid`, and `error.fields` names each field that failed:

```json
{"error": {"code": "erp_invalid", "message": "Due date cannot be before the bill date.", "hint": "",
           "fields": {"due_date": "Due date cannot be before the bill date."}}}
```

Field names are the body's own, with `lines.<index>.<field>` for a line, as `lines.0.qty`. A message the books do not tie to a field goes in `message` only. `403 forbidden`: the caller's ERP role does not allow it. `409 erp_not_draft` means the document is no longer a draft, and `409 erp_conflict` means someone else changed it while the caller was editing. `409 erp_linked` means other records use the supplier, customer or item being deleted; the message gives the books' reason and the hint names the update that disables it instead.

## Service

`GET /info` (`erp.info`) describes the service and the caller:

```json
{"configured": true, "company": "Example Works", "currency": "USD", "desk_url": "https://erp.example.com",
 "user": {"email": "ada@example.com", "name": "Ada Lovelace"}, "roles": ["Accounts User", "Purchase User"],
 "can": {"purchase": true, "accounts": true, "approve": true, "admin": false},
 "counts": {"purchase_orders": 5, "bills": 4, "invoices": 2, "payments": 2, "suppliers": 5, "items": 6, "approvals": 1},
 "status": "ready"}
```

`configured` is false while the service is installed but not ready; `status` is then `"installing"` or `"error"` and `detail` says why. `counts` may be absent. `can` is what the caller's ERP role allows, so the app shows only the actions that will work. `permissions` lists the caller's `erp:*` permissions in Omegastar Zero.

Before an admin installs the books, `erp.info` answers `404` with code `erp_not_installed`. Clients treat exactly that answer as "not installed" and show how to install; any other `404` means the server has no ERP routes and is an error. A turned-off ERP answers `200` with `configured: false`, `status: "error"` and a `detail` saying so.

## Operations

| Operation | Method and path | Query or body | Answer |
|-----------|-----------------|---------------|--------|
| `erp.suppliers_list` | GET `/suppliers` | `q`, `group`, `cursor`, `limit` | `Items<Supplier>` |
| `erp.suppliers_get` | GET `/suppliers/{id}` | | `Supplier` |
| `erp.suppliers_create` | POST `/suppliers` | `SupplierWrite` | `Supplier` |
| `erp.suppliers_update` | PATCH `/suppliers/{id}` | `SupplierWrite`, every field optional | `Supplier` |
| `erp.suppliers_delete` | DELETE `/suppliers/{id}` | | 204; `409 erp_linked` when documents use it |
| `erp.customers_list` | GET `/customers` | `q`, `cursor`, `limit` | `Items<Customer>` |
| `erp.customers_get` | GET `/customers/{id}` | | `Customer` |
| `erp.customers_create` | POST `/customers` | `CustomerWrite` | `Customer` |
| `erp.customers_update` | PATCH `/customers/{id}` | `CustomerWrite`, every field optional | `Customer` |
| `erp.customers_delete` | DELETE `/customers/{id}` | | 204; `409 erp_linked` when documents use it |
| `erp.items_list` | GET `/items` | `q`, `group`, `cursor`, `limit` | `Items<Item>` |
| `erp.items_get` | GET `/items/{id}` | | `Item` |
| `erp.items_create` | POST `/items` | `ItemWrite` | `Item` |
| `erp.items_update` | PATCH `/items/{id}` | `ItemWrite` without `code`, every field optional | `Item` |
| `erp.items_delete` | DELETE `/items/{id}` | | 204; `409 erp_linked` when documents or stock use it |
| `erp.pos_list` | GET `/purchase-orders` | `status`, `supplier`, `q`, `cursor`, `limit` | `Items<PurchaseOrder>` without `lines` |
| `erp.pos_get` | GET `/purchase-orders/{id}` | | `PurchaseOrder` |
| `erp.pos_create` | POST `/purchase-orders` | `{supplier, date?, required_by, lines, notes?}` | `PurchaseOrder`, a draft |
| `erp.pos_update` | PATCH `/purchase-orders/{id}` | the same fields, optional; a draft only | `PurchaseOrder` |
| `erp.pos_delete` | DELETE `/purchase-orders/{id}` | a draft only | 204; `409 erp_not_draft` once submitted or cancelled |
| `erp.pos_submit` | POST `/purchase-orders/{id}/submit` | | `PurchaseOrder` |
| `erp.pos_cancel` | POST `/purchase-orders/{id}/cancel` | | `PurchaseOrder` |
| `erp.pos_receive` | POST `/purchase-orders/{id}/receipts` | `{lines?: [{item, qty}]}`; without `lines`, everything still to receive | `PurchaseOrder` |
| `erp.bills_list` | GET `/bills` | `status`, `supplier`, `due_before`, `q`, `cursor`, `limit` | `Items<Bill>` without `lines` |
| `erp.bills_get` | GET `/bills/{id}` | | `Bill` |
| `erp.bills_create` | POST `/bills` | `{from_po}` or `{supplier, lines}`, plus `bill_no?`, `bill_date?`, `due_date?` | `Bill`, a draft |
| `erp.bills_update` | PATCH `/bills/{id}` | `bill_no`, `bill_date`, `due_date`, `lines`, optional; a draft only | `Bill` |
| `erp.bills_delete` | DELETE `/bills/{id}` | a draft only | 204; `409 erp_not_draft` once submitted or cancelled |
| `erp.bills_submit` | POST `/bills/{id}/submit` | | `Bill` |
| `erp.bills_cancel` | POST `/bills/{id}/cancel` | | `Bill` |
| `erp.bills_pay` | POST `/bills/{id}/payments` | `PaymentWrite` | `Payment`, submitted |
| `erp.invoices_list` | GET `/invoices` | `status`, `customer`, `due_before`, `q`, `cursor`, `limit` | `Items<Invoice>` without `lines` |
| `erp.invoices_get` | GET `/invoices/{id}` | | `Invoice` |
| `erp.invoices_create` | POST `/invoices` | `{customer, posting_date?, due_date?, customer_ref?, lines}` | `Invoice`, a draft |
| `erp.invoices_update` | PATCH `/invoices/{id}` | the same fields, optional; a draft only | `Invoice` |
| `erp.invoices_delete` | DELETE `/invoices/{id}` | a draft only | 204; `409 erp_not_draft` once submitted or cancelled |
| `erp.invoices_submit` | POST `/invoices/{id}/submit` | | `Invoice` |
| `erp.invoices_cancel` | POST `/invoices/{id}/cancel` | | `Invoice` |
| `erp.invoices_pay` | POST `/invoices/{id}/payments` | `PaymentWrite` | `Payment`, submitted |
| `erp.payments_list` | GET `/payments` | `type` (`pay` or `receive`), `party`, `q`, `cursor`, `limit` | `Items<Payment>` |
| `erp.payments_get` | GET `/payments/{id}` | | `Payment` |
| `erp.payments_cancel` | POST `/payments/{id}/cancel` | | `Payment` |
| `erp.approvals_list` | GET `/approvals` | `mine` (default true), `cursor`, `limit` | `Items<Approval>` |
| `erp.approvals_act` | POST `/approvals/{doctype}/{id}` | `{action}`, one of the approval's `actions`; needs `erp:write` or `erp:approve` | `Approval` |
| `erp.reports_list` | GET `/reports` | | `Items<Report>` |
| `erp.reports_run` | POST `/reports/{name}/run` | `{from?, to?, filters?}` | `ReportResult` |
| `erp.links_list` | GET `/{doctype}/{id}/links` | | `Items<Link>` |
| `erp.links_create` | POST `/{doctype}/{id}/links` | `{kind, target, title}` | `Link` |
| `erp.links_delete` | DELETE `/{doctype}/{id}/links/{link}` | | 204 |
| `erp.comments_list` | GET `/{doctype}/{id}/comments` | | `Items<Comment>` |
| `erp.comments_create` | POST `/{doctype}/{id}/comments` | `{body}` | `Comment` |
| `erp.comments_delete` | DELETE `/{doctype}/{id}/comments/{comment}` | the caller's own comment, or anyone's with `erp:admin` | 204; `403 forbidden` for someone else's |
| `erp.files_list` | GET `/{doctype}/{id}/files` | | `Items<File>` |
| `erp.search` | GET `/search` | `q`, `types?` (comma-separated doctypes), `limit?` (per type, 10 by default, at most 50) | `Items<Hit>` |

Deleting a supplier, customer or item works only while nothing in the books uses it; otherwise disable it by sending `{"disabled": true}` to its update, and it stays on the documents that name it but is no longer offered for new ones. Deleting a document works only on a draft; a submitted one is cancelled and a cancelled one stays. Every delete is written to the audit log.

Submit, cancel, receive, pay and approval actions post to the books and cannot be repeated safely. They carry `x-omz-destructive`. `erp.reports_run` carries `x-omz-read-only`.

### List filters

| List | `status` values |
|------|-----------------|
| Purchase orders | `draft`, `awaiting_approval`, `to_receive`, `to_bill`, `completed`, `cancelled` |
| Bills | `draft`, `awaiting_approval`, `unpaid`, `overdue`, `paid`, `cancelled` |
| Invoices | `draft`, `unpaid`, `overdue`, `paid`, `cancelled` |

`q` matches the id and the party's name. `due_before` is a date and keeps documents due on or before it.

### Documents

`Supplier`:

```json
{"id": "Calder Thermal Storage", "name": "Calder Thermal Storage", "group": "Raw Material", "country": "United States",
 "tax_id": null, "email": "ap@calder.example", "phone": null, "currency": "USD", "disabled": false,
 "outstanding": {"amount": "22680.00", "currency": "USD"}, "modified": "…", "desk_url": "…"}
```

`SupplierWrite` is `{name, group?, country?, tax_id?, email?, phone?, currency?, disabled?}`. `Customer` has `id`, `name`, `group`, `email`, `currency`, `disabled`, `outstanding`, `modified` and `desk_url`. `CustomerWrite` is `{name, group?, email?, currency?, disabled?}`; `name` is needed only to create one.

`Item`:

```json
{"id": "CER-MEDIA-1T", "name": "Ceramic media, 1 t bag", "group": "Raw Material", "uom": "Nos", "description": null,
 "is_stock_item": true, "rate": {"amount": "1890.00", "currency": "USD"}, "disabled": false, "modified": "…", "desk_url": "…"}
```

`ItemWrite` is `{code, name, group?, uom?, description?, is_stock_item?, rate?, disabled?}`, with `rate` a decimal string.

`PurchaseOrder` adds `supplier`, `supplier_name`, `date`, `required_by`, `total` (`Money`), `received_percent` and `billed_percent` (0 to 100), `notes` and `lines`.

`Bill` adds `supplier`, `supplier_name`, `bill_no` (the supplier's own invoice number), `bill_date`, `posting_date`, `due_date`, `purchase_order` (or null), `receipts` (receipt ids), `total`, `outstanding` and `lines`.

`Invoice` adds `customer`, `customer_name`, `customer_ref`, `posting_date`, `due_date`, `total`, `outstanding` and `lines`.

`Payment`:

```json
{"id": "ACC-PAY-2026-00002", "type": "pay", "party_type": "supplier", "party": "Desert Steel Fabrication",
 "party_name": "Desert Steel Fabrication", "date": "2026-12-12", "amount": {"amount": "14832.00", "currency": "USD"},
 "mode": "Wire Transfer", "reference": "WIRE-117", "references": [{"doctype": "bill", "id": "ACC-PINV-2026-00002",
 "allocated": {"amount": "14832.00", "currency": "USD"}}], "state": "submitted", "status": "Submitted", "…": "…"}
```

`PaymentWrite` is `{amount, date?, mode?, reference?, reference_date?}`, with `amount` a decimal string. Without `amount` the server pays what is outstanding. `mode` defaults to the company's default mode of payment.

`Approval`:

```json
{"doctype": "bill", "id": "ACC-PINV-2026-00004", "title": "Mesa Logistics", "total": {"amount": "4350.00", "currency": "USD"},
 "workflow_state": "Pending", "actions": ["Approve", "Reject"], "requested_by": {"email": "…", "name": "…"}, "modified": "…"}
```

`doctype` in approvals and in link paths is one of `purchase_order`, `bill`, `invoice`, `payment`, `supplier` and `item`.

`Report` is `{"name": "Accounts Payable", "description": "…", "filters": ["to", "supplier"]}`. The server allows General Ledger, Trial Balance, Profit and Loss Statement, Balance Sheet, Cash Flow, Accounts Payable, Accounts Receivable and Purchase Register.

`ReportResult`:

```json
{"columns": [{"key": "party", "label": "Supplier", "type": "text"}, {"key": "outstanding", "label": "Outstanding", "type": "money"}],
 "rows": [{"party": "Mesa Logistics", "outstanding": "4350.00"}], "currency": "USD", "totals": {"outstanding": "27030.00"}}
```

Column `type` is `text`, `date`, `number`, `money` or `link`. A money cell is a decimal string in the result's `currency`.

### Links

A link ties a document to something in Omegastar Zero:

```json
{"id": "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d", "kind": "doc", "target": "0193b0c4-…", "title": "Calder supply agreement",
 "url": "/docs/pages/0193b0c4-…", "detail": null, "created_by": {"email": "…", "name": "…"}, "created_at": "…"}
```

`kind` is `task`, `chat` or `doc`. `target` is the object's id: a page id for a doc, a task id, or a chat narrow such as `stream/procurement/topic/Calder`. `url` is the app path that opens it, and `detail` is a short line such as `Task · @Bob` or `Chat · 4 messages`.

### Comments, files and search

`Comment` is `{"id": "…", "body": "…", "author": Person, "created_at": "…"}`; `body` is the comment as the books keep it and may hold simple HTML. `File` is `{"id", "name", "url", "size", "private", "created_at"}`; a private file's `url` needs a sign-in to the ERP service. `Hit` is `{"doctype", "id", "title", "status", "url", "desk_url"}`, where `url` is the app page that opens it.

## Permissions

| Permission | Allows |
|------------|--------|
| `erp:read` | every list, get, report, comment and link read, `erp.info` and `erp.search` |
| `erp:write` | creating, changing and deleting drafts, suppliers, customers and items; submit, cancel, receive, pay, comments and links; also approval actions |
| `erp:approve` | `erp.approvals_act` without `erp:write` |
| `erp:admin` | the `erp.admin_*` operations, deleting anyone's comment, and `services.backup` and `services.restore` of the module `erp` |

Every call runs in the books as the caller, so the books may refuse it for the caller's ERP role (`403 forbidden`) even with the permission. A person with no `erp:*` permission gets `403` from every operation.

## Admin

These run the ERP service itself and need `erp:admin`.

| Operation | Method and path | Query or body | Answer |
|-----------|-----------------|---------------|--------|
| `erp.admin_status` | GET `/admin` | | `Status` |
| `erp.admin_install` | POST `/admin/install` | `{company: {name, abbr?, currency?, country?, timezone?}}` | `202`, `Status` |
| `erp.admin_enable` | POST `/admin/enable` | | `Status` |
| `erp.admin_disable` | POST `/admin/disable` | | `Status` |
| `erp.admin_remove` | DELETE `/admin` | | `Status` |
| `erp.admin_reconfigure` | POST `/admin/reconfigure` | `{url?, hook_url?}`, or no body | `Status` |
| `erp.admin_logs` | GET `/admin/logs` | `process?` (`backend` by default), `lines?` | `{process, text}` |
| `erp.admin_role_map_get` | GET `/admin/role-map` | | `{roles: {permission: [role]}}` |
| `erp.admin_role_map_set` | PUT `/admin/role-map` | `{roles: {permission: [role]}}` | the role map |
| `erp.admin_keys_list` | GET `/admin/keys` | | `Items<Key>` |
| `erp.admin_keys_revoke` | DELETE `/admin/keys/{person}` | | 204 |
| `erp.admin_users_sync` | POST `/admin/users/sync` | | `{disabled: [email], kept}` |

`Status` is `{phase, enabled, health, step, error, company, desk_url, image, installed_at, people}`; `phase` is `absent`, `installing`, `installed` or `failed`, and `health` is `missing`, `stopped`, `starting` or `ready`.

`erp.admin_reconfigure` saves `url` (the address people open the ERP at) and `hook_url` (where the ERP sends its webhooks) before it applies the settings to the ERP. A field left out stays, an empty string goes back to the default, and anything but an http or https address gets `422 erp_invalid`. By default the ERP sends them to the daemon's internal listener, at `[runtime] daemon_address` and `[services] internal_port`. Without either, no webhooks go out and nobody gets ERP notices.

Backups are not `erp.*` operations. `services.backup` with id `erp` archives the books (the MariaDB dump) and their files. `services.restore` puts an archive back, migrates it and issues everyone's ERP key again.
