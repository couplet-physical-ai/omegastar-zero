//! A small client for `ERPNext`'s REST API, which maps its errors onto the server's.

use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::Error;
use reqwest::{Client, Method, RequestBuilder, Response};
use serde_json::{Value, json};
use url::Url;

use crate::model::{ErpError, ErpResult};
use crate::writes::field_name;

const TIMEOUT: Duration = Duration::from_secs(120);

/// Who a request runs as: a person's own key, or the OMZ service account.
#[derive(Clone)]
pub(crate) struct Frappe {
    http: Client,
    base: Url,
    token: String,
}

impl fmt::Debug for Frappe {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Frappe")
            .field("base", &self.base.as_str())
            .finish_non_exhaustive()
    }
}

impl Frappe {
    /// A client for `base` (such as `http://127.0.0.1:8580`) that signs with `key` (`api_key:api_secret`).
    pub(crate) fn new(base: &str, key: &str) -> ErpResult<Self> {
        let base = Url::parse(base).map_err(|source| {
            ErpError::Core(Error::Domain {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                code: "internal_error",
                message: format!("invalid ERP address {base}: {source}"),
                hint: "Check the erp.url setting.",
            })
        })?;
        let http = Client::builder()
            .timeout(TIMEOUT)
            .build()
            .map_err(|source| ErpError::Core(Error::HttpClient(source)))?;
        Ok(Self {
            http,
            base,
            token: format!("token {key}"),
        })
    }

    fn url(&self, segments: &[&str]) -> ErpResult<Url> {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|()| unavailable("the ERP address cannot take a path"))?
            .pop_if_empty()
            .extend(segments);
        Ok(url)
    }

    fn request(&self, method: Method, url: Url) -> RequestBuilder {
        self.http
            .request(method, url)
            .header("Authorization", &self.token)
            .header("Accept", "application/json")
    }

    #[cfg_attr(test, mutants::skip)]
    async fn send(&self, request: RequestBuilder) -> ErpResult<Value> {
        let response = request.send().await.map_err(|source| {
            tracing::warn!(error = %source, "cannot reach the ERP");
            unavailable("the ERP does not answer")
        })?;
        answer(response).await
    }

    /// `POST /api/method/<method>` with `args` as JSON; `ERPNext`'s `message`.
    pub(crate) async fn call(&self, method: &str, args: &Value) -> ErpResult<Value> {
        let url = self.url(&["api", "method", method])?;
        let body = self
            .send(self.request(Method::POST, url).json(args))
            .await?;
        Ok(body.get("message").cloned().unwrap_or(Value::Null))
    }

    pub(crate) async fn get(&self, doctype: &str, name: &str) -> ErpResult<Value> {
        let url = self.url(&["api", "resource", doctype, name])?;
        Ok(data(self.send(self.request(Method::GET, url)).await?))
    }

    pub(crate) async fn insert(&self, doctype: &str, doc: &Value) -> ErpResult<Value> {
        let url = self.url(&["api", "resource", doctype])?;
        Ok(data(
            self.send(self.request(Method::POST, url).json(doc)).await?,
        ))
    }

    pub(crate) async fn update(&self, doctype: &str, name: &str, doc: &Value) -> ErpResult<Value> {
        let url = self.url(&["api", "resource", doctype, name])?;
        Ok(data(
            self.send(self.request(Method::PUT, url).json(doc)).await?,
        ))
    }

    /// Deletes a document; the books refuse one that other records link to with `409 erp_linked`.
    pub(crate) async fn delete(&self, doctype: &str, name: &str) -> ErpResult<()> {
        let url = self.url(&["api", "resource", doctype, name])?;
        self.send(self.request(Method::DELETE, url)).await.map(drop)
    }

    /// One page of `doctype` through `frappe.client.get_list`.
    pub(crate) async fn list(&self, query: &ListCall<'_>) -> ErpResult<Vec<Value>> {
        let found = self.call("frappe.client.get_list", &query.args()).await?;
        Ok(match found {
            Value::Array(rows) => rows,
            Value::Null
            | Value::Bool(_)
            | Value::Number(_)
            | Value::String(_)
            | Value::Object(_) => Vec::new(),
        })
    }

    /// Cancels a submitted document, then reads it back.
    pub(crate) async fn cancel(&self, doctype: &str, name: &str) -> ErpResult<Value> {
        self.call(
            "frappe.client.cancel",
            &json!({"doctype": doctype, "name": name}),
        )
        .await?;
        self.get(doctype, name).await
    }

    /// Submits a draft through the bridge, as the caller.
    pub(crate) async fn submit(&self, doctype: &str, name: &str) -> ErpResult<Value> {
        self.call(
            "omz_bridge.api.submit",
            &json!({"doctype": doctype, "name": name}),
        )
        .await
    }
}

