//! Purchase orders, bills, invoices and payments: list, read, write drafts, submit, cancel, receive and pay.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use omz_core::{Actor, AppState};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::OpenApi;

use crate::api::{self, Query as Filters};
use crate::docs::{self, Bill, Context, Invoice, Kind, Payment, PurchaseOrder};
use crate::frappe::ListCall;
use crate::keys::{Session, with_session};
use crate::model::{ErpError, ErpResult, Items, Paging};
use crate::writes::Mode;
use crate::writes::{
    self, BillWrite, Check, InvoiceWrite, PaymentWrite, PurchaseOrderWrite, ReceiveWrite,
};
use crate::{READ, WRITE};

const COMMON_FIELDS: [&str; 6] = [
    "name",
    "docstatus",
    "status",
    "owner",
    "modified_by",
    "modified",
];
const PO_FIELDS: [&str; 10] = [
    "supplier",
    "supplier_name",
    "transaction_date",
    "schedule_date",
    "grand_total",
    "currency",
    "per_received",
    "per_billed",
    "remarks",
    "company",
];
const BILL_FIELDS: [&str; 10] = [
    "supplier",
    "supplier_name",
    "bill_no",
    "bill_date",
    "posting_date",
    "due_date",
    "grand_total",
    "outstanding_amount",
    "currency",
    "company",
];
const INVOICE_FIELDS: [&str; 9] = [
    "customer",
    "customer_name",
    "po_no",
    "posting_date",
    "due_date",
    "grand_total",
    "outstanding_amount",
    "currency",
    "company",
];
const PAYMENT_FIELDS: [&str; 11] = [
    "payment_type",
    "party_type",
    "party",
    "party_name",
    "posting_date",
    "paid_amount",
    "received_amount",
    "paid_from_account_currency",
    "paid_to_account_currency",
    "mode_of_payment",
    "reference_no",
];
const PO_STATUSES: &str = "draft, awaiting_approval, to_receive, to_bill, completed, cancelled";
const BILL_STATUSES: &str = "draft, awaiting_approval, unpaid, overdue, paid, cancelled";
const INVOICE_STATUSES: &str = "draft, unpaid, overdue, paid, cancelled";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/erp/purchase-orders",
            get(pos_list).post(pos_create),
        )
        .route(
            "/api/v1/erp/purchase-orders/{id}",
            get(pos_get).patch(pos_update).delete(pos_delete),
        )
        .route("/api/v1/erp/purchase-orders/{id}/submit", post(pos_submit))
        .route("/api/v1/erp/purchase-orders/{id}/cancel", post(pos_cancel))
        .route(
            "/api/v1/erp/purchase-orders/{id}/receipts",
            post(pos_receive),
        )
        .route("/api/v1/erp/bills", get(bills_list).post(bills_create))
        .route(
            "/api/v1/erp/bills/{id}",
            get(bills_get).patch(bills_update).delete(bills_delete),
        )
        .route("/api/v1/erp/bills/{id}/submit", post(bills_submit))
        .route("/api/v1/erp/bills/{id}/cancel", post(bills_cancel))
        .route("/api/v1/erp/bills/{id}/payments", post(bills_pay))
        .route(
            "/api/v1/erp/invoices",
            get(invoices_list).post(invoices_create),
        )
        .route(
            "/api/v1/erp/invoices/{id}",
            get(invoices_get)
                .patch(invoices_update)
                .delete(invoices_delete),
        )
        .route("/api/v1/erp/invoices/{id}/submit", post(invoices_submit))
        .route("/api/v1/erp/invoices/{id}/cancel", post(invoices_cancel))
        .route("/api/v1/erp/invoices/{id}/payments", post(invoices_pay))
        .route("/api/v1/erp/payments", get(payments_list))
        .route("/api/v1/erp/payments/{id}", get(payments_get))
        .route("/api/v1/erp/payments/{id}/cancel", post(payments_cancel))
}

#[derive(OpenApi)]
#[openapi(paths(
    pos_list,
    pos_get,
    pos_create,
    pos_update,
    pos_delete,
    pos_submit,
    pos_cancel,
    pos_receive,
    bills_list,
    bills_get,
    bills_create,
    bills_update,
    bills_delete,
    bills_submit,
    bills_cancel,
    bills_pay,
    invoices_list,
    invoices_get,
    invoices_create,
    invoices_update,
    invoices_delete,
    invoices_submit,
    invoices_cancel,
    invoices_pay,
    payments_list,
    payments_get,
    payments_cancel
))]
pub(crate) struct DocumentsApi;

/// A list of purchase orders, bills or invoices.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct DocumentQuery {
    /// One of the list's statuses, such as `draft` or `unpaid`.
    status: Option<String>,
    /// Only this supplier's documents (purchase orders and bills).
    supplier: Option<String>,
    /// Only this customer's documents (invoices).
    customer: Option<String>,
    /// Keeps documents due on or before this date (bills and invoices).
    due_before: Option<String>,
    /// Matches the id and the party's name.
    q: Option<String>,
    /// At most 200; 50 when absent.
    limit: Option<u32>,
    /// `next_cursor` of the previous page.
    cursor: Option<String>,
}

