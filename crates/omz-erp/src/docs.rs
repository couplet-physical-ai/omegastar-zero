//! ERP documents as the API shows them, read from `ERPNext`'s JSON.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;
use url::form_urlencoded::byte_serialize;
use utoipa::ToSchema;

use crate::model::{Money, flag, number, optional, state, text};

/// The document types the API names, with `ERPNext`'s name for each.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    PurchaseOrder,
    Bill,
    Invoice,
    Payment,
    Supplier,
    Customer,
    Item,
}

pub(crate) const KINDS: [Kind; 7] = [
    Kind::PurchaseOrder,
    Kind::Bill,
    Kind::Invoice,
    Kind::Payment,
    Kind::Supplier,
    Kind::Customer,
    Kind::Item,
];

impl Kind {
    pub(crate) fn doctype(self) -> &'static str {
        match self {
            Self::PurchaseOrder => "Purchase Order",
            Self::Bill => "Purchase Invoice",
            Self::Invoice => "Sales Invoice",
            Self::Payment => "Payment Entry",
            Self::Supplier => "Supplier",
            Self::Customer => "Customer",
            Self::Item => "Item",
        }
    }

    pub(crate) fn slug(self) -> &'static str {
        match self {
            Self::PurchaseOrder => "purchase_order",
            Self::Bill => "bill",
            Self::Invoice => "invoice",
            Self::Payment => "payment",
            Self::Supplier => "supplier",
            Self::Customer => "customer",
            Self::Item => "item",
        }
    }

    /// What people call one, for messages.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::PurchaseOrder => "purchase order",
            Self::Bill => "bill",
            Self::Invoice => "invoice",
            Self::Payment => "payment",
            Self::Supplier => "supplier",
            Self::Customer => "customer",
            Self::Item => "item",
        }
    }

    pub(crate) fn from_slug(slug: &str) -> Option<Self> {
        KINDS.into_iter().find(|kind| kind.slug() == slug)
    }

    pub(crate) fn from_doctype(doctype: &str) -> Option<Self> {
        KINDS.into_iter().find(|kind| kind.doctype() == doctype)
    }

    /// The path segment of the ERP's own page for this type, such as `purchase-order`.
    pub(crate) fn route(self) -> String {
        self.doctype().to_ascii_lowercase().replace(' ', "-")
    }

    /// The collection under `/api/v1/erp` and `/erp` in the app, such as `purchase-orders`.
    pub(crate) fn collection(self) -> &'static str {
        match self {
            Self::PurchaseOrder => "purchase-orders",
            Self::Bill => "bills",
            Self::Invoice => "invoices",
            Self::Payment => "payments",
            Self::Supplier => "suppliers",
            Self::Customer => "customers",
            Self::Item => "items",
        }
    }

    /// The app page of document `id`.
    pub(crate) fn app_path(self, id: &str) -> String {
        let encoded: String = byte_serialize(id.as_bytes()).collect();
        format!("/erp/{}/{}", self.collection(), encoded.replace('+', "%20"))
    }
}

/// Someone in the books: their email and, when Omegastar Zero knows them, their name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct Person {
    pub(crate) email: String,
    pub(crate) name: String,
}

/// What every conversion needs: the company currency, the desk address and the names of people.
#[derive(Debug, Clone, Default)]
pub(crate) struct Context {
    pub(crate) currency: String,
    pub(crate) desk: Option<String>,
    pub(crate) names: HashMap<String, String>,
    /// Who submitted each document, by `(doctype, name)`, from the ERP's events.
    pub(crate) submitters: HashMap<(String, String), String>,
}

impl Context {
    pub(crate) fn person(&self, email: &str) -> Person {
        let key = email.to_ascii_lowercase();
        Person {
            email: email.to_owned(),
            name: self
                .names
                .get(&key)
                .cloned()
                .unwrap_or_else(|| email.to_owned()),
        }
    }

