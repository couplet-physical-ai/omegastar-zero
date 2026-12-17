//! Request bodies, checked and turned into `ERPNext` documents. Field errors use the body's own names.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

use crate::model::{ErpError, ErpResult, decimal, parse_decimal};

/// One line sent in a create or update body.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct LineWrite {
    /// The item's code.
    pub(crate) item: String,
    pub(crate) qty: f64,
    /// A decimal string; the item's price when absent.
    pub(crate) rate: Option<String>,
    pub(crate) uom: Option<String>,
    pub(crate) description: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SupplierWrite {
    pub(crate) name: Option<String>,
    pub(crate) group: Option<String>,
    pub(crate) country: Option<String>,
    pub(crate) tax_id: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) phone: Option<String>,
    pub(crate) currency: Option<String>,
    pub(crate) disabled: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CustomerWrite {
    pub(crate) name: Option<String>,
    pub(crate) group: Option<String>,
    pub(crate) email: Option<String>,
    pub(crate) currency: Option<String>,
    pub(crate) disabled: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ItemWrite {
    /// The item code; only when creating.
    pub(crate) code: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) group: Option<String>,
    pub(crate) uom: Option<String>,
    pub(crate) description: Option<String>,
    pub(crate) is_stock_item: Option<bool>,
    /// A decimal string.
    pub(crate) rate: Option<String>,
    pub(crate) disabled: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct PurchaseOrderWrite {
    pub(crate) supplier: Option<String>,
    /// The order date; today when absent.
    pub(crate) date: Option<String>,
    pub(crate) required_by: Option<String>,
    pub(crate) lines: Option<Vec<LineWrite>>,
    pub(crate) notes: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct BillWrite {
    /// A submitted purchase order whose lines the bill takes; or give `supplier` and `lines`.
    pub(crate) from_po: Option<String>,
    pub(crate) supplier: Option<String>,
    pub(crate) lines: Option<Vec<LineWrite>>,
    /// The supplier's own invoice number.
    pub(crate) bill_no: Option<String>,
    pub(crate) bill_date: Option<String>,
    pub(crate) due_date: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InvoiceWrite {
    pub(crate) customer: Option<String>,
    pub(crate) posting_date: Option<String>,
    pub(crate) due_date: Option<String>,
    /// The customer's own order number.
    pub(crate) customer_ref: Option<String>,
    pub(crate) lines: Option<Vec<LineWrite>>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct PaymentWrite {
    /// A decimal string; what is outstanding when absent.
    pub(crate) amount: Option<String>,
    pub(crate) date: Option<String>,
    /// A mode of payment such as `Wire Transfer`.
    pub(crate) mode: Option<String>,
    pub(crate) reference: Option<String>,
    pub(crate) reference_date: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReceiptLine {
    pub(crate) item: String,
    pub(crate) qty: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReceiveWrite {
    /// What arrived; everything still to receive when absent.
    pub(crate) lines: Option<Vec<ReceiptLine>>,
}

/// Field errors collected while checking a body.
#[derive(Debug, Default)]
pub(crate) struct Check {
    fields: BTreeMap<String, String>,
}

impl Check {
    pub(crate) fn fail(&mut self, field: &str, message: &str) {
        self.fields
            .entry(field.to_owned())
            .or_insert_with(|| message.to_owned());
    }

    pub(crate) fn required<'a>(
        &mut self,
        field: &str,
        value: Option<&'a String>,
    ) -> Option<&'a str> {
        let found = value.map(|v| v.trim()).filter(|v| !v.is_empty());
        if found.is_none() {
            self.fail(field, "is required");
        }
        found
    }

    pub(crate) fn date(&mut self, field: &str, value: Option<&String>) {
        if let Some(text) = value
            && !is_date(text)
        {
            self.fail(field, "must be a date such as 2026-12-16");
        }
    }

    pub(crate) fn amount(&mut self, field: &str, value: Option<&String>) -> Option<f64> {
        let text = value?;
        let parsed = parse_decimal(text).filter(|v| *v >= 0.0);
        if parsed.is_none() {
            self.fail(
                field,
                "must be a decimal string such as \"1250.00\", zero or more",
            );
        }
        parsed
    }

    pub(crate) fn finish(self) -> ErpResult<()> {
        if self.fields.is_empty() {
            return Ok(());
        }
        let message = self
            .fields
            .iter()
            .map(|(field, message)| format!("{field} {message}"))
            .collect::<Vec<_>>()
            .join("; ");
        Err(ErpError::Invalid {
            code: "erp_invalid",
            message,
            fields: self.fields,
        })
    }
}

/// `YYYY-MM-DD` naming a real day.
/// Whether a write makes a new record or changes a draft.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Create,
    Update,
}

pub(crate) fn is_date(text: &str) -> bool {
    chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").is_ok() && text.len() == 10
}

fn put(map: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), value);
    }
}