impl DocumentQuery {
    fn paging(&self) -> Paging {
        Paging {
            limit: self.limit,
            cursor: self.cursor.clone(),
        }
    }
}

/// The filters of a document list. `workflow` says whether an approval workflow covers the type.
pub(crate) fn document_filters(
    kind: Kind,
    query: &DocumentQuery,
    workflow: Workflow,
    today: &str,
) -> ErpResult<Filters> {
    let mut filters = Filters::default();
    let mut check = Check::default();
    let (party, party_name, party_value) = if kind == Kind::Invoice {
        ("customer", "customer_name", query.customer.as_ref())
    } else {
        ("supplier", "supplier_name", query.supplier.as_ref())
    };
    filters.search(query.q.as_ref(), &["name", party_name]);
    if let Some(value) = party_value.map(|v| v.trim()).filter(|v| !v.is_empty()) {
        filters.add(party, "=", json!(value));
    }
    if kind != Kind::PurchaseOrder {
        check.date("due_before", query.due_before.as_ref());
        if let Some(date) = &query.due_before {
            filters.add("due_date", "<=", json!(date));
        }
    }
    if let Some(status) = query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let known = status_filters(kind, status, workflow, today, &mut filters);
        if !known {
            let allowed = match kind {
                Kind::PurchaseOrder => PO_STATUSES,
                Kind::Bill => BILL_STATUSES,
                Kind::Invoice | Kind::Payment | Kind::Supplier | Kind::Customer | Kind::Item => {
                    INVOICE_STATUSES
                }
            };
            check.fail("status", &format!("use one of {allowed}"));
        }
    }
    check.finish()?;
    Ok(filters)
}

/// Adds the filters of `status`; false when the list has no such status.
fn status_filters(
    kind: Kind,
    status: &str,
    workflow: Workflow,
    today: &str,
    filters: &mut Filters,
) -> bool {
    let approvable = kind == Kind::PurchaseOrder || kind == Kind::Bill;
    match status {
        "draft" => filters.add("docstatus", "=", json!(0)),
        "awaiting_approval" if approvable => {
            filters.add("docstatus", "=", json!(0));
            if workflow == Workflow::Covered {
                filters.add("workflow_state", "not in", json!(["", "Draft", "Rejected"]));
            }
        }
        "cancelled" => filters.add("docstatus", "=", json!(2)),
        "to_receive" if kind == Kind::PurchaseOrder => {
            filters.add("docstatus", "=", json!(1));
            filters.add("status", "in", json!(["To Receive and Bill", "To Receive"]));
        }
        "to_bill" if kind == Kind::PurchaseOrder => {
            filters.add("docstatus", "=", json!(1));
            filters.add("status", "in", json!(["To Receive and Bill", "To Bill"]));
        }
        "completed" if kind == Kind::PurchaseOrder => {
            filters.add("docstatus", "=", json!(1));
            filters.add("status", "in", json!(["Completed", "Closed"]));
        }
        "unpaid" if kind != Kind::PurchaseOrder => {
            filters.add("docstatus", "=", json!(1));
            filters.add("outstanding_amount", ">", json!(0));
        }
        "overdue" if kind != Kind::PurchaseOrder => {
            filters.add("docstatus", "=", json!(1));
            filters.add("outstanding_amount", ">", json!(0));
            filters.add("due_date", "<", json!(today));
        }
        "paid" if kind != Kind::PurchaseOrder => {
            filters.add("docstatus", "=", json!(1));
            filters.add("outstanding_amount", "=", json!(0));
            filters.add("is_return", "=", json!(0));
        }
        _other => return false,
    }
    true
}

fn today() -> String {
    Utc::now().date_naive().to_string()
}

/// Whether an approval workflow covers a document type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Workflow {
    Covered,
    Absent,
}

/// What [`post_or_cancel`] does to a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Posting {
    Submit,
    Cancel,
}

/// A document type and how one of its documents reads.
struct Shape<T> {
    kind: Kind,
    convert: fn(&Context, &Value) -> T,
}

const PO: Shape<PurchaseOrder> = Shape {
    kind: Kind::PurchaseOrder,
    convert: docs::purchase_order,
};
const BILL: Shape<Bill> = Shape {
    kind: Kind::Bill,
    convert: docs::bill,
};
const INVOICE: Shape<Invoice> = Shape {
    kind: Kind::Invoice,
    convert: docs::invoice,
};
const PAYMENT: Shape<Payment> = Shape {
    kind: Kind::Payment,
    convert: docs::payment,
};

/// The document types an approval workflow covers.
#[cfg_attr(test, mutants::skip)]
async fn workflows(session: &Session) -> ErpResult<Vec<String>> {
    let found = session
        .frappe
        .call("omz_bridge.api.workflows", &json!({}))
        .await?;
    Ok(serde_json::from_value(found).unwrap_or_default())
}