    /// The document's page in the ERP, or its home page when `name` is empty.
    pub(crate) fn desk_url(&self, kind: Kind, name: &str) -> String {
        let Some(base) = self.desk.as_deref().and_then(|base| Url::parse(base).ok()) else {
            return String::new();
        };
        let mut url = base;
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.pop_if_empty().extend(["app", &kind.route(), name]);
        }
        url.to_string()
    }

    fn money(&self, doc: &Value, field: &str, currency: &str) -> Money {
        let currency = if currency.is_empty() {
            self.currency.as_str()
        } else {
            currency
        };
        Money::of(doc.get(field).unwrap_or(&Value::Null), currency)
    }

    fn common(&self, kind: Kind, doc: &Value) -> Common {
        let id = text(doc, "name");
        let doc_state = state(doc.get("docstatus").unwrap_or(&Value::Null));
        let submitted_by = if doc_state == "draft" {
            None
        } else {
            let key = (kind.doctype().to_owned(), id.clone());
            let email = self
                .submitters
                .get(&key)
                .cloned()
                .unwrap_or_else(|| text(doc, "modified_by"));
            Some(self.person(&email))
        };
        Common {
            desk_url: self.desk_url(kind, &id),
            id,
            state: doc_state.to_owned(),
            status: text(doc, "status"),
            workflow_state: optional(doc, "workflow_state"),
            owner: self.person(&text(doc, "owner")),
            submitted_by,
            modified: time(&text(doc, "modified")),
        }
    }
}

/// `2026-12-16 09:30:00.123456` (the ERP's server time, UTC on Omegastar Zero) as RFC 3339.
pub(crate) fn time(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.contains('T') {
        return trimmed.to_owned();
    }
    let (date, clock) = trimmed.split_once(' ').unwrap_or((trimmed, "00:00:00"));
    let clock = clock.split_once('.').map_or(clock, |(whole, _)| whole);
    format!("{date}T{clock}Z")
}

/// A JSON number without a needless fraction: `12`, `2.5`.
pub(crate) fn quantity(doc: &Value, field: &str) -> Value {
    let shown = number(doc, field);
    serde_json::from_str(&shown).unwrap_or_else(|_| json!(0))
}

/// What every document carries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Common {
    pub(crate) id: String,
    /// `draft`, `submitted` or `cancelled`.
    pub(crate) state: String,
    /// The status the books show, for people to read.
    pub(crate) status: String,
    pub(crate) workflow_state: Option<String>,
    pub(crate) owner: Person,
    pub(crate) submitted_by: Option<Person>,
    pub(crate) modified: String,
    pub(crate) desk_url: String,
}

/// One line of a purchase order, bill or invoice.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Line {
    pub(crate) item: String,
    pub(crate) item_name: String,
    pub(crate) description: Option<String>,
    #[schema(value_type = f64)]
    pub(crate) qty: Value,
    pub(crate) uom: String,
    pub(crate) rate: Money,
    pub(crate) amount: Money,
    #[schema(value_type = f64)]
    pub(crate) received_qty: Value,
}

fn lines(ctx: &Context, doc: &Value, currency: &str) -> Vec<Line> {
    rows(doc, "items")
        .iter()
        .map(|row| {
            let description = optional(row, "description")
                .filter(|d| *d != text(row, "item_name") && *d != text(row, "item_code"));
            Line {
                item: text(row, "item_code"),
                item_name: text(row, "item_name"),
                description,
                qty: quantity(row, "qty"),
                uom: text(row, "uom"),
                rate: ctx.money(row, "rate", currency),
                amount: ctx.money(row, "amount", currency),
                received_qty: quantity(row, "received_qty"),
            }
        })
        .collect()
}

pub(crate) fn rows<'a>(doc: &'a Value, field: &str) -> &'a [Value] {
    doc.get(field)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Supplier {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) group: Option<String>,
    pub(crate) country: Option<String>,
    pub(crate) tax_id: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) phone: Option<String>,
    pub(crate) currency: Option<String>,
    pub(crate) disabled: bool,
    /// What is still owed to the supplier on submitted bills.
    pub(crate) outstanding: Money,
    pub(crate) modified: String,
    pub(crate) desk_url: String,
}