/// The arguments of `frappe.client.get_list`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ListCall<'a> {
    pub(crate) doctype: &'a str,
    pub(crate) fields: &'a [&'a str],
    pub(crate) filters: Vec<Value>,
    pub(crate) or_filters: Vec<Value>,
    pub(crate) order_by: &'a str,
    /// A field to group by, for sums; none when empty.
    pub(crate) group_by: &'a str,
    pub(crate) start: u64,
    /// One more than the page, to tell whether another follows.
    pub(crate) fetch: u32,
}

impl ListCall<'_> {
    fn args(&self) -> Value {
        let mut args = json!({
            "doctype": self.doctype,
            "fields": self.fields,
            "filters": self.filters,
            "order_by": self.order_by,
            "limit_start": self.start,
            "limit_page_length": self.fetch,
        });
        if let Some(map) = args.as_object_mut() {
            if !self.or_filters.is_empty() {
                map.insert("or_filters".to_owned(), json!(self.or_filters));
            }
            if !self.group_by.is_empty() {
                map.insert("group_by".to_owned(), json!(self.group_by));
            }
        }
        args
    }
}

fn data(mut body: Value) -> Value {
    body.get_mut("data").map_or(Value::Null, Value::take)
}

#[cfg_attr(test, mutants::skip)]
async fn answer(response: Response) -> ErpResult<Value> {
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(body);
    }
    Err(failure(status, &body))
}

/// The server error for an `ERPNext` failure with `status` and JSON `body`.
pub(crate) fn failure(status: StatusCode, body: &Value) -> ErpError {
    let message = message(body);
    let kind = body
        .get("exc_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match kind {
        "MandatoryError" => return invalid(message, mandatory_fields(body)),
        "TimestampMismatchError" => {
            return ErpError::Core(Error::Conflict {
                code: "erp_conflict",
                message: or(
                    message,
                    "someone changed the document meanwhile; read it again",
                ),
            });
        }
        "LinkExistsError" => {
            return ErpError::Core(Error::Conflict {
                code: "erp_linked",
                message: or(message, "other records link to it"),
            });
        }
        "DuplicateEntryError" | "UniqueValidationError" => {
            return ErpError::Core(Error::Conflict {
                code: "already_exists",
                message: or(message, "a record with that name exists"),
            });
        }
        _other => {}
    }
    let error = match status.as_u16() {
        401 => Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "erp_key_refused",
            message: "the ERP refused the key".to_owned(),
            hint: "Retry; the key is issued again. If it persists an admin checks erp.admin_status.",
        },
        403 => Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "forbidden",
            message: or(message, "your ERP role does not allow this"),
            hint: "Ask an admin for the ERP permission this needs (erp:write or erp:approve).",
        },
        404 => Error::NotFound { what: "ERP record" },
        409 => Error::Conflict {
            code: "erp_conflict",
            message: or(message, "the record changed meanwhile"),
        },
        400 | 417 | 422 => {
            return invalid(or(message, "the ERP rejected the request"), BTreeMap::new());
        }
        _ => upstream(&or(message, "the ERP failed")),
    };
    ErpError::Core(error)
}

/// A 502 for a failure of the ERP itself.
pub(crate) fn upstream(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "upstream_error",
        message: message.to_owned(),
        hint: "Retry. If it keeps failing, an admin reads erp.admin_logs.",
    }
}

fn invalid(message: String, fields: BTreeMap<String, String>) -> ErpError {
    let fields = fields
        .into_iter()
        .map(|(field, why)| (field_name(&field).to_owned(), why))
        .collect();
    ErpError::Invalid {
        code: "erp_invalid",
        message,
        fields,
    }
}

fn or(message: String, fallback: &str) -> String {
    if message.is_empty() {
        fallback.to_owned()
    } else {
        message
    }
}

/// The people-facing message of an `ERPNext` error: its first server message that is not a notice,
/// else the exception text.
/// A notice has a colour other than red, such as the orange "has no roles" beside an unrelated failure.
pub(crate) fn message(body: &Value) -> String {
    let server = body
        .get("_server_messages")
        .and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default();
    let first = server.iter().find_map(|raw| {
        let parsed: Value = serde_json::from_str(raw).ok()?;
        let notice = parsed
            .get("indicator")
            .and_then(Value::as_str)
            .is_some_and(|colour| colour != "red");
        if notice {
            return None;
        }
        parsed
            .get("message")
            .and_then(Value::as_str)
            .map(strip_tags)
    });
    if let Some(found) = first.filter(|m| !m.is_empty()) {
        return found;
    }
    let exception = body
        .get("exception")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let text = exception
        .split_once(": ")
        .map_or(exception, |(_, rest)| rest);
    strip_tags(text)
}