fn fields(own: &[&'static str], workflow: Workflow) -> Vec<&'static str> {
    let mut all: Vec<&'static str> = COMMON_FIELDS.to_vec();
    all.extend_from_slice(own);
    if workflow == Workflow::Covered {
        all.push("workflow_state");
    }
    all
}

/// One page of documents of `kind`.
#[cfg_attr(test, mutants::skip)]
async fn list<T>(
    state: &AppState,
    session: &Session,
    shape: Shape<T>,
    own: &[&'static str],
    query: &DocumentQuery,
) -> ErpResult<Items<T>> {
    let Shape { kind, convert } = shape;
    let covered = workflows(session)
        .await?
        .iter()
        .any(|d| d == kind.doctype());
    let workflow = if covered {
        Workflow::Covered
    } else {
        Workflow::Absent
    };
    let filters = document_filters(kind, query, workflow, &today())?;
    let paging = query.paging();
    let columns = fields(own, workflow);
    let found = api::rows(session, (kind, &columns), filters, "creation desc", &paging).await?;
    api::page(state, session, (kind, convert), found, &paging).await
}

/// Reads one document of `kind` as the caller.
async fn read<T>(state: &AppState, actor: &Actor, shape: Shape<T>, id: String) -> ErpResult<T> {
    let Shape { kind, convert } = shape;
    api::require(actor, READ)?;
    with_session(state, actor, |session| {
        let (state, id) = (state.clone(), id.clone());
        async move {
            let doc = session.frappe.get(kind.doctype(), &id).await?;
            api::one(&state, &session, kind, doc, convert).await
        }
    })
    .await
}

const PRICE_FIELDS: [&str; 4] = [
    "name",
    "standard_rate",
    "valuation_rate",
    "last_purchase_rate",
];

/// Lines sent without a rate take their item's price; the books would price them at zero.
#[cfg_attr(test, mutants::skip)]
async fn priced(session: &Session, mut doc: Value) -> ErpResult<Value> {
    let codes = writes::unpriced(&doc);
    if codes.is_empty() {
        return Ok(doc);
    }
    let call = ListCall {
        doctype: "Item",
        fields: &PRICE_FIELDS,
        fetch: u32::try_from(codes.len()).unwrap_or(u32::MAX),
        filters: vec![json!(["name", "in", codes])],
        or_filters: Vec::new(),
        order_by: "name asc",
        group_by: "",
        start: 0,
    };
    let items = session.frappe.list(&call).await?;
    let prices = items
        .iter()
        .filter_map(|item| {
            Some((
                item.get("name")?.as_str()?.to_owned(),
                docs::item_price(item),
            ))
        })
        .collect();
    writes::price(&mut doc, &prices);
    Ok(doc)
}

/// Inserts a new draft.
async fn create<T>(state: &AppState, actor: &Actor, shape: Shape<T>, doc: Value) -> ErpResult<T> {
    let Shape { kind, convert } = shape;
    with_session(state, actor, |session| {
        let (state, doc) = (state.clone(), doc.clone());
        async move {
            let doc = priced(&session, doc).await?;
            let made = session.frappe.insert(kind.doctype(), &doc).await?;
            api::one(&state, &session, kind, made, convert).await
        }
    })
    .await
}

/// Changes a draft.
async fn update<T>(
    state: &AppState,
    actor: &Actor,
    shape: Shape<T>,
    id: String,
    doc: Value,
) -> ErpResult<T> {
    let Shape { kind, convert } = shape;
    with_session(state, actor, |session| {
        let (state, id, doc) = (state.clone(), id.clone(), doc.clone());
        async move {
            let current = session.frappe.get(kind.doctype(), &id).await?;
            api::draft(kind, &current)?;
            let doc = priced(&session, doc).await?;
            let changed = session.frappe.update(kind.doctype(), &id, &doc).await?;
            api::one(&state, &session, kind, changed, convert).await
        }
    })
    .await
}

/// Deletes a draft. Submitted and cancelled documents stay in the books: `409 erp_not_draft`.
async fn discard(state: &AppState, actor: &Actor, kind: Kind, id: String) -> ErpResult<StatusCode> {
    api::require(actor, WRITE)?;
    with_session(state, actor, |session| {
        let id = id.clone();
        async move {
            let current = session.frappe.get(kind.doctype(), &id).await?;
            api::deletable(kind, &current)?;
            session
                .frappe
                .delete(kind.doctype(), &id)
                .await
                .map_err(|error| api::in_use(kind, &id, error))
        }
    })
    .await?;
    api::record(state, actor, (kind, "deleted"), &id, &json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Submits a draft or cancels a submitted document.
async fn post_or_cancel<T>(
    state: &AppState,
    actor: &Actor,
    shape: Shape<T>,
    id: String,
    posting: Posting,
) -> ErpResult<T> {
    let Shape { kind, convert } = shape;
    api::require(actor, WRITE)?;
    with_session(state, actor, |session| {
        let (state, id) = (state.clone(), id.clone());
        async move {
            let current = session.frappe.get(kind.doctype(), &id).await?;
            let done = match posting {
                Posting::Submit => {
                    api::draft(kind, &current)?;
                    session.frappe.submit(kind.doctype(), &id).await?
                }
                Posting::Cancel => {
                    api::submitted(kind, &current)?;
                    session.frappe.cancel(kind.doctype(), &id).await?
                }
            };
            api::one(&state, &session, kind, done, convert).await
        }
    })
    .await
}

/// Pays a submitted bill or records a customer's payment of an invoice, through the bridge.
async fn pay(
    state: &AppState,
    actor: &Actor,
    kind: Kind,
    id: String,
    body: &PaymentWrite,
) -> ErpResult<Payment> {
    api::require(actor, WRITE)?;
    let args = writes::payment(body, &id)?;
    let method = if kind == Kind::Bill {
        "omz_bridge.api.pay_bill"
    } else {
        "omz_bridge.api.receive_payment"
    };
    with_session(state, actor, |session| {
        let (state, id, args) = (state.clone(), id.clone(), args.clone());
        async move {
            let current = session.frappe.get(kind.doctype(), &id).await?;
            api::submitted(kind, &current)?;
            let made = session.frappe.call(method, &args).await?;
            api::one(&state, &session, Kind::Payment, made, docs::payment).await
        }
    })
    .await
}

#[utoipa::path(get, path = "/api/v1/erp/purchase-orders", operation_id = "erp.pos_list", tag = "erp",
    summary = "List purchase orders, newest first, without their lines",
    params(DocumentQuery),
    responses((status = 200, description = "A page of purchase orders", body = Items<PurchaseOrder>)))]
async fn pos_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<DocumentQuery>,
) -> ErpResult<Json<Items<PurchaseOrder>>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, query) = (state.clone(), query.clone());
        async move { list(&state, &session, PO, &PO_FIELDS, &query).await }
    })
    .await
    .map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/purchase-orders/{id}", operation_id = "erp.pos_get", tag = "erp",
    summary = "Get a purchase order with its lines",
    params(("id" = String, Path, description = "The purchase order's id")),
    responses((status = 200, description = "The purchase order", body = PurchaseOrder), (status = 404, description = "No such purchase order")))]