fn string(value: Option<&String>) -> Option<Value> {
    value.map(|v| Value::String(v.trim().to_owned()))
}

fn bit(value: Option<bool>) -> Option<Value> {
    value.map(|v| json!(i32::from(v)))
}

/// The ERP's lines for `lines`, each with `rate` when the body gave one; field errors go to `check`.
pub(crate) fn lines(
    check: &mut Check,
    lines: &[LineWrite],
    extra: &Map<String, Value>,
) -> Vec<Value> {
    if lines.is_empty() {
        check.fail("lines", "needs at least one line");
    }
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| {
            let mut row = extra.clone();
            if line.item.trim().is_empty() {
                check.fail(&format!("lines.{index}.item"), "is required");
            }
            if !line.qty.is_finite() || line.qty <= 0.0 {
                check.fail(&format!("lines.{index}.qty"), "must be more than zero");
            }
            row.insert("item_code".to_owned(), json!(line.item.trim()));
            row.insert("qty".to_owned(), json!(line.qty));
            let rate = check.amount(&format!("lines.{index}.rate"), line.rate.as_ref());
            put(&mut row, "rate", rate.map(|r| json!(r)));
            put(&mut row, "uom", string(line.uom.as_ref()));
            put(&mut row, "description", string(line.description.as_ref()));
            Value::Object(row)
        })
        .collect()
}

