//! Reports: a fixed set of the ERP's accounting reports, run as the caller, with typed columns.

use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use omz_core::{Actor, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::READ;
use crate::api;
use crate::keys::with_session;
use crate::model::{ErpError, ErpResult, Items, decimal, snake, text};
use crate::writes::Check;

/// Each allowed report: its name, what it shows and the filters it takes.
pub(crate) const REPORTS: [(&str, &str, &[&str]); 8] = [
    (
        "General Ledger",
        "Every posting by account and date",
        &["from", "to", "account", "supplier", "customer"],
    ),
    (
        "Trial Balance",
        "Opening balance, debits, credits and closing balance of every account",
        &["from", "to"],
    ),
    (
        "Profit and Loss Statement",
        "Income and expenses over the period",
        &["from", "to"],
    ),
    (
        "Balance Sheet",
        "Assets, liabilities and equity at the end of the period",
        &["from", "to"],
    ),
    (
        "Cash Flow",
        "Cash in and out by operating, investing and financing activities",
        &["from", "to"],
    ),
    (
        "Accounts Payable",
        "What is owed to each supplier, by age",
        &["to", "supplier"],
    ),
    (
        "Accounts Receivable",
        "What each customer owes, by age",
        &["to", "customer"],
    ),
    (
        "Purchase Register",
        "Every bill with its totals and taxes",
        &["from", "to", "supplier"],
    ),
];
/// Reports listing documents, whose money columns add up.
const SUMMED: [&str; 3] = [
    "Accounts Payable",
    "Accounts Receivable",
    "Purchase Register",
];

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/erp/reports", get(reports_list))
        .route("/api/v1/erp/reports/{name}/run", post(reports_run))
}

#[derive(OpenApi)]
#[openapi(paths(reports_list, reports_run))]
pub(crate) struct ReportsApi;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Report {
    pub(crate) name: String,
    pub(crate) description: String,
    /// What `erp.reports_run` takes: `from`, `to` and the keys of `filters`.
    pub(crate) filters: Vec<String>,
}

pub(crate) fn report_list() -> Vec<Report> {
    REPORTS
        .iter()
        .map(|(name, description, filters)| Report {
            name: (*name).to_owned(),
            description: (*description).to_owned(),
            filters: filters.iter().map(|f| (*f).to_owned()).collect(),
        })
        .collect()
}

#[utoipa::path(get, path = "/api/v1/erp/reports", operation_id = "erp.reports_list", tag = "erp",
    summary = "List the reports erp.reports_run runs",
    responses((status = 200, description = "The reports", body = Items<Report>)))]
async fn reports_list(actor: Actor) -> ErpResult<Json<Items<Report>>> {
    api::require(&actor, READ)?;
    Ok(Json(Items {
        items: report_list(),
        next_cursor: None,
    }))
}

/// A report run.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RunReport {
    /// The first day; the start of the fiscal year when absent.
    from: Option<String>,
    /// The last day; today when absent.
    to: Option<String>,
    /// The report's other filters, such as `{"supplier": "Mesa Logistics"}`.
    #[serde(default)]
    filters: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Column {
    pub(crate) key: String,
    pub(crate) label: String,
    /// `text`, `date`, `number`, `money` or `link`.
    #[serde(rename = "type")]
    pub(crate) kind: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct ReportResult {
    pub(crate) columns: Vec<Column>,
    #[schema(value_type = Vec<Object>)]
    pub(crate) rows: Vec<Map<String, Value>>,
    pub(crate) currency: String,
    /// The sum of each money column, for reports that list documents.
    #[schema(value_type = Object)]
    pub(crate) totals: Map<String, Value>,
}

/// The allowed report `name` names, matched without regard to case, spaces or underscores.
pub(crate) fn find(
    name: &str,
) -> Option<&'static (&'static str, &'static str, &'static [&'static str])> {
    let wanted = snake(name.trim());
    REPORTS.iter().find(|(known, _, _)| snake(known) == wanted)
}

/// The bridge arguments of a run, or field errors.
pub(crate) fn run_args(name: &str, filters: &[&str], body: &RunReport) -> ErpResult<Value> {
    let mut check = Check::default();
    check.date("from", body.from.as_ref());
    check.date("to", body.to.as_ref());
    if let (Some(from), Some(to)) = (&body.from, &body.to)
        && from > to
    {
        check.fail("to", "is before from");
    }
    let mut extra = Map::new();
    for (key, value) in &body.filters {
        if !filters.contains(&key.as_str()) || key == "from" || key == "to" {
            check.fail(
                &format!("filters.{key}"),
                &format!("{name} takes {}", filters.join(", ")),
            );
        } else if let Some(text) = value.as_str().map(str::trim).filter(|t| !t.is_empty()) {
            extra.insert(key.clone(), json!(text));
        } else {
            check.fail(&format!("filters.{key}"), "must be a name");
        }
    }
    check.finish()?;
    Ok(json!({"name": name, "from_date": body.from, "to_date": body.to, "filters": extra}))
}

/// `Label:Currency/currency:120`, the old column form, as a field type and label.
fn split_column(spec: &str) -> (String, String) {
    let mut parts = spec.split(':');
    let label = parts.next().unwrap_or_default().to_owned();
    let fieldtype = parts
        .next()
        .map(|t| t.split('/').next().unwrap_or_default().to_owned())
        .unwrap_or_default();
    (label, fieldtype)
}

fn column_type(fieldtype: &str) -> &'static str {
    match fieldtype {
        "Currency" => "money",
        "Date" | "Datetime" => "date",
        "Int" | "Float" | "Percent" => "number",
        "Link" | "Dynamic Link" => "link",
        _other => "text",
    }
}

