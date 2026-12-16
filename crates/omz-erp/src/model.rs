//! Shapes shared by the ERP operations: pages, money, references and the error with field messages.

use std::collections::BTreeMap;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use omz_core::Error;
use omz_core::page::{DEFAULT_LIMIT, MAX_LIMIT};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{IntoParams, ToSchema};

/// A page of results; pass `next_cursor` back as `cursor` for the next one.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Items<T> {
    pub(crate) items: Vec<T>,
    pub(crate) next_cursor: Option<String>,
}

/// An amount in a currency. `amount` is a decimal string such as `"1250.00"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct Money {
    pub(crate) amount: String,
    pub(crate) currency: String,
}

impl Money {
    pub(crate) fn of(value: &Value, currency: &str) -> Self {
        Self {
            amount: decimal(value.as_f64().unwrap_or_default(), 2),
            currency: currency.to_owned(),
        }
    }
}

/// `value` with `places` decimals; `-0.00` is written as `0.00`.
pub(crate) fn decimal(value: f64, places: usize) -> String {
    let text = format!("{value:.places$}");
    if let Some(rest) = text.strip_prefix('-')
        && rest.bytes().all(|b| b == b'0' || b == b'.')
    {
        return rest.to_owned();
    }
    text
}

/// A decimal string from a request (`"12"`, `"-3.50"`) as a number; `None` when it is not one.
pub(crate) fn parse_decimal(text: &str) -> Option<f64> {
    let digits = text.trim();
    let unsigned = digits.strip_prefix('-').unwrap_or(digits);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    let plain = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    if whole.is_empty()
        || !plain(whole)
        || !plain(fraction)
        || (unsigned.contains('.') && fraction.is_empty())
    {
        return None;
    }
    digits.parse().ok()
}

/// `cursor`, `limit` and `q`, which every list takes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct Paging {
    /// At most 200; 50 when absent.
    pub(crate) limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub(crate) cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Offset {
    o: u64,
}

impl Paging {
    pub(crate) fn limit(&self) -> u32 {
        self.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
    }

    pub(crate) fn start(&self) -> Result<u64, Error> {
        let Some(cursor) = self.cursor.as_deref().filter(|c| !c.is_empty()) else {
            return Ok(0);
        };
        URL_SAFE_NO_PAD
            .decode(cursor)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Offset>(&bytes).ok())
            .map(|offset| offset.o)
            .ok_or_else(|| Error::BadRequest {
                code: "invalid_cursor",
                message: "the cursor was not made by the server".to_owned(),
            })
    }

    /// The page of `rows`, fetched with one row more than the limit to tell whether another page follows.
    pub(crate) fn page<T>(&self, start: u64, mut rows: Vec<T>) -> Items<T> {
        let limit = usize::try_from(self.limit()).unwrap_or(usize::MAX);
        let more = rows.len() > limit;
        rows.truncate(limit);
        let next = start.saturating_add(u64::try_from(rows.len()).unwrap_or(u64::MAX));
        Items {
            next_cursor: more.then(|| URL_SAFE_NO_PAD.encode(json!({"o": next}).to_string())),
            items: rows,
        }
    }
}

/// What an ERP operation fails with: a server error, or a validation error that names fields.
#[derive(Debug)]
pub(crate) enum ErpError {
    Core(Error),
    Invalid {
        code: &'static str,
        message: String,
        fields: BTreeMap<String, String>,
    },
}

pub(crate) type ErpResult<T> = Result<T, ErpError>;

impl From<Error> for ErpError {
    fn from(error: Error) -> Self {
        Self::Core(error)
    }
}

impl From<sqlx::Error> for ErpError {
    fn from(error: sqlx::Error) -> Self {
        Self::Core(Error::Db(error))
    }
}

impl From<serde_json::Error> for ErpError {
    fn from(error: serde_json::Error) -> Self {
        Self::Core(Error::Json(error))
    }
}

impl ErpError {
    /// A validation error naming one field.
    pub(crate) fn field(field: &str, message: &str) -> Self {
        Self::Invalid {
            code: "erp_invalid",
            message: format!("{field}: {message}"),
            fields: BTreeMap::from([(field.to_owned(), message.to_owned())]),
        }
    }

    pub(crate) fn status(&self) -> StatusCode {
        match self {
            Self::Core(error) => error.status(),
            Self::Invalid { .. } => StatusCode::UNPROCESSABLE_ENTITY,
        }
    }
}

impl IntoResponse for ErpError {
    fn into_response(self) -> Response {
        match self {
            Self::Core(error) => error.into_response(),
            Self::Invalid {
                code,
                message,
                fields,
            } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({"error": {
                    "code": code,
                    "message": message,
                    "hint": "Fix the fields named in error.fields and send the request again.",
                    "fields": fields,
                }})),
            )
                .into_response(),
        }
    }
}

/// `"To Receive and Bill"` as `to_receive_and_bill`.
pub(crate) fn snake(text: &str) -> String {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>()
        .join("_")
}

/// `draft`, `submitted` or `cancelled` from Frappe's `docstatus`.
pub(crate) fn state(docstatus: &Value) -> &'static str {
    let status = docstatus.as_i64().unwrap_or_default();
    if status == 1 {
        "submitted"
    } else if status == 2 {
        "cancelled"
    } else {
        "draft"
    }
}

pub(crate) fn text(doc: &Value, field: &str) -> String {
    let value = doc.get(field).unwrap_or(&Value::Null);
    if let Some(s) = value.as_str() {
        s.to_owned()
    } else if value.is_number() {
        value.to_string()
    } else {
        String::new()
    }
}

pub(crate) fn optional(doc: &Value, field: &str) -> Option<String> {
    Some(text(doc, field)).filter(|s| !s.is_empty())
}