/// The item codes of the lines of `doc` sent without a rate.
pub(crate) fn unpriced(doc: &Value) -> Vec<String> {
    let lines = doc.get("items").and_then(Value::as_array);
    let mut codes: Vec<String> = lines
        .into_iter()
        .flatten()
        .filter(|line| line.get("rate").is_none())
        .filter_map(|line| line.get("item_code").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();
    codes.sort();
    codes.dedup();
    codes
}

/// Gives each line of `doc` sent without a rate its item's price from `prices`.
pub(crate) fn price(doc: &mut Value, prices: &BTreeMap<String, f64>) {
    let lines = doc.get_mut("items").and_then(Value::as_array_mut);
    for line in lines.into_iter().flatten() {
        let Some(row) = line.as_object_mut() else {
            continue;
        };
        let known = row
            .get("item_code")
            .and_then(Value::as_str)
            .and_then(|code| prices.get(code));
        if let (None, Some(rate)) = (row.get("rate"), known) {
            row.insert("rate".to_owned(), json!(rate));
        }
    }
}

pub(crate) fn supplier(body: &SupplierWrite, mode: Mode) -> ErpResult<Value> {
    let creating = mode == Mode::Create;
    let mut check = Check::default();
    let mut doc = Map::new();
    if creating {
        check.required("name", body.name.as_ref());
    }
    put(&mut doc, "supplier_name", string(body.name.as_ref()));
    put(&mut doc, "supplier_group", string(body.group.as_ref()));
    put(&mut doc, "country", string(body.country.as_ref()));
    put(&mut doc, "tax_id", string(body.tax_id.as_ref()));
    put(&mut doc, "email_id", string(body.email.as_ref()));
    put(&mut doc, "mobile_no", string(body.phone.as_ref()));
    put(&mut doc, "default_currency", string(body.currency.as_ref()));
    put(&mut doc, "disabled", bit(body.disabled));
    check.finish()?;
    // No group by default: the books refuse a group node such as "All Supplier Groups", and need none.
    Ok(Value::Object(doc))
}

pub(crate) fn customer(body: &CustomerWrite, mode: Mode) -> ErpResult<Value> {
    let creating = mode == Mode::Create;
    let mut check = Check::default();
    if creating {
        check.required("name", body.name.as_ref());
    }
    check.finish()?;
    let mut doc = Map::new();
    put(&mut doc, "customer_name", string(body.name.as_ref()));
    if creating {
        put(&mut doc, "customer_type", Some(json!("Company")));
    }
    put(&mut doc, "customer_group", string(body.group.as_ref()));
    put(&mut doc, "email_id", string(body.email.as_ref()));
    put(&mut doc, "default_currency", string(body.currency.as_ref()));
    put(&mut doc, "disabled", bit(body.disabled));
    Ok(Value::Object(doc))
}

pub(crate) fn item(body: &ItemWrite, mode: Mode) -> ErpResult<Value> {
    let creating = mode == Mode::Create;
    let mut check = Check::default();
    let mut doc = Map::new();
    if creating {
        if let Some(code) = check.required("code", body.code.as_ref()) {
            doc.insert("item_code".to_owned(), json!(code));
        }
    } else if body.code.is_some() {
        check.fail("code", "cannot change; create a new item instead");
    }
    let rate = check.amount("rate", body.rate.as_ref());
    check.finish()?;
    let name = string(body.name.as_ref()).or_else(|| doc.get("item_code").cloned());
    put(&mut doc, "item_name", name);
    put(&mut doc, "item_group", string(body.group.as_ref()));
    put(&mut doc, "stock_uom", string(body.uom.as_ref()));
    put(&mut doc, "description", string(body.description.as_ref()));
    put(&mut doc, "is_stock_item", bit(body.is_stock_item));
    put(&mut doc, "standard_rate", rate.map(|r| json!(r)));
    put(&mut doc, "disabled", bit(body.disabled));
    if creating {
        doc.entry("item_group")
            .or_insert_with(|| json!("All Item Groups"));
        doc.entry("stock_uom").or_insert_with(|| json!("Nos"));
        doc.entry("is_stock_item").or_insert_with(|| json!(1));
    }
    Ok(Value::Object(doc))
}

pub(crate) fn purchase_order(
    body: &PurchaseOrderWrite,
    mode: Mode,
    today: &str,
) -> ErpResult<Value> {
    let creating = mode == Mode::Create;
    let mut check = Check::default();
    let mut doc = Map::new();
    if creating {
        check.required("supplier", body.supplier.as_ref());
        check.required("required_by", body.required_by.as_ref());
        if body.lines.is_none() {
            check.fail("lines", "needs at least one line");
        }
    }
    check.date("date", body.date.as_ref());
    check.date("required_by", body.required_by.as_ref());
    put(&mut doc, "supplier", string(body.supplier.as_ref()));
    let date = string(body.date.as_ref()).or_else(|| creating.then(|| json!(today)));
    put(&mut doc, "transaction_date", date);
    put(&mut doc, "schedule_date", string(body.required_by.as_ref()));
    put(&mut doc, "remarks", string(body.notes.as_ref()));
    if let Some(given) = &body.lines {
        let mut extra = Map::new();
        put(
            &mut extra,
            "schedule_date",
            string(body.required_by.as_ref()),
        );
        doc.insert(
            "items".to_owned(),
            Value::Array(lines(&mut check, given, &extra)),
        );
    }
    check.finish()?;
    Ok(Value::Object(doc))
}

/// The `values` of a bill made from a purchase order, or the whole bill made from lines.
pub(crate) fn bill(body: &BillWrite, mode: Mode) -> ErpResult<Value> {
    let creating = mode == Mode::Create;
    let mut check = Check::default();
    let mut doc = Map::new();
    if creating && body.from_po.is_none() {
        check.required("supplier", body.supplier.as_ref());
        if body.lines.is_none() {
            check.fail("lines", "needs at least one line, or give from_po");
        }
    }
    if body.from_po.is_some() && (body.supplier.is_some() || body.lines.is_some()) {
        check.fail(
            "from_po",
            "takes the supplier and lines from the purchase order; leave supplier and lines out",
        );
    }
    if !creating && (body.from_po.is_some() || body.supplier.is_some()) {
        check.fail(
            if body.from_po.is_some() {
                "from_po"
            } else {
                "supplier"
            },
            "cannot change on a draft bill",
        );
    }
    check.date("bill_date", body.bill_date.as_ref());
    check.date("due_date", body.due_date.as_ref());
    put(&mut doc, "supplier", string(body.supplier.as_ref()));
    put(&mut doc, "bill_no", string(body.bill_no.as_ref()));
    put(&mut doc, "bill_date", string(body.bill_date.as_ref()));
    put(&mut doc, "due_date", string(body.due_date.as_ref()));
    if let Some(given) = &body.lines {
        doc.insert(
            "items".to_owned(),
            Value::Array(lines(&mut check, given, &Map::new())),
        );
    }
    check.finish()?;
    Ok(Value::Object(doc))
}

pub(crate) fn invoice(body: &InvoiceWrite, mode: Mode) -> ErpResult<Value> {
    let creating = mode == Mode::Create;
    let mut check = Check::default();
    let mut doc = Map::new();
    if creating {
        check.required("customer", body.customer.as_ref());
        if body.lines.is_none() {
            check.fail("lines", "needs at least one line");
        }
    }
    check.date("posting_date", body.posting_date.as_ref());
    check.date("due_date", body.due_date.as_ref());
    put(&mut doc, "customer", string(body.customer.as_ref()));
    put(&mut doc, "po_no", string(body.customer_ref.as_ref()));
    if let Some(date) = string(body.posting_date.as_ref()) {
        doc.insert("posting_date".to_owned(), date);
        doc.insert("set_posting_time".to_owned(), json!(1));
    }
    put(&mut doc, "due_date", string(body.due_date.as_ref()));
    if let Some(given) = &body.lines {
        doc.insert(
            "items".to_owned(),
            Value::Array(lines(&mut check, given, &Map::new())),
        );
    }
    check.finish()?;
    Ok(Value::Object(doc))
}

/// The bridge arguments of a payment of the document `name`.
pub(crate) fn payment(body: &PaymentWrite, name: &str) -> ErpResult<Value> {
    let mut check = Check::default();
    let amount = check.amount("amount", body.amount.as_ref());
    if amount.is_some_and(|a| a <= 0.0) {
        check.fail("amount", "must be more than zero");
    }
    check.date("date", body.date.as_ref());
    check.date("reference_date", body.reference_date.as_ref());
    check.finish()?;
    Ok(json!({
        "name": name,
        "amount": amount.map(|a| decimal(a, 2)),
        "mode_of_payment": body.mode,
        "reference_no": body.reference,
        "reference_date": body.reference_date,
        "posting_date": body.date,
        "submit": 1,
    }))
}

pub(crate) fn receipt(body: &ReceiveWrite, name: &str) -> ErpResult<Value> {
    let mut check = Check::default();
    let lines = body.lines.as_ref().map(|lines| {
        lines
            .iter()
            .enumerate()
            .map(|(index, line)| {
                if line.item.trim().is_empty() {
                    check.fail(&format!("lines.{index}.item"), "is required");
                }
                if !line.qty.is_finite() || line.qty <= 0.0 {
                    check.fail(&format!("lines.{index}.qty"), "must be more than zero");
                }
                json!({"item_code": line.item.trim(), "qty": line.qty})
            })
            .collect::<Vec<_>>()
    });
    if lines.as_ref().is_some_and(Vec::is_empty) {
        check.fail(
            "lines",
            "leave it out to receive everything, or name at least one line",
        );
    }
    check.finish()?;
    Ok(json!({"name": name, "lines": lines}))
}

/// The body's name for an `ERPNext` field, so validation errors name what the caller sent.
pub(crate) fn field_name(field: &str) -> &str {
    match field {
        "supplier_name" | "customer_name" | "item_name" => "name",
        "supplier_group" | "customer_group" | "item_group" => "group",
        "item_code" => "item",
        "email_id" => "email",
        "mobile_no" => "phone",
        "default_currency" => "currency",
        "stock_uom" => "uom",
        "standard_rate" => "rate",
        "transaction_date" | "posting_date_po" => "date",
        "schedule_date" => "required_by",
        "remarks" => "notes",
        "po_no" => "customer_ref",
        "items" => "lines",
        "reference_no" => "reference",
        "mode_of_payment" => "mode",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::{Map, json};

    use super::{
        BillWrite, Check, CustomerWrite, InvoiceWrite, ItemWrite, LineWrite, Mode, PaymentWrite,
        PurchaseOrderWrite, ReceiptLine, ReceiveWrite, SupplierWrite, bill, customer, field_name,
        invoice, is_date, item, lines, payment, price, purchase_order, receipt, supplier, unpriced,
    };
    use crate::model::ErpError;

    fn fields(result: Result<serde_json::Value, ErpError>) -> Vec<String> {
        match result {
            Err(ErpError::Invalid {
                code,
                fields,
                message,
            }) => {
                assert_eq!(code, "erp_invalid");
                assert_ne!(message, "");
                fields.into_keys().collect()
            }
            Err(ErpError::Core(error)) => panic!("unexpected {error}"),
            Ok(value) => panic!("accepted {value}"),
        }
    }

    fn line(item: &str, qty: f64, rate: Option<&str>) -> LineWrite {
        LineWrite {
            item: item.to_owned(),
            qty,
            rate: rate.map(str::to_owned),
            ..LineWrite::default()
        }
    }

    #[test]
    fn dates_are_calendar_days() {
        assert!(is_date("2026-12-16"));
        assert!(!is_date("2026-02-30"));
        assert!(!is_date("2026-1-5"));
        assert!(!is_date("16/12/2026"));
        assert!(!is_date(""));
    }

    #[test]
    fn lines_name_the_failing_field() {
        let mut check = Check::default();
        let extra = Map::from_iter([("schedule_date".to_owned(), json!("2026-12-20"))]);
        let rows = lines(
            &mut check,
            &[line("A", 2.0, Some("10.5")), line(" ", 0.0, Some("x"))],
            &extra,
        );
        assert_eq!(
            rows[0],
            json!({"item_code": "A", "qty": 2.0, "rate": 10.5, "schedule_date": "2026-12-20"})
        );
        assert_eq!(rows.len(), 2);
        let mut found = fields(check.finish().map(|()| json!(null)));
        found.sort();
        assert_eq!(found, ["lines.1.item", "lines.1.qty", "lines.1.rate"]);
        let mut empty = Check::default();
        assert_eq!(
            lines(&mut empty, &[], &Map::new()),
            Vec::<serde_json::Value>::new()
        );
        assert_eq!(fields(empty.finish().map(|()| json!(null))), ["lines"]);
        let mut fine = Check::default();
        let row = lines(&mut fine, &[line("B", 1.0, None)], &Map::new());
        assert!(row[0].get("rate").is_none());
        assert!(fine.finish().is_ok());
        let mut negative = Check::default();
        lines(&mut negative, &[line("B", -1.0, Some("-3"))], &Map::new());
        assert_eq!(
            fields(negative.finish().map(|()| json!(null))),
            ["lines.0.qty", "lines.0.rate"]
        );
    }

    #[test]
    fn suppliers_customers_and_items() {
        assert_eq!(
            fields(supplier(&SupplierWrite::default(), Mode::Create)),
            ["name"]
        );
        let made = supplier(
            &SupplierWrite {
                name: Some(" Calder ".to_owned()),
                email: Some("a@b".to_owned()),
                disabled: Some(true),
                ..SupplierWrite::default()
            },
            Mode::Create,
        )
        .unwrap();
        assert_eq!(
            made,
            json!({"supplier_name": "Calder", "email_id": "a@b", "disabled": 1})
        );
        let patch = supplier(
            &SupplierWrite {
                phone: Some("1".to_owned()),
                ..SupplierWrite::default()
            },
            Mode::Update,
        )
        .unwrap();
        assert_eq!(patch, json!({"mobile_no": "1"}));
        assert_eq!(
            fields(customer(&CustomerWrite::default(), Mode::Create)),
            ["name"]
        );
        let buyer = customer(
            &CustomerWrite {
                name: Some("Acme".to_owned()),
                group: Some("Commercial".to_owned()),
                ..CustomerWrite::default()
            },
            Mode::Create,
        )
        .unwrap();
        assert_eq!(buyer["customer_group"], "Commercial");
        assert_eq!(buyer["customer_type"], "Company");
        let plain = customer(
            &CustomerWrite {
                name: Some("Acme".to_owned()),
                ..CustomerWrite::default()
            },
            Mode::Create,
        )
        .unwrap();
        assert_eq!(plain.get("customer_group"), None);
        let off = customer(
            &CustomerWrite {
                disabled: Some(true),
                ..CustomerWrite::default()
            },
            Mode::Update,
        )
        .unwrap();
        assert_eq!(off, json!({"disabled": 1}));
    }

    #[test]
    fn lines_without_a_rate_take_the_items_price() {
        let mut doc = json!({"supplier": "S", "items": [
            {"item_code": "B", "qty": 1},
            {"item_code": "A", "qty": 2, "rate": 5.0},
            {"item_code": "B", "qty": 3},
            {"item_code": "C", "qty": 4}
        ]});
        assert_eq!(unpriced(&doc), ["B", "C"]);
        assert_eq!(unpriced(&json!({"supplier": "S"})), Vec::<String>::new());
        price(
            &mut doc,
            &BTreeMap::from([("A".to_owned(), 9.0), ("B".to_owned(), 1890.0)]),
        );
        assert_eq!(
            doc["items"],
            json!([
                {"item_code": "B", "qty": 1, "rate": 1890.0},
                {"item_code": "A", "qty": 2, "rate": 5.0},
                {"item_code": "B", "qty": 3, "rate": 1890.0},
                {"item_code": "C", "qty": 4}
            ])
        );
        let mut odd = json!({"items": ["x", {"qty": 1}]});
        price(&mut odd, &BTreeMap::from([("A".to_owned(), 9.0)]));
        assert_eq!(odd, json!({"items": ["x", {"qty": 1}]}));
    }

    #[test]
    fn items() {
        assert_eq!(fields(item(&ItemWrite::default(), Mode::Create)), ["code"]);
        let thing = item(
            &ItemWrite {
                code: Some("MEDIA".to_owned()),
                rate: Some("1890".to_owned()),
                ..ItemWrite::default()
            },
            Mode::Create,
        )
        .unwrap();
        assert_eq!(
            thing,
            json!({"item_code": "MEDIA", "item_name": "MEDIA", "standard_rate": 1890.0, "item_group": "All Item Groups", "stock_uom": "Nos", "is_stock_item": 1})
        );
        assert_eq!(
            fields(item(
                &ItemWrite {
                    code: Some("X".to_owned()),
                    ..ItemWrite::default()
                },
                Mode::Update
            )),
            ["code"]
        );
        assert_eq!(
            fields(item(
                &ItemWrite {
                    code: Some("X".to_owned()),
                    rate: Some("a".to_owned()),
                    ..ItemWrite::default()
                },
                Mode::Create
            )),
            ["rate"]
        );
        let renamed = item(
            &ItemWrite {
                name: Some("New".to_owned()),
                is_stock_item: Some(false),
                ..ItemWrite::default()
            },
            Mode::Update,
        )
        .unwrap();
        assert_eq!(renamed, json!({"item_name": "New", "is_stock_item": 0}));
    }

    #[test]
    fn purchase_orders_need_supplier_date_and_lines() {
        let mut missing = fields(purchase_order(
            &PurchaseOrderWrite::default(),
            Mode::Create,
            "2026-12-16",
        ));
        missing.sort();
        assert_eq!(missing, ["lines", "required_by", "supplier"]);
        let body = PurchaseOrderWrite {
            supplier: Some("Calder".to_owned()),
            required_by: Some("2026-12-20".to_owned()),
            lines: Some(vec![line("MEDIA", 12.0, Some("1890.00"))]),
            notes: Some("rush".to_owned()),
            ..PurchaseOrderWrite::default()
        };
        let doc = purchase_order(&body, Mode::Create, "2026-12-16").unwrap();
        assert_eq!(doc["transaction_date"], "2026-12-16");
        assert_eq!(doc["schedule_date"], "2026-12-20");
        assert_eq!(doc["remarks"], "rush");
        assert_eq!(doc["items"][0]["schedule_date"], "2026-12-20");
        let patch = purchase_order(
            &PurchaseOrderWrite {
                notes: Some("n".to_owned()),
                ..PurchaseOrderWrite::default()
            },
            Mode::Update,
            "x",
        )
        .unwrap();
        assert_eq!(patch, json!({"remarks": "n"}));
        let bad = PurchaseOrderWrite {
            date: Some("tomorrow".to_owned()),
            ..PurchaseOrderWrite::default()
        };
        assert_eq!(fields(purchase_order(&bad, Mode::Update, "x")), ["date"]);
    }

    #[test]
    fn bills_come_from_an_order_or_lines() {
        let from = BillWrite {
            from_po: Some("PO-1".to_owned()),
            bill_no: Some("INV-9".to_owned()),
            ..BillWrite::default()
        };
        assert_eq!(
            bill(&from, Mode::Create).unwrap(),
            json!({"bill_no": "INV-9"})
        );
        let mut missing = fields(bill(&BillWrite::default(), Mode::Create));
        missing.sort();
        assert_eq!(missing, ["lines", "supplier"]);
        let both = BillWrite {
            from_po: Some("PO-1".to_owned()),
            supplier: Some("S".to_owned()),
            ..BillWrite::default()
        };
        assert_eq!(fields(bill(&both, Mode::Create)), ["from_po"]);
        let lines_bill = BillWrite {
            supplier: Some("S".to_owned()),
            lines: Some(vec![line("A", 1.0, Some("5"))]),
            due_date: Some("2027-01-01".to_owned()),
            ..BillWrite::default()
        };
        let doc = bill(&lines_bill, Mode::Create).unwrap();
        assert_eq!(doc["supplier"], "S");
        assert_eq!(doc["items"][0]["rate"], 5.0);
        assert_eq!(
            fields(bill(
                &BillWrite {
                    supplier: Some("S".to_owned()),
                    ..BillWrite::default()
                },
                Mode::Update
            )),
            ["supplier"]
        );
        assert_eq!(
            fields(bill(
                &BillWrite {
                    from_po: Some("P".to_owned()),
                    ..BillWrite::default()
                },
                Mode::Update
            )),
            ["from_po"]
        );
        assert_eq!(
            fields(bill(
                &BillWrite {
                    due_date: Some("soon".to_owned()),
                    ..BillWrite::default()
                },
                Mode::Update
            )),
            ["due_date"]
        );
    }

    #[test]
    fn invoices() {
        let mut missing = fields(invoice(&InvoiceWrite::default(), Mode::Create));
        missing.sort();
        assert_eq!(missing, ["customer", "lines"]);
        let body = InvoiceWrite {
            customer: Some("Acme".to_owned()),
            posting_date: Some("2026-12-16".to_owned()),
            customer_ref: Some("PO-77".to_owned()),
            lines: Some(vec![line("CAP", 1.0, Some("41200"))]),
            ..InvoiceWrite::default()
        };
        let doc = invoice(&body, Mode::Create).unwrap();
        assert_eq!(doc["po_no"], "PO-77");
        assert_eq!(doc["set_posting_time"], 1);
        assert_eq!(
            fields(invoice(
                &InvoiceWrite {
                    posting_date: Some("x".to_owned()),
                    ..InvoiceWrite::default()
                },
                Mode::Update
            )),
            ["posting_date"]
        );
    }

    #[test]
    fn payments_and_receipts() {
        let args = payment(
            &PaymentWrite {
                amount: Some("22680".to_owned()),
                reference: Some("WIRE-1".to_owned()),
                ..PaymentWrite::default()
            },
            "PINV-1",
        )
        .unwrap();
        assert_eq!(args["amount"], "22680.00");
        assert_eq!(args["reference_no"], "WIRE-1");
        assert_eq!(args["name"], "PINV-1");
        assert_eq!(
            payment(&PaymentWrite::default(), "P").unwrap()["amount"],
            json!(null)
        );
        assert_eq!(
            fields(payment(
                &PaymentWrite {
                    amount: Some("0".to_owned()),
                    ..PaymentWrite::default()
                },
                "P"
            )),
            ["amount"]
        );
        assert_eq!(
            fields(payment(
                &PaymentWrite {
                    date: Some("x".to_owned()),
                    ..PaymentWrite::default()
                },
                "P"
            )),
            ["date"]
        );
        assert_eq!(
            receipt(&ReceiveWrite::default(), "PO-1").unwrap(),
            json!({"name": "PO-1", "lines": null})
        );
        let some = ReceiveWrite {
            lines: Some(vec![ReceiptLine {
                item: "A".to_owned(),
                qty: 2.0,
            }]),
        };
        assert_eq!(
            receipt(&some, "PO-1").unwrap()["lines"],
            json!([{"item_code": "A", "qty": 2.0}])
        );
        assert_eq!(
            fields(receipt(
                &ReceiveWrite {
                    lines: Some(Vec::new())
                },
                "PO-1"
            )),
            ["lines"]
        );
        let bad = ReceiveWrite {
            lines: Some(vec![ReceiptLine {
                item: String::new(),
                qty: 0.0,
            }]),
        };
        let mut found = fields(receipt(&bad, "PO-1"));
        found.sort();
        assert_eq!(found, ["lines.0.item", "lines.0.qty"]);
    }

    #[test]
    fn erp_fields_map_to_body_names() {
        assert_eq!(field_name("schedule_date"), "required_by");
        assert_eq!(field_name("supplier_name"), "name");
        assert_eq!(field_name("item_code"), "item");
        assert_eq!(field_name("po_no"), "customer_ref");
        assert_eq!(field_name("supplier"), "supplier");
    }
}