pub(crate) fn columns(raw: &[Value]) -> Vec<Column> {
    raw.iter()
        .filter_map(|column| {
            let (label, fieldtype, key) = if let Some(spec) = column.as_str() {
                let (label, fieldtype) = split_column(spec);
                let key = snake(&label);
                (label, fieldtype, key)
            } else {
                let label = text(column, "label");
                let key = Some(text(column, "fieldname"))
                    .filter(|k| !k.is_empty())
                    .unwrap_or_else(|| snake(&label));
                (label, text(column, "fieldtype"), key)
            };
            (!key.is_empty()).then(|| Column {
                key,
                label,
                kind: column_type(&fieldtype).to_owned(),
            })
        })
        .collect()
}

fn cell(kind: &str, value: &Value) -> Value {
    match (kind, value) {
        (_, Value::Null) => Value::Null,
        ("money", Value::Number(n)) => json!(decimal(n.as_f64().unwrap_or(0.0), 2)),
        ("money", Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .map_or_else(|_| json!(s), |n| json!(decimal(n, 2))),
        (_, Value::String(s)) => json!(s.trim_matches('\'')),
        (_, other) => other.clone(),
    }
}

/// The rows by column key, with money as decimal strings; `indent` stays for tree reports.
pub(crate) fn rows(columns: &[Column], raw: &[Value]) -> Vec<Map<String, Value>> {
    raw.iter()
        .filter_map(|row| {
            let mut out = Map::new();
            for (index, column) in columns.iter().enumerate() {
                let value = match row {
                    Value::Array(cells) => cells.get(index),
                    Value::Object(map) => map.get(&column.key),
                    Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => None,
                };
                out.insert(
                    column.key.clone(),
                    cell(&column.kind, value.unwrap_or(&Value::Null)),
                );
            }
            if let Some(indent) = row.get("indent") {
                out.insert("indent".to_owned(), indent.clone());
            }
            (row.is_object() || row.is_array()).then_some(out)
        })
        .collect()
}

/// Whether a row is a total the report added itself.
fn is_total(row: &Map<String, Value>) -> bool {
    row.values()
        .filter_map(Value::as_str)
        .any(|text| text.eq_ignore_ascii_case("total"))
}

/// The sum of each money column over the rows, leaving out total rows.
pub(crate) fn totals(columns: &[Column], rows: &[Map<String, Value>]) -> Map<String, Value> {
    columns
        .iter()
        .filter(|column| column.kind == "money")
        .map(|column| {
            let sum: f64 = rows
                .iter()
                .filter(|row| !is_total(row))
                .filter_map(|row| row.get(&column.key)?.as_str()?.parse::<f64>().ok())
                .sum();
            (column.key.clone(), json!(decimal(sum, 2)))
        })
        .collect()
}

pub(crate) fn result(name: &str, answer: &Value, fallback_currency: &str) -> ReportResult {
    let empty = Vec::new();
    let found = columns(
        answer
            .get("columns")
            .and_then(Value::as_array)
            .unwrap_or(&empty),
    );
    let rows = rows(
        &found,
        answer
            .get("result")
            .and_then(Value::as_array)
            .unwrap_or(&empty),
    );
    let totals = if SUMMED.contains(&name) {
        totals(&found, &rows)
    } else {
        Map::new()
    };
    ReportResult {
        currency: Some(text(answer, "currency"))
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| fallback_currency.to_owned()),
        columns: found,
        rows,
        totals,
    }
}

#[utoipa::path(post, path = "/api/v1/erp/reports/{name}/run", operation_id = "erp.reports_run", tag = "erp",
    summary = "Run a report for a period; without dates, the fiscal year so far",
    params(("name" = String, Path, description = "The report's name, as erp.reports_list shows it")),
    request_body = RunReport,
    extensions(("x-omz-read-only" = json!(true))),
    responses((status = 200, description = "The report's columns, rows and totals", body = ReportResult), (status = 404, description = "Not one of the reports")))]