async fn pos_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<PurchaseOrder>> {
    read(&state, &actor, PO, id).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/purchase-orders", operation_id = "erp.pos_create", tag = "erp",
    summary = "Draft a purchase order; submit it to place the order",
    request_body = PurchaseOrderWrite,
    responses((status = 200, description = "The draft", body = PurchaseOrder), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn pos_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<PurchaseOrderWrite>,
) -> ErpResult<Json<PurchaseOrder>> {
    api::require(&actor, WRITE)?;
    let doc = writes::purchase_order(&body, Mode::Create, &today())?;
    create(&state, &actor, PO, doc).await.map(Json)
}

#[utoipa::path(patch, path = "/api/v1/erp/purchase-orders/{id}", operation_id = "erp.pos_update", tag = "erp",
    summary = "Change a draft purchase order; lines sent replace the lines it has",
    params(("id" = String, Path, description = "The purchase order's id")),
    request_body = PurchaseOrderWrite,
    responses((status = 200, description = "The draft", body = PurchaseOrder), (status = 409, description = "erp_not_draft: it was submitted"), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn pos_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<PurchaseOrderWrite>,
) -> ErpResult<Json<PurchaseOrder>> {
    api::require(&actor, WRITE)?;
    let doc = writes::purchase_order(&body, Mode::Update, &today())?;
    update(&state, &actor, PO, id, doc).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/erp/purchase-orders/{id}", operation_id = "erp.pos_delete", tag = "erp",
    summary = "Delete a draft purchase order; a submitted one is cancelled instead",
    params(("id" = String, Path, description = "The purchase order's id")),
    responses((status = 204, description = "Deleted"), (status = 404, description = "No such purchase order"),
        (status = 409, description = "erp_not_draft: it was submitted or cancelled")))]
async fn pos_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<StatusCode> {
    discard(&state, &actor, Kind::PurchaseOrder, id).await
}

#[utoipa::path(post, path = "/api/v1/erp/purchase-orders/{id}/submit", operation_id = "erp.pos_submit", tag = "erp",
    summary = "Submit a draft purchase order: the order is placed with the supplier",
    params(("id" = String, Path, description = "The purchase order's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The submitted purchase order", body = PurchaseOrder), (status = 409, description = "erp_not_draft")))]
async fn pos_submit(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<PurchaseOrder>> {
    post_or_cancel(&state, &actor, PO, id, Posting::Submit)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/purchase-orders/{id}/cancel", operation_id = "erp.pos_cancel", tag = "erp",
    summary = "Cancel a submitted purchase order",
    params(("id" = String, Path, description = "The purchase order's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The cancelled purchase order", body = PurchaseOrder), (status = 409, description = "erp_not_submitted")))]