/// `[Purchase Order, new-1]: schedule_date, supplier` as `{schedule_date: required, supplier: required}`.
fn mandatory_fields(body: &Value) -> BTreeMap<String, String> {
    let exception = body
        .get("exception")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Some((_, list)) = exception.rsplit_once("]: ") else {
        return BTreeMap::new();
    };
    list.split(',')
        .map(str::trim)
        .filter(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        .map(|f| (f.to_owned(), "is required".to_owned()))
        .collect()
}

fn strip_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut inside = false;
    for c in text.chars() {
        match c {
            '<' => inside = true,
            '>' if inside => inside = false,
            other if !inside => out.push(other),
            _other => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn unavailable(message: &str) -> ErpError {
    ErpError::Core(Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "not_ready",
        message: message.to_owned(),
        hint: "The ERP is starting or stopped; an admin checks erp.admin_status.",
    })
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use omz_core::Error;
    use omz_core::crypto::install_crypto_provider;
    use serde_json::{Value, json};

    use super::{Frappe, ListCall, failure, message, strip_tags};
    use crate::model::ErpError;

    #[test]
    fn urls_encode_each_segment() {
        install_crypto_provider();
        let frappe = Frappe::new("http://127.0.0.1:8580/", "k:s").unwrap();
        let url = frappe
            .url(&["api", "resource", "Purchase Order", "PO/1"])
            .unwrap();
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:8580/api/resource/Purchase%20Order/PO%2F1"
        );
        assert!(format!("{frappe:?}").contains("127.0.0.1:8580"));
        assert!(!format!("{frappe:?}").contains("k:s"));
        assert!(Frappe::new("not a url", "k:s").is_err());
    }

    #[test]
    fn list_calls_send_or_filters_only_when_set() {
        let mut call = ListCall {
            doctype: "Supplier",
            fields: &["name"],
            filters: vec![json!(["disabled", "=", 0])],
            or_filters: Vec::new(),
            order_by: "name asc",
            group_by: "",
            start: 50,
            fetch: 51,
        };
        let args = call.args();
        assert_eq!(args["doctype"], "Supplier");
        assert_eq!(args["limit_start"], 50);
        assert_eq!(args["limit_page_length"], 51);
        assert_eq!(args["filters"], json!([["disabled", "=", 0]]));
        assert!(args.get("or_filters").is_none());
        assert!(args.get("group_by").is_none());
        call.or_filters = vec![json!(["name", "like", "%a%"])];
        call.group_by = "supplier";
        assert_eq!(call.args()["or_filters"], json!([["name", "like", "%a%"]]));
        assert_eq!(call.args()["group_by"], "supplier");
    }

    fn server_messages(text: &str) -> Value {
        let inner = json!({"message": text}).to_string();
        json!({"_server_messages": json!([inner]).to_string()})
    }

    #[test]
    fn messages_come_from_server_messages_then_the_exception() {
        assert_eq!(
            message(&server_messages("Row <b>1</b>: rate   is wrong")),
            "Row 1: rate is wrong"
        );
        let exception = json!({"exception": "frappe.exceptions.ValidationError: Bad <i>thing</i>"});
        assert_eq!(message(&exception), "Bad thing");
        assert_eq!(message(&json!({"exception": "plain"})), "plain");
        assert_eq!(message(&Value::Null), "");
        let empty = server_messages("");
        assert_eq!(message(&empty), "");
        let notice = json!({"message": "Newly created user ada@example.com has no roles enabled.", "indicator": "orange"});
        let error = json!({"message": "Bad <b>rate</b>", "indicator": "red"});
        let both = json!({
            "_server_messages": json!([notice.to_string(), error.to_string()]).to_string(),
            "exception": "frappe.exceptions.DuplicateEntryError: User ada@example.com exists",
        });
        assert_eq!(message(&both), "Bad rate");
        let only_notice = json!({
            "_server_messages": json!([notice.to_string()]).to_string(),
            "exception": "frappe.exceptions.DuplicateEntryError: User ada@example.com exists",
        });
        assert_eq!(message(&only_notice), "User ada@example.com exists");
        assert_eq!(strip_tags("a > b"), "a > b");
    }

    fn core(error: ErpError) -> Error {
        match error {
            ErpError::Core(error) => error,
            ErpError::Invalid { .. } => panic!("not a core error"),
        }
    }

    #[test]
    fn statuses_map_onto_server_errors() {
        let body = server_messages("Not permitted");
        let forbidden = core(failure(StatusCode::FORBIDDEN, &body));
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert_eq!(forbidden.to_string(), "Not permitted");
        assert!(matches!(
            forbidden,
            Error::Domain {
                code: "forbidden",
                ..
            }
        ));
        let refused = core(failure(StatusCode::UNAUTHORIZED, &Value::Null));
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert!(matches!(
            refused,
            Error::Domain {
                code: "erp_key_refused",
                ..
            }
        ));
        assert!(matches!(
            core(failure(StatusCode::NOT_FOUND, &Value::Null)),
            Error::NotFound { .. }
        ));
        let conflict = core(failure(StatusCode::CONFLICT, &Value::Null));
        assert_eq!(conflict.to_string(), "the record changed meanwhile");
        let broken = core(failure(StatusCode::INTERNAL_SERVER_ERROR, &Value::Null));
        assert_eq!(broken.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(broken.to_string(), "the ERP failed");
        assert!(matches!(
            broken,
            Error::Domain {
                code: "upstream_error",
                ..
            }
        ));
    }

    #[test]
    fn validation_and_conflicts_map_onto_server_errors() {
        let body = server_messages("Not permitted");
        let bare = core(failure(StatusCode::FORBIDDEN, &Value::Null));
        assert_eq!(bare.to_string(), "your ERP role does not allow this");
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::EXPECTATION_FAILED,
            StatusCode::UNPROCESSABLE_ENTITY,
        ] {
            let ErpError::Invalid {
                code,
                message,
                fields,
            } = failure(status, &body)
            else {
                panic!("{status} is a validation error");
            };
            assert_eq!(code, "erp_invalid");
            assert_eq!(message, "Not permitted");
            assert!(fields.is_empty());
        }
        let ErpError::Invalid { message, .. } =
            failure(StatusCode::EXPECTATION_FAILED, &Value::Null)
        else {
            panic!("a validation error");
        };
        assert_eq!(message, "the ERP rejected the request");
        let stale = json!({"exc_type": "TimestampMismatchError"});
        assert!(matches!(
            core(failure(StatusCode::EXPECTATION_FAILED, &stale)),
            Error::Conflict {
                code: "erp_conflict",
                ..
            }
        ));
        let duplicate = json!({"exc_type": "DuplicateEntryError"});
        assert!(matches!(
            core(failure(StatusCode::CONFLICT, &duplicate)),
            Error::Conflict {
                code: "already_exists",
                ..
            }
        ));
        let unique = json!({"exc_type": "UniqueValidationError"});
        assert!(matches!(
            core(failure(StatusCode::EXPECTATION_FAILED, &unique)),
            Error::Conflict {
                code: "already_exists",
                ..
            }
        ));
    }

    #[test]
    fn records_in_use_are_conflicts() {
        let linked = json!({"exc_type": "LinkExistsError", "exception": "frappe.exceptions.LinkExistsError: Cannot delete or cancel because Supplier Calder is linked with Purchase Order PO-1"});
        let refused = core(failure(StatusCode::EXPECTATION_FAILED, &linked));
        assert_eq!(refused.status(), StatusCode::CONFLICT);
        assert!(matches!(
            refused,
            Error::Conflict {
                code: "erp_linked",
                ..
            }
        ));
        assert_eq!(
            refused.to_string(),
            "Cannot delete or cancel because Supplier Calder is linked with Purchase Order PO-1"
        );
    }

    #[test]
    fn missing_fields_are_named() {
        let body = json!({
            "exc_type": "MandatoryError",
            "exception": "frappe.exceptions.MandatoryError: [Purchase Order, new-1]: schedule_date, supplier",
        });
        let ErpError::Invalid { code, fields, .. } = failure(StatusCode::EXPECTATION_FAILED, &body)
        else {
            panic!("a validation error");
        };
        assert_eq!(code, "erp_invalid");
        assert_eq!(
            fields.get("required_by").map(String::as_str),
            Some("is required")
        );
        assert_eq!(
            fields.get("supplier").map(String::as_str),
            Some("is required")
        );
        assert_eq!(fields.len(), 2);
        let odd = json!({"exc_type": "MandatoryError", "exception": "MandatoryError: no list"});
        let ErpError::Invalid { fields, .. } = failure(StatusCode::EXPECTATION_FAILED, &odd) else {
            panic!("a validation error");
        };
        assert!(fields.is_empty());
        let junk = json!({"exc_type": "MandatoryError", "exception": "x]: a b, "});
        let ErpError::Invalid { fields, .. } = failure(StatusCode::EXPECTATION_FAILED, &junk)
        else {
            panic!("a validation error");
        };
        assert!(fields.is_empty());
    }
}