pub(crate) fn supplier(ctx: &Context, doc: &Value, outstanding: &Value) -> Supplier {
    let id = text(doc, "name");
    Supplier {
        name: optional(doc, "supplier_name").unwrap_or_else(|| id.clone()),
        group: optional(doc, "supplier_group"),
        country: optional(doc, "country"),
        tax_id: optional(doc, "tax_id"),
        email: optional(doc, "email_id"),
        phone: optional(doc, "mobile_no"),
        currency: optional(doc, "default_currency"),
        disabled: flag(doc, "disabled"),
        outstanding: Money::of(outstanding, &ctx.currency),
        modified: time(&text(doc, "modified")),
        desk_url: ctx.desk_url(Kind::Supplier, &id),
        id,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Customer {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) group: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) currency: Option<String>,
    pub(crate) disabled: bool,
    /// What the customer still owes on submitted invoices.
    pub(crate) outstanding: Money,
    pub(crate) modified: String,
    pub(crate) desk_url: String,
}

pub(crate) fn customer(ctx: &Context, doc: &Value, outstanding: &Value) -> Customer {
    let id = text(doc, "name");
    Customer {
        name: optional(doc, "customer_name").unwrap_or_else(|| id.clone()),
        group: optional(doc, "customer_group"),
        email: optional(doc, "email_id"),
        currency: optional(doc, "default_currency"),
        disabled: flag(doc, "disabled"),
        outstanding: Money::of(outstanding, &ctx.currency),
        modified: time(&text(doc, "modified")),
        desk_url: ctx.desk_url(Kind::Customer, &id),
        id,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Item {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) group: Option<String>,
    pub(crate) uom: Option<String>,
    pub(crate) description: Option<String>,
    #[serde(rename = "is_stock_item")]
    pub(crate) stocked: bool,
    pub(crate) rate: Money,
    pub(crate) disabled: bool,
    pub(crate) modified: String,
    pub(crate) desk_url: String,
}

/// The first price the item has: its standard rate, its valuation, then the last purchase.
fn price_field(doc: &Value) -> &'static str {
    ["standard_rate", "valuation_rate", "last_purchase_rate"]
        .into_iter()
        .find(|field| {
            doc.get(*field)
                .and_then(Value::as_f64)
                .is_some_and(|v| v != 0.0)
        })
        .unwrap_or("standard_rate")
}

/// The item's price as a number: what [`Item::rate`] shows.
pub(crate) fn item_price(doc: &Value) -> f64 {
    doc.get(price_field(doc))
        .and_then(Value::as_f64)
        .unwrap_or_default()
}