async fn pos_cancel(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<PurchaseOrder>> {
    post_or_cancel(&state, &actor, PO, id, Posting::Cancel)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/purchase-orders/{id}/receipts", operation_id = "erp.pos_receive", tag = "erp",
    summary = "Record goods received against a submitted purchase order; without lines, everything still to receive",
    params(("id" = String, Path, description = "The purchase order's id")),
    request_body = ReceiveWrite,
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The purchase order after the receipt", body = PurchaseOrder), (status = 409, description = "erp_not_submitted")))]
async fn pos_receive(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<ReceiveWrite>,
) -> ErpResult<Json<PurchaseOrder>> {
    api::require(&actor, WRITE)?;
    let args = writes::receipt(&body, &id)?;
    with_session(&state, &actor, |session| {
        let (state, id, args) = (state.clone(), id.clone(), args.clone());
        async move {
            let kind = Kind::PurchaseOrder;
            let current = session.frappe.get(kind.doctype(), &id).await?;
            api::submitted(kind, &current)?;
            session
                .frappe
                .call("omz_bridge.api.receive_po", &args)
                .await?;
            let after = session.frappe.get(kind.doctype(), &id).await?;
            api::one(&state, &session, kind, after, docs::purchase_order).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/bills", operation_id = "erp.bills_list", tag = "erp",
    summary = "List bills from suppliers, newest first, without their lines",
    params(DocumentQuery),
    responses((status = 200, description = "A page of bills", body = Items<Bill>)))]
async fn bills_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<DocumentQuery>,
) -> ErpResult<Json<Items<Bill>>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, query) = (state.clone(), query.clone());
        async move { list(&state, &session, BILL, &BILL_FIELDS, &query).await }
    })
    .await
    .map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/bills/{id}", operation_id = "erp.bills_get", tag = "erp",
    summary = "Get a bill with its lines",
    params(("id" = String, Path, description = "The bill's id")),
    responses((status = 200, description = "The bill", body = Bill), (status = 404, description = "No such bill")))]