async fn reports_run(
    State(state): State<AppState>,
    actor: Actor,
    Path(name): Path<String>,
    Json(body): Json<RunReport>,
) -> ErpResult<Json<ReportResult>> {
    api::require(&actor, READ)?;
    let Some((name, _, filters)) = find(&name) else {
        return Err(ErpError::Core(omz_core::Error::NotFound { what: "report" }));
    };
    let args = run_args(name, filters, &body)?;
    with_session(&state, &actor, |session| {
        let args = args.clone();
        async move {
            let answer = session
                .frappe
                .call("omz_bridge.api.run_report", &args)
                .await?;
            Ok(result(name, &answer, &api::currency(&session.engine)))
        }
    })
    .await
    .map(Json)
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, json};

    use super::{RunReport, columns, find, report_list, result, rows, run_args, totals};
    use crate::model::ErpError;

    #[test]
    fn eight_reports_are_allowed() {
        let all = report_list();
        assert_eq!(all.len(), 8);
        assert_eq!(all[5].name, "Accounts Payable");
        assert_eq!(all[5].filters, ["to", "supplier"]);
        assert_eq!(
            find("accounts payable").map(|r| r.0),
            Some("Accounts Payable")
        );
        assert_eq!(
            find("profit_and_loss_statement").map(|r| r.0),
            Some("Profit and Loss Statement")
        );
        assert!(find("Stock Ledger").is_none());
    }

    #[test]
    fn runs_take_dates_and_the_report_filters() {
        let body = RunReport {
            from: Some("2026-01-01".to_owned()),
            to: Some("2026-12-31".to_owned()),
            filters: Map::from_iter([("supplier".to_owned(), json!(" Mesa "))]),
        };
        let args = run_args("Accounts Payable", &["to", "supplier"], &body).unwrap();
        assert_eq!(
            args,
            json!({"name": "Accounts Payable", "from_date": "2026-01-01", "to_date": "2026-12-31", "filters": {"supplier": "Mesa"}})
        );
        let wrong = RunReport {
            from: Some("2026-12-31".to_owned()),
            to: Some("2026-01-01".to_owned()),
            filters: Map::from_iter([
                ("customer".to_owned(), json!("A")),
                ("to".to_owned(), json!("2026-01-01")),
                ("supplier".to_owned(), json!(3)),
            ]),
        };
        let Err(ErpError::Invalid { fields, .. }) =
            run_args("Accounts Payable", &["to", "supplier"], &wrong)
        else {
            panic!("accepted");
        };
        assert_eq!(fields.get("to").map(String::as_str), Some("is before from"));
        assert!(fields["filters.customer"].contains("to, supplier"));
        assert!(fields.contains_key("filters.to"));
        assert_eq!(fields["filters.supplier"], "must be a name");
        assert!(run_args("Trial Balance", &["from", "to"], &RunReport::default()).is_ok());
    }

    #[test]
    fn columns_are_typed_in_both_forms() {
        let found = columns(&[
            json!({"fieldname": "party", "label": "Supplier", "fieldtype": "Link"}),
            json!({"fieldname": "outstanding", "label": "Outstanding", "fieldtype": "Currency"}),
            json!("Posting Date:Date:90"),
            json!({"label": "Age (Days)", "fieldtype": "Int"}),
            json!({"label": "Remarks", "fieldtype": "Small Text"}),
            json!({"fieldtype": "Data"}),
        ]);
        let kinds: Vec<(&str, &str)> = found
            .iter()
            .map(|c| (c.key.as_str(), c.kind.as_str()))
            .collect();
        assert_eq!(
            kinds,
            [
                ("party", "link"),
                ("outstanding", "money"),
                ("posting_date", "date"),
                ("age_days", "number"),
                ("remarks", "text")
            ]
        );
        assert_eq!(found[2].label, "Posting Date");
    }

    #[test]
    fn rows_carry_money_as_decimal_strings_and_add_up() {
        let found = columns(&[
            json!({"fieldname": "party", "label": "Supplier", "fieldtype": "Link"}),
            json!({"fieldname": "outstanding", "label": "Outstanding", "fieldtype": "Currency"}),
            json!({"fieldname": "age", "label": "Age", "fieldtype": "Int"}),
        ]);
        let table = rows(
            &found,
            &[
                json!({"party": "Mesa Logistics", "outstanding": 4350, "age": 3, "indent": 1}),
                json!(["'Calder'", "22680.5", null]),
                json!({"party": "Total", "outstanding": 27030.5}),
                json!("junk"),
            ],
        );
        assert_eq!(table.len(), 3);
        assert_eq!(table[0]["outstanding"], "4350.00");
        assert_eq!(table[0]["age"], 3);
        assert_eq!(table[0]["indent"], 1);
        assert_eq!(table[1]["party"], "Calder");
        assert_eq!(table[1]["outstanding"], "22680.50");
        assert!(table[1]["age"].is_null());
        assert_eq!(
            totals(&found, &table),
            Map::from_iter([("outstanding".to_owned(), json!("27030.50"))])
        );
    }

    #[test]
    fn only_document_reports_get_totals() {
        let answer = json!({"columns": [{"fieldname": "amount", "label": "Amount", "fieldtype": "Currency"}],
            "result": [{"amount": 2}, {"amount": "x"}], "currency": "EUR"});
        let summed = result("Purchase Register", &answer, "USD");
        assert_eq!(summed.currency, "EUR");
        assert_eq!(summed.totals["amount"], "2.00");
        assert_eq!(summed.rows[1]["amount"], "x");
        let tree = result("Balance Sheet", &json!({}), "USD");
        assert!(tree.totals.is_empty() && tree.rows.is_empty());
        assert_eq!(tree.currency, "USD");
    }
}