pub(crate) fn item(ctx: &Context, doc: &Value) -> Item {
    let id = text(doc, "name");
    let name = optional(doc, "item_name").unwrap_or_else(|| id.clone());
    Item {
        description: optional(doc, "description").filter(|d| *d != name && *d != id),
        name,
        group: optional(doc, "item_group"),
        uom: optional(doc, "stock_uom"),
        stocked: flag(doc, "is_stock_item"),
        rate: ctx.money(doc, price_field(doc), ""),
        disabled: flag(doc, "disabled"),
        modified: time(&text(doc, "modified")),
        desk_url: ctx.desk_url(Kind::Item, &id),
        id,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct PurchaseOrder {
    #[serde(flatten)]
    pub(crate) common: Common,
    pub(crate) supplier: String,
    pub(crate) supplier_name: String,
    pub(crate) date: Option<String>,
    pub(crate) required_by: Option<String>,
    pub(crate) total: Money,
    #[schema(value_type = f64)]
    pub(crate) received_percent: Value,
    #[schema(value_type = f64)]
    pub(crate) billed_percent: Value,
    pub(crate) notes: Option<String>,
    /// Absent in lists.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) lines: Option<Vec<Line>>,
}

pub(crate) fn purchase_order(ctx: &Context, doc: &Value) -> PurchaseOrder {
    let currency = text(doc, "currency");
    PurchaseOrder {
        common: ctx.common(Kind::PurchaseOrder, doc),
        supplier: text(doc, "supplier"),
        supplier_name: optional(doc, "supplier_name").unwrap_or_else(|| text(doc, "supplier")),
        date: optional(doc, "transaction_date"),
        required_by: optional(doc, "schedule_date"),
        total: ctx.money(doc, "grand_total", &currency),
        received_percent: quantity(doc, "per_received"),
        billed_percent: quantity(doc, "per_billed"),
        notes: optional(doc, "remarks"),
        lines: doc.get("items").map(|_| lines(ctx, doc, &currency)),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Bill {
    #[serde(flatten)]
    pub(crate) common: Common,
    pub(crate) supplier: String,
    pub(crate) supplier_name: String,
    /// The supplier's own invoice number.
    #[serde(rename = "bill_no")]
    pub(crate) number: Option<String>,
    #[serde(rename = "bill_date")]
    pub(crate) date: Option<String>,
    pub(crate) posting_date: Option<String>,
    pub(crate) due_date: Option<String>,
    pub(crate) purchase_order: Option<String>,
    pub(crate) receipts: Vec<String>,
    pub(crate) total: Money,
    pub(crate) outstanding: Money,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) lines: Option<Vec<Line>>,
}

fn distinct(doc: &Value, field: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for row in rows(doc, "items") {
        if let Some(value) = optional(row, field)
            && !found.contains(&value)
        {
            found.push(value);
        }
    }
    found
}

pub(crate) fn bill(ctx: &Context, doc: &Value) -> Bill {
    let currency = text(doc, "currency");
    Bill {
        common: ctx.common(Kind::Bill, doc),
        supplier: text(doc, "supplier"),
        supplier_name: optional(doc, "supplier_name").unwrap_or_else(|| text(doc, "supplier")),
        number: optional(doc, "bill_no"),
        date: optional(doc, "bill_date"),
        posting_date: optional(doc, "posting_date"),
        due_date: optional(doc, "due_date"),
        purchase_order: distinct(doc, "purchase_order").into_iter().next(),
        receipts: distinct(doc, "purchase_receipt"),
        total: ctx.money(doc, "grand_total", &currency),
        outstanding: ctx.money(doc, "outstanding_amount", &currency),
        lines: doc.get("items").map(|_| lines(ctx, doc, &currency)),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Invoice {
    #[serde(flatten)]
    pub(crate) common: Common,
    pub(crate) customer: String,
    pub(crate) customer_name: String,
    /// The customer's own order number.
    pub(crate) customer_ref: Option<String>,
    pub(crate) posting_date: Option<String>,
    pub(crate) due_date: Option<String>,
    pub(crate) total: Money,
    pub(crate) outstanding: Money,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) lines: Option<Vec<Line>>,
}

pub(crate) fn invoice(ctx: &Context, doc: &Value) -> Invoice {
    let currency = text(doc, "currency");
    Invoice {
        common: ctx.common(Kind::Invoice, doc),
        customer: text(doc, "customer"),
        customer_name: optional(doc, "customer_name").unwrap_or_else(|| text(doc, "customer")),
        customer_ref: optional(doc, "po_no"),
        posting_date: optional(doc, "posting_date"),
        due_date: optional(doc, "due_date"),
        total: ctx.money(doc, "grand_total", &currency),
        outstanding: ctx.money(doc, "outstanding_amount", &currency),
        lines: doc.get("items").map(|_| lines(ctx, doc, &currency)),
    }
}

/// A document a payment settles, with the amount allocated to it.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Settled {
    /// `bill`, `invoice` or `purchase_order`; the ERP's own type name for anything else.
    pub(crate) doctype: String,
    pub(crate) id: String,
    pub(crate) allocated: Money,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Payment {
    #[serde(flatten)]
    pub(crate) common: Common,
    /// `pay` or `receive`.
    #[serde(rename = "type")]
    pub(crate) kind: String,
    /// `supplier` or `customer`.
    pub(crate) party_type: String,
    pub(crate) party: String,
    pub(crate) party_name: String,
    pub(crate) date: Option<String>,
    pub(crate) amount: Money,
    pub(crate) mode: Option<String>,
    pub(crate) reference: Option<String>,
    pub(crate) references: Vec<Settled>,
}

pub(crate) fn payment(ctx: &Context, doc: &Value) -> Payment {
    let paying = text(doc, "payment_type") == "Pay";
    let (field, currency) = if paying {
        ("paid_amount", text(doc, "paid_from_account_currency"))
    } else {
        ("received_amount", text(doc, "paid_to_account_currency"))
    };
    let references = rows(doc, "references")
        .iter()
        .map(|row| {
            let doctype = text(row, "reference_doctype");
            Settled {
                doctype: Kind::from_doctype(&doctype)
                    .map_or(doctype, |kind| kind.slug().to_owned()),
                id: text(row, "reference_name"),
                allocated: ctx.money(row, "allocated_amount", &currency),
            }
        })
        .collect();
    Payment {
        common: ctx.common(Kind::Payment, doc),
        kind: if paying { "pay" } else { "receive" }.to_owned(),
        party_type: text(doc, "party_type").to_ascii_lowercase(),
        party: text(doc, "party"),
        party_name: optional(doc, "party_name").unwrap_or_else(|| text(doc, "party")),
        date: optional(doc, "posting_date"),
        amount: ctx.money(doc, field, &currency),
        mode: optional(doc, "mode_of_payment"),
        reference: optional(doc, "reference_no"),
        references,
    }
}

/// The emails a document names: its owner and the last to change it.
pub(crate) fn emails(doc: &Value) -> Vec<String> {
    ["owner", "modified_by"]
        .into_iter()
        .filter_map(|field| optional(doc, field))
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        Context, KINDS, Kind, bill, customer, emails, invoice, item, item_price, payment,
        purchase_order, quantity, supplier, time,
    };

    fn ctx() -> Context {
        let mut ctx = Context {
            currency: "USD".to_owned(),
            desk: Some("https://erp.example.com".to_owned()),
            ..Context::default()
        };
        ctx.names
            .insert("ada@example.com".to_owned(), "Ada Lovelace".to_owned());
        ctx.submitters.insert(
            ("Purchase Order".to_owned(), "PO-1".to_owned()),
            "bob@example.com".to_owned(),
        );
        ctx
    }

    #[test]
    fn kinds_round_trip() {
        for kind in KINDS {
            assert_eq!(Kind::from_slug(kind.slug()), Some(kind));
            assert_eq!(Kind::from_doctype(kind.doctype()), Some(kind));
            assert_ne!(kind.label(), "");
        }
        assert_eq!(Kind::from_slug("ledger"), None);
        assert_eq!(Kind::from_doctype("Journal Entry"), None);
        assert_eq!(Kind::Bill.route(), "purchase-invoice");
        assert_eq!(Kind::PurchaseOrder.label(), "purchase order");
        assert_eq!(
            serde_json::to_value(Kind::PurchaseOrder).unwrap(),
            "purchase_order"
        );
    }

    #[test]
    fn times_become_rfc3339() {
        assert_eq!(time("2026-12-16 09:30:00.123456"), "2026-12-16T09:30:00Z");
        assert_eq!(time("2026-12-16 09:30:00"), "2026-12-16T09:30:00Z");
        assert_eq!(time("2026-12-16"), "2026-12-16T00:00:00Z");
        assert_eq!(time("2026-12-16T09:30:00Z"), "2026-12-16T09:30:00Z");
        assert_eq!(time(""), "");
        assert_eq!(quantity(&json!({"q": 12.0}), "q"), json!(12));
        assert_eq!(quantity(&json!({"q": 2.5}), "q"), json!(2.5));
    }

    #[test]
    fn desk_links_and_people() {
        let ctx = ctx();
        assert_eq!(
            ctx.desk_url(Kind::PurchaseOrder, "PO/1"),
            "https://erp.example.com/app/purchase-order/PO%2F1"
        );
        assert_eq!(ctx.person("ADA@example.com").name, "Ada Lovelace");
        assert_eq!(ctx.person("x@example.com").name, "x@example.com");
        let none = Context::default();
        assert_eq!(none.desk_url(Kind::Item, "A"), "");
    }

    fn po() -> Value {
        json!({
            "name": "PO-1", "docstatus": 1, "status": "To Receive and Bill", "owner": "ada@example.com",
            "modified_by": "carol@example.com", "modified": "2026-12-16 10:00:00.5", "supplier": "Calder",
            "supplier_name": "Calder Thermal", "transaction_date": "2026-12-16", "schedule_date": "2026-12-20",
            "currency": "USD", "grand_total": 22680, "per_received": 0, "per_billed": 0, "remarks": "rush",
            "items": [{"item_code": "MEDIA", "item_name": "Ceramic media", "description": "Ceramic media",
                       "qty": 12, "uom": "Nos", "rate": 1890, "amount": 22680, "received_qty": 0}]
        })
    }

    #[test]
    fn purchase_orders() {
        let found = purchase_order(&ctx(), &po());
        assert_eq!(found.common.id, "PO-1");
        assert_eq!(found.common.state, "submitted");
        assert_eq!(found.common.owner.name, "Ada Lovelace");
        assert_eq!(
            found.common.submitted_by.as_ref().unwrap().email,
            "bob@example.com"
        );
        assert_eq!(found.common.modified, "2026-12-16T10:00:00Z");
        assert_eq!(found.total.amount, "22680.00");
        assert_eq!(found.notes.as_deref(), Some("rush"));
        let lines = found.lines.unwrap();
        assert_eq!(lines[0].description, None);
        assert_eq!(lines[0].qty, json!(12));
        assert_eq!(lines[0].rate.amount, "1890.00");
        let body = serde_json::to_value(purchase_order(&ctx(), &po())).unwrap();
        assert_eq!(body["id"], "PO-1");
        assert_eq!(
            body["desk_url"],
            "https://erp.example.com/app/purchase-order/PO-1"
        );
    }

    #[test]
    fn purchase_order_drafts_and_submitters() {
        let mut draft = po();
        draft["docstatus"] = json!(0);
        draft.as_object_mut().unwrap().remove("items");
        let listed = purchase_order(&ctx(), &draft);
        assert!(listed.common.submitted_by.is_none());
        assert!(serde_json::to_value(listed).unwrap().get("lines").is_none());
        let mut other = po();
        other["name"] = json!("PO-2");
        assert_eq!(
            purchase_order(&ctx(), &other)
                .common
                .submitted_by
                .unwrap()
                .email,
            "carol@example.com"
        );
    }

    #[test]
    fn bills_and_invoices() {
        let doc = json!({
            "name": "PINV-1", "docstatus": 1, "supplier": "Calder", "bill_no": "INV-9", "currency": "EUR",
            "grand_total": 100, "outstanding_amount": 40, "due_date": "2027-01-15",
            "items": [{"item_code": "A", "purchase_order": "PO-1", "purchase_receipt": "PR-1"},
                      {"item_code": "B", "purchase_order": "PO-1", "purchase_receipt": "PR-2"},
                      {"item_code": "C", "purchase_order": "PO-1", "purchase_receipt": "PR-2"}]
        });
        let found = bill(&ctx(), &doc);
        assert_eq!(found.supplier_name, "Calder");
        assert_eq!(found.purchase_order.as_deref(), Some("PO-1"));
        assert_eq!(found.receipts, ["PR-1", "PR-2"]);
        assert_eq!(found.outstanding.amount, "40.00");
        assert_eq!(found.outstanding.currency, "EUR");
        let sale = invoice(
            &ctx(),
            &json!({"name": "SINV-1", "customer": "Acme", "po_no": "PO-77", "grand_total": 5}),
        );
        assert_eq!(sale.customer_ref.as_deref(), Some("PO-77"));
        assert_eq!(sale.total.currency, "USD");
        assert!(sale.lines.is_none());
    }

    #[test]
    fn payments_name_what_they_settle() {
        let doc = json!({
            "name": "PAY-1", "docstatus": 1, "payment_type": "Pay", "party_type": "Supplier", "party": "Calder",
            "paid_amount": 22680, "received_amount": 1, "paid_from_account_currency": "USD",
            "mode_of_payment": "Wire Transfer", "reference_no": "WIRE-1",
            "references": [{"reference_doctype": "Purchase Invoice", "reference_name": "PINV-1", "allocated_amount": 22680},
                           {"reference_doctype": "Journal Entry", "reference_name": "JV-1", "allocated_amount": 0}]
        });
        let found = payment(&ctx(), &doc);
        assert_eq!(found.kind, "pay");
        assert_eq!(found.party_type, "supplier");
        assert_eq!(found.amount.amount, "22680.00");
        assert_eq!(found.references[0].doctype, "bill");
        assert_eq!(found.references[1].doctype, "Journal Entry");
        let body = serde_json::to_value(&found).unwrap();
        assert_eq!(body["type"], "pay");
        let received = payment(
            &ctx(),
            &json!({"payment_type": "Receive", "received_amount": 7, "paid_to_account_currency": "EUR"}),
        );
        assert_eq!(received.kind, "receive");
        assert_eq!(received.amount.amount, "7.00");
        assert_eq!(received.amount.currency, "EUR");
    }

    #[test]
    fn masters() {
        let ctx = ctx();
        let found = supplier(
            &ctx,
            &json!({"name": "Calder", "supplier_group": "Raw Material", "disabled": 1, "email_id": "ap@c.example"}),
            &json!(12.5),
        );
        assert_eq!(found.name, "Calder");
        assert!(found.disabled);
        assert_eq!(found.outstanding.amount, "12.50");
        assert_eq!(found.email.as_deref(), Some("ap@c.example"));
        let buyer = customer(
            &ctx,
            &json!({"name": "C-1", "customer_name": "Acme"}),
            &Value::Null,
        );
        assert_eq!(buyer.name, "Acme");
        assert_eq!(buyer.outstanding.amount, "0.00");
        let thing = item(
            &ctx,
            &json!({"name": "MEDIA", "item_name": "Media", "description": "Media", "standard_rate": 3, "is_stock_item": 1}),
        );
        assert_eq!(thing.description, None);
        assert!(thing.stocked);
        assert_eq!(thing.rate.amount, "3.00");
        let bought = item(
            &ctx,
            &json!({"name": "B", "standard_rate": 0, "valuation_rate": 0, "last_purchase_rate": 7.5}),
        );
        assert_eq!(bought.rate.amount, "7.50");
        let valued = item(&ctx, &json!({"name": "V", "valuation_rate": 2}));
        assert_eq!(valued.rate.amount, "2.00");
        assert_eq!(item(&ctx, &json!({"name": "N"})).rate.amount, "0.00");
        assert_eq!(
            emails(&json!({"owner": "a@x", "modified_by": "b@x"})),
            ["a@x", "b@x"]
        );
    }

    #[test]
    fn an_items_price_is_its_first_rate_that_is_not_zero() {
        assert!(
            (item_price(&json!({"standard_rate": 0, "valuation_rate": 2.5})) - 2.5).abs() < 1e-9
        );
        assert!(item_price(&json!({"name": "N"})).abs() < 1e-9);
    }
}