async fn bills_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Bill>> {
    read(&state, &actor, BILL, id).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/bills", operation_id = "erp.bills_create", tag = "erp",
    summary = "Draft a bill from a submitted purchase order (from_po) or from a supplier and lines",
    request_body = BillWrite,
    responses((status = 200, description = "The draft", body = Bill), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn bills_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<BillWrite>,
) -> ErpResult<Json<Bill>> {
    api::require(&actor, WRITE)?;
    let doc = writes::bill(&body, Mode::Create)?;
    let Some(po) = body.from_po.clone() else {
        return create(&state, &actor, BILL, doc).await.map(Json);
    };
    with_session(&state, &actor, |session| {
        let (state, po, doc) = (state.clone(), po.clone(), doc.clone());
        async move {
            let order = session
                .frappe
                .get(Kind::PurchaseOrder.doctype(), &po)
                .await
                .map_err(|error| {
                    if error.status() == StatusCode::NOT_FOUND {
                        ErpError::field("from_po", "no such purchase order")
                    } else {
                        error
                    }
                })?;
            if api::submitted(Kind::PurchaseOrder, &order).is_err() {
                return Err(ErpError::field(
                    "from_po",
                    "the purchase order is not submitted",
                ));
            }
            let made = session
                .frappe
                .call(
                    "omz_bridge.api.bill_from_po",
                    &json!({"name": po, "values": doc}),
                )
                .await?;
            api::one(&state, &session, Kind::Bill, made, docs::bill).await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(patch, path = "/api/v1/erp/bills/{id}", operation_id = "erp.bills_update", tag = "erp",
    summary = "Change a draft bill: bill_no, bill_date, due_date or lines",
    params(("id" = String, Path, description = "The bill's id")),
    request_body = BillWrite,
    responses((status = 200, description = "The draft", body = Bill), (status = 409, description = "erp_not_draft"), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn bills_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<BillWrite>,
) -> ErpResult<Json<Bill>> {
    api::require(&actor, WRITE)?;
    let doc = writes::bill(&body, Mode::Update)?;
    update(&state, &actor, BILL, id, doc).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/erp/bills/{id}", operation_id = "erp.bills_delete", tag = "erp",
    summary = "Delete a draft bill; a submitted one is cancelled instead",
    params(("id" = String, Path, description = "The bill's id")),
    responses((status = 204, description = "Deleted"), (status = 404, description = "No such bill"),
        (status = 409, description = "erp_not_draft: it was submitted or cancelled")))]
async fn bills_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<StatusCode> {
    discard(&state, &actor, Kind::Bill, id).await
}

#[utoipa::path(post, path = "/api/v1/erp/bills/{id}/submit", operation_id = "erp.bills_submit", tag = "erp",
    summary = "Submit a draft bill: it posts to the books as owed to the supplier",
    params(("id" = String, Path, description = "The bill's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The submitted bill", body = Bill), (status = 409, description = "erp_not_draft")))]
async fn bills_submit(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Bill>> {
    post_or_cancel(&state, &actor, BILL, id, Posting::Submit)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/bills/{id}/cancel", operation_id = "erp.bills_cancel", tag = "erp",
    summary = "Cancel a submitted bill; its postings are reversed",
    params(("id" = String, Path, description = "The bill's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The cancelled bill", body = Bill), (status = 409, description = "erp_not_submitted")))]
async fn bills_cancel(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Bill>> {
    post_or_cancel(&state, &actor, BILL, id, Posting::Cancel)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/bills/{id}/payments", operation_id = "erp.bills_pay", tag = "erp",
    summary = "Pay a submitted bill; without amount, what is outstanding",
    params(("id" = String, Path, description = "The bill's id")),
    request_body = PaymentWrite,
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The submitted payment", body = Payment), (status = 409, description = "erp_not_submitted")))]
async fn bills_pay(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<PaymentWrite>,
) -> ErpResult<Json<Payment>> {
    pay(&state, &actor, Kind::Bill, id, &body).await.map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/invoices", operation_id = "erp.invoices_list", tag = "erp",
    summary = "List invoices to customers, newest first, without their lines",
    params(DocumentQuery),
    responses((status = 200, description = "A page of invoices", body = Items<Invoice>)))]
async fn invoices_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<DocumentQuery>,
) -> ErpResult<Json<Items<Invoice>>> {
    api::require(&actor, READ)?;
    with_session(&state, &actor, |session| {
        let (state, query) = (state.clone(), query.clone());
        async move { list(&state, &session, INVOICE, &INVOICE_FIELDS, &query).await }
    })
    .await
    .map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/invoices/{id}", operation_id = "erp.invoices_get", tag = "erp",
    summary = "Get an invoice with its lines",
    params(("id" = String, Path, description = "The invoice's id")),
    responses((status = 200, description = "The invoice", body = Invoice), (status = 404, description = "No such invoice")))]
async fn invoices_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Invoice>> {
    read(&state, &actor, INVOICE, id).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/invoices", operation_id = "erp.invoices_create", tag = "erp",
    summary = "Draft an invoice to a customer",
    request_body = InvoiceWrite,
    responses((status = 200, description = "The draft", body = Invoice), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn invoices_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<InvoiceWrite>,
) -> ErpResult<Json<Invoice>> {
    api::require(&actor, WRITE)?;
    let doc = writes::invoice(&body, Mode::Create)?;
    create(&state, &actor, INVOICE, doc).await.map(Json)
}

#[utoipa::path(patch, path = "/api/v1/erp/invoices/{id}", operation_id = "erp.invoices_update", tag = "erp",
    summary = "Change a draft invoice; lines sent replace the lines it has",
    params(("id" = String, Path, description = "The invoice's id")),
    request_body = InvoiceWrite,
    responses((status = 200, description = "The draft", body = Invoice), (status = 409, description = "erp_not_draft"), (status = 422, description = "A field is wrong; error.fields names it")))]
async fn invoices_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<InvoiceWrite>,
) -> ErpResult<Json<Invoice>> {
    api::require(&actor, WRITE)?;
    let doc = writes::invoice(&body, Mode::Update)?;
    update(&state, &actor, INVOICE, id, doc).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/erp/invoices/{id}", operation_id = "erp.invoices_delete", tag = "erp",
    summary = "Delete a draft invoice; a submitted one is cancelled instead",
    params(("id" = String, Path, description = "The invoice's id")),
    responses((status = 204, description = "Deleted"), (status = 404, description = "No such invoice"),
        (status = 409, description = "erp_not_draft: it was submitted or cancelled")))]
async fn invoices_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<StatusCode> {
    discard(&state, &actor, Kind::Invoice, id).await
}

#[utoipa::path(post, path = "/api/v1/erp/invoices/{id}/submit", operation_id = "erp.invoices_submit", tag = "erp",
    summary = "Submit a draft invoice: it posts to the books as owed by the customer",
    params(("id" = String, Path, description = "The invoice's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The submitted invoice", body = Invoice), (status = 409, description = "erp_not_draft")))]
async fn invoices_submit(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Invoice>> {
    post_or_cancel(&state, &actor, INVOICE, id, Posting::Submit)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/invoices/{id}/cancel", operation_id = "erp.invoices_cancel", tag = "erp",
    summary = "Cancel a submitted invoice; its postings are reversed",
    params(("id" = String, Path, description = "The invoice's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The cancelled invoice", body = Invoice), (status = 409, description = "erp_not_submitted")))]