pub(crate) fn flag(doc: &Value, field: &str) -> bool {
    doc.get(field).and_then(Value::as_i64).unwrap_or_default() != 0
}

pub(crate) fn number(doc: &Value, field: &str) -> String {
    let value = doc.get(field).and_then(Value::as_f64).unwrap_or_default();
    let fixed = decimal(value, 3);
    let trimmed = fixed.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-" {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use axum::body::to_bytes;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use omz_core::Error;
    use serde_json::{Value, json};

    use super::{
        ErpError, Money, Paging, decimal, flag, number, optional, parse_decimal, snake, state, text,
    };

    #[test]
    fn money_is_a_two_place_decimal_string() {
        assert_eq!(Money::of(&json!(1250), "USD").amount, "1250.00");
        assert_eq!(Money::of(&json!(0.1 + 0.2), "EUR").amount, "0.30");
        assert_eq!(Money::of(&json!(-0.001), "EUR").amount, "0.00");
        assert_eq!(Money::of(&json!(-12.5), "EUR").amount, "-12.50");
        assert_eq!(Money::of(&Value::Null, "EUR").amount, "0.00");
        assert_eq!(Money::of(&json!(3), "EUR").currency, "EUR");
        assert_eq!(decimal(2.0, 0), "2");
    }

    #[test]
    fn decimals_from_requests_are_checked() {
        assert_eq!(parse_decimal("12"), Some(12.0));
        assert_eq!(parse_decimal(" -3.50 "), Some(-3.5));
        assert_eq!(parse_decimal("0.125"), Some(0.125));
        for bad in [
            "", "-", "1.", ".5", "1e3", "1,000", "12a", "--1", "1.2.3", "NaN",
        ] {
            assert_eq!(parse_decimal(bad), None, "{bad}");
        }
    }

    #[test]
    fn quantities_drop_trailing_zeros() {
        assert_eq!(number(&json!({"qty": 2.5}), "qty"), "2.5");
        assert_eq!(number(&json!({"qty": 10}), "qty"), "10");
        assert_eq!(number(&json!({"qty": 0}), "qty"), "0");
        assert_eq!(number(&json!({"qty": 1.0006}), "qty"), "1.001");
        assert_eq!(number(&json!({}), "qty"), "0");
        assert_eq!(number(&json!({"qty": -0.0001}), "qty"), "0");
    }

    #[test]
    fn cursors_carry_the_offset() {
        let first = Paging {
            limit: Some(2),
            cursor: None,
        };
        assert_eq!(first.start().unwrap(), 0);
        let page = first.page(0, vec![1, 2, 3]);
        assert_eq!(page.items, vec![1, 2]);
        let next = Paging {
            limit: Some(2),
            cursor: page.next_cursor,
        };
        assert_eq!(next.start().unwrap(), 2);
        let last = next.page(2, vec![3]);
        assert_eq!(last.items, vec![3]);
        assert_eq!(last.next_cursor, None);
        let exact = first.page(0, vec![1, 2]);
        assert_eq!(exact.next_cursor, None);
        let bad = Paging {
            limit: None,
            cursor: Some("nope".to_owned()),
        };
        assert!(matches!(
            bad.start(),
            Err(Error::BadRequest {
                code: "invalid_cursor",
                ..
            })
        ));
        let empty = Paging {
            limit: None,
            cursor: Some(String::new()),
        };
        assert_eq!(empty.start().unwrap(), 0);
    }

    #[test]
    fn limits_are_clamped() {
        assert_eq!(Paging::default().limit(), 50);
        assert_eq!(
            Paging {
                limit: Some(0),
                cursor: None
            }
            .limit(),
            1
        );
        assert_eq!(
            Paging {
                limit: Some(500),
                cursor: None
            }
            .limit(),
            200
        );
        assert_eq!(
            Paging {
                limit: Some(7),
                cursor: None
            }
            .limit(),
            7
        );
    }

    #[tokio::test]
    async fn field_errors_name_the_fields() {
        let response = ErpError::field("supplier", "is required").into_response();
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = to_bytes(response.into_body(), 1 << 16).await.unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], "erp_invalid");
        assert_eq!(body["error"]["fields"]["supplier"], "is required");
        assert_eq!(body["error"]["message"], "supplier: is required");
        assert!(
            body["error"]["hint"]
                .as_str()
                .unwrap()
                .contains("error.fields")
        );
        let core = ErpError::from(Error::NotFound { what: "bill" }).into_response();
        assert_eq!(core.status(), StatusCode::NOT_FOUND);
        let many = ErpError::Invalid {
            code: "x",
            message: "m".to_owned(),
            fields: BTreeMap::new(),
        };
        assert_eq!(
            many.into_response().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }

    #[test]
    fn frappe_values_read_safely() {
        assert_eq!(snake("To Receive and Bill"), "to_receive_and_bill");
        assert_eq!(snake("Partly Paid"), "partly_paid");
        assert_eq!(snake(""), "");
        assert_eq!(state(&json!(0)), "draft");
        assert_eq!(state(&json!(1)), "submitted");
        assert_eq!(state(&json!(2)), "cancelled");
        assert_eq!(state(&Value::Null), "draft");
    }

    #[test]
    fn frappe_fields_read_safely() {
        let doc = json!({"a": "x", "n": 3, "f": 1, "z": 0, "e": ""});
        assert_eq!(text(&doc, "a"), "x");
        assert_eq!(text(&doc, "n"), "3");
        assert_eq!(text(&doc, "missing"), "");
        assert_eq!(optional(&doc, "e"), None);
        assert_eq!(optional(&doc, "a").as_deref(), Some("x"));
        assert!(flag(&doc, "f"));
        assert!(!flag(&doc, "z"));
        assert!(!flag(&doc, "missing"));
    }
}