async fn invoices_cancel(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Invoice>> {
    post_or_cancel(&state, &actor, INVOICE, id, Posting::Cancel)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/invoices/{id}/payments", operation_id = "erp.invoices_pay", tag = "erp",
    summary = "Record a customer's payment of a submitted invoice; without amount, what is outstanding",
    params(("id" = String, Path, description = "The invoice's id")),
    request_body = PaymentWrite,
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The submitted payment", body = Payment), (status = 409, description = "erp_not_submitted")))]
async fn invoices_pay(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<PaymentWrite>,
) -> ErpResult<Json<Payment>> {
    pay(&state, &actor, Kind::Invoice, id, &body)
        .await
        .map(Json)
}

/// A list of payments.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct PaymentQuery {
    /// `pay` (to suppliers) or `receive` (from customers).
    #[serde(rename = "type")]
    #[param(rename = "type")]
    kind: Option<String>,
    /// Only payments to or from this supplier or customer.
    party: Option<String>,
    /// Matches the id, the party's name and the reference.
    q: Option<String>,
    /// At most 200; 50 when absent.
    limit: Option<u32>,
    /// `next_cursor` of the previous page.
    cursor: Option<String>,
}

pub(crate) fn payment_filters(query: &PaymentQuery) -> ErpResult<Filters> {
    let mut filters = Filters::default();
    filters.search(query.q.as_ref(), &["name", "party_name", "reference_no"]);
    match query.kind.as_deref().map(str::trim) {
        None | Some("") => {}
        Some("pay") => filters.add("payment_type", "=", json!("Pay")),
        Some("receive") => filters.add("payment_type", "=", json!("Receive")),
        Some(_other) => return Err(ErpError::field("type", "use pay or receive")),
    }
    if let Some(party) = query
        .party
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        filters.add("party", "=", json!(party));
    }
    Ok(filters)
}

#[utoipa::path(get, path = "/api/v1/erp/payments", operation_id = "erp.payments_list", tag = "erp",
    summary = "List payments to suppliers and from customers, newest first",
    params(PaymentQuery),
    responses((status = 200, description = "A page of payments", body = Items<Payment>)))]
async fn payments_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<PaymentQuery>,
) -> ErpResult<Json<Items<Payment>>> {
    api::require(&actor, READ)?;
    let filters = payment_filters(&query)?;
    let paging = Paging {
        limit: query.limit,
        cursor: query.cursor.clone(),
    };
    with_session(&state, &actor, |session| {
        let (state, filters, paging) = (state.clone(), filters.clone(), paging.clone());
        async move {
            let columns = fields(&PAYMENT_FIELDS, Workflow::Absent);
            let found = api::rows(
                &session,
                (Kind::Payment, &columns),
                filters,
                "creation desc",
                &paging,
            )
            .await?;
            api::page(
                &state,
                &session,
                (Kind::Payment, docs::payment),
                found,
                &paging,
            )
            .await
        }
    })
    .await
    .map(Json)
}

#[utoipa::path(get, path = "/api/v1/erp/payments/{id}", operation_id = "erp.payments_get", tag = "erp",
    summary = "Get a payment with the documents it settles",
    params(("id" = String, Path, description = "The payment's id")),
    responses((status = 200, description = "The payment", body = Payment), (status = 404, description = "No such payment")))]
async fn payments_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Payment>> {
    read(&state, &actor, PAYMENT, id).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/payments/{id}/cancel", operation_id = "erp.payments_cancel", tag = "erp",
    summary = "Cancel a submitted payment; the documents it settled are owed again",
    params(("id" = String, Path, description = "The payment's id")),
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The cancelled payment", body = Payment), (status = 409, description = "erp_not_submitted")))]
async fn payments_cancel(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> ErpResult<Json<Payment>> {
    post_or_cancel(&state, &actor, PAYMENT, id, Posting::Cancel)
        .await
        .map(Json)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{DocumentQuery, PaymentQuery, Workflow, document_filters, fields, payment_filters};
    use crate::docs::Kind;
    use crate::model::ErpError;

    fn query(status: &str) -> DocumentQuery {
        DocumentQuery {
            status: Some(status.to_owned()),
            ..DocumentQuery::default()
        }
    }

    fn filters(kind: Kind, status: &str, workflow: Workflow) -> Vec<Value> {
        document_filters(kind, &query(status), workflow, "2026-12-16")
            .unwrap()
            .filters
    }

    fn refused(result: Result<impl Sized, ErpError>, field: &str) -> String {
        let Err(ErpError::Invalid { code, fields, .. }) = result else {
            panic!("accepted");
        };
        assert_eq!(code, "erp_invalid");
        fields.get(field).cloned().unwrap()
    }

    #[test]
    fn purchase_order_statuses_follow_the_books() {
        assert_eq!(
            filters(Kind::PurchaseOrder, "draft", Workflow::Absent),
            [json!(["docstatus", "=", 0])]
        );
        assert_eq!(
            filters(Kind::PurchaseOrder, "awaiting_approval", Workflow::Absent),
            [json!(["docstatus", "=", 0])]
        );
        assert_eq!(
            filters(Kind::PurchaseOrder, "awaiting_approval", Workflow::Covered)[1],
            json!(["workflow_state", "not in", ["", "Draft", "Rejected"]])
        );
        assert_eq!(
            filters(Kind::PurchaseOrder, "to_receive", Workflow::Absent)[1],
            json!(["status", "in", ["To Receive and Bill", "To Receive"]])
        );
        assert_eq!(
            filters(Kind::PurchaseOrder, "to_bill", Workflow::Absent)[1],
            json!(["status", "in", ["To Receive and Bill", "To Bill"]])
        );
        assert_eq!(
            filters(Kind::PurchaseOrder, "completed", Workflow::Absent)[1],
            json!(["status", "in", ["Completed", "Closed"]])
        );
        assert_eq!(
            filters(Kind::PurchaseOrder, "cancelled", Workflow::Absent),
            [json!(["docstatus", "=", 2])]
        );
        let message = refused(
            document_filters(
                Kind::PurchaseOrder,
                &query("unpaid"),
                Workflow::Absent,
                "2026-12-16",
            ),
            "status",
        );
        assert!(message.contains("to_receive"), "{message}");
    }

    #[test]
    fn bill_and_invoice_statuses_follow_what_is_owed() {
        let unpaid = filters(Kind::Bill, "unpaid", Workflow::Absent);
        assert_eq!(
            unpaid,
            [
                json!(["docstatus", "=", 1]),
                json!(["outstanding_amount", ">", 0])
            ]
        );
        let overdue = filters(Kind::Invoice, "overdue", Workflow::Absent);
        assert_eq!(overdue[2], json!(["due_date", "<", "2026-12-16"]));
        let paid = filters(Kind::Bill, "paid", Workflow::Absent);
        assert_eq!(paid[1], json!(["outstanding_amount", "=", 0]));
        assert_eq!(paid[2], json!(["is_return", "=", 0]));
        assert_eq!(
            filters(Kind::Bill, "awaiting_approval", Workflow::Absent),
            [json!(["docstatus", "=", 0])]
        );
        let message = refused(
            document_filters(
                Kind::Invoice,
                &query("awaiting_approval"),
                Workflow::Absent,
                "2026-12-16",
            ),
            "status",
        );
        assert!(
            message.contains("unpaid") && !message.contains("awaiting"),
            "{message}"
        );
        let message = refused(
            document_filters(
                Kind::Bill,
                &query("to_bill"),
                Workflow::Absent,
                "2026-12-16",
            ),
            "status",
        );
        assert!(message.contains("awaiting_approval"), "{message}");
    }

    #[test]
    fn parties_dates_and_searches_narrow_lists() {
        let bills = DocumentQuery {
            supplier: Some(" Calder ".to_owned()),
            customer: Some("ignored".to_owned()),
            due_before: Some("2026-12-31".to_owned()),
            q: Some("PINV".to_owned()),
            ..DocumentQuery::default()
        };
        let found = document_filters(Kind::Bill, &bills, Workflow::Absent, "2026-12-16").unwrap();
        assert_eq!(
            found.filters,
            [
                json!(["supplier", "=", "Calder"]),
                json!(["due_date", "<=", "2026-12-31"])
            ]
        );
        assert_eq!(
            found.or_filters[1],
            json!(["supplier_name", "like", "%PINV%"])
        );
        let found =
            document_filters(Kind::Invoice, &bills, Workflow::Absent, "2026-12-16").unwrap();
        assert_eq!(found.filters[0], json!(["customer", "=", "ignored"]));
        let found =
            document_filters(Kind::PurchaseOrder, &bills, Workflow::Absent, "2026-12-16").unwrap();
        assert_eq!(found.filters, [json!(["supplier", "=", "Calder"])]);
        let bad = DocumentQuery {
            due_before: Some("31/12/2026".to_owned()),
            ..DocumentQuery::default()
        };
        refused(
            document_filters(Kind::Bill, &bad, Workflow::Absent, "2026-12-16"),
            "due_before",
        );
        assert_eq!(
            document_filters(Kind::Bill, &query(" "), Workflow::Absent, "2026-12-16")
                .unwrap()
                .filters,
            Vec::<Value>::new()
        );
    }

    #[test]
    fn payments_filter_by_direction_and_party() {
        let mut wanted = PaymentQuery {
            kind: Some("pay".to_owned()),
            party: Some("Mesa".to_owned()),
            ..PaymentQuery::default()
        };
        let found = payment_filters(&wanted).unwrap();
        assert_eq!(
            found.filters,
            [
                json!(["payment_type", "=", "Pay"]),
                json!(["party", "=", "Mesa"])
            ]
        );
        wanted.kind = Some("receive".to_owned());
        assert_eq!(
            payment_filters(&wanted).unwrap().filters[0],
            json!(["payment_type", "=", "Receive"])
        );
        wanted.kind = Some("refund".to_owned());
        refused(payment_filters(&wanted), "type");
        assert_eq!(
            payment_filters(&PaymentQuery::default()).unwrap().filters,
            Vec::<Value>::new()
        );
    }

    #[test]
    fn workflow_state_is_read_only_where_a_workflow_adds_it() {
        assert!(!fields(&["supplier"], Workflow::Absent).contains(&"workflow_state"));
        let with = fields(&["supplier"], Workflow::Covered);
        assert_eq!(with.first(), Some(&"name"));
        assert_eq!(with.last(), Some(&"workflow_state"));
        assert!(with.contains(&"supplier"));
    }
}
