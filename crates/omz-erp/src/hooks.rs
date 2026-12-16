//! Webhooks from the ERP: signed with the engine's hook secret, recorded once,
//! and turned into notifications for the people whose documents someone else submitted or paid.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use omz_core::{AppState, Error};
use omz_notify::{Kind as NotifyKind, Notification, name_of, person_by_email, send};
use serde::Deserialize;
use serde_json::{Value, json};
use tracing::warn;
use utoipa::OpenApi;
use uuid::Uuid;

use crate::docs::Kind;
use crate::model::{ErpError, ErpResult, Money, text};
use crate::store::{self, Phase};
use crate::{crypto, engine};

/// The header `ERPNext` signs webhook bodies in.
pub(crate) const SIGNATURE: &str = "x-frappe-webhook-signature";
pub(crate) const HOOKS_PATH: &str = "/api/v1/erp/hooks";

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route(HOOKS_PATH, post(receive))
}

/// The hook endpoint is called by the ERP, not by people or agents, so it stays out of the API description.
#[derive(OpenApi)]
#[openapi()]
pub(crate) struct HooksApi;

/// One webhook body, as `setup.py` writes them.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub(crate) struct Hook {
    pub(crate) event: String,
    pub(crate) doctype: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) owner: Option<String>,
    #[serde(default)]
    pub(crate) modified_by: Option<String>,
    #[serde(default)]
    pub(crate) party: Option<String>,
    #[serde(default)]
    pub(crate) total: Value,
    #[serde(default)]
    pub(crate) currency: Option<String>,
    #[serde(default)]
    pub(crate) references: Vec<Reference>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Reference {
    pub(crate) doctype: String,
    pub(crate) name: String,
}

/// A notification for `to`, the owner of a document `actor` acted on.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Notice {
    pub(crate) to: String,
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) url: String,
    pub(crate) kind: Kind,
    pub(crate) id: String,
}

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// What `event` tells the owner of the document, unless they did it themselves.
pub(crate) fn notice(event: &Hook, actor_name: &str) -> Option<Notice> {
    let kind = Kind::from_doctype(&event.doctype)?;
    let owner = event.owner.as_deref()?;
    let actor = event.modified_by.as_deref().unwrap_or_default();
    if same(owner, actor) || kind == Kind::Payment {
        return None;
    }
    let total = Money::of(&event.total, event.currency.as_deref().unwrap_or("USD"));
    let party = event.party.as_deref().unwrap_or_default();
    let verb = match kind {
        Kind::PurchaseOrder => "placed",
        Kind::Bill | Kind::Invoice => "submitted",
        Kind::Payment | Kind::Supplier | Kind::Customer | Kind::Item => return None,
    };
    Some(Notice {
        to: owner.to_owned(),
        title: format!("{actor_name} {verb} {} {}", kind.label(), event.name),
        body: format!("{party}, {} {}", total.amount, total.currency),
        url: kind.app_path(&event.name),
        kind,
        id: event.name.clone(),
    })
}

/// What a payment tells the owner of each document it settles; `owners` gives each document's owner.
pub(crate) fn paid_notices(
    event: &Hook,
    actor_name: &str,
    owners: &[(Reference, String)],
) -> Vec<Notice> {
    let actor = event.modified_by.as_deref().unwrap_or_default();
    owners
        .iter()
        .filter(|(_, owner)| !same(owner, actor))
        .filter_map(|(reference, owner)| {
            let kind = Kind::from_doctype(&reference.doctype)?;
            let verb = if kind == Kind::Invoice {
                "recorded a payment of"
            } else {
                "paid"
            };
            Some(Notice {
                to: owner.clone(),
                title: format!("{actor_name} {verb} {} {}", kind.label(), reference.name),
                body: format!(
                    "Payment {} to {}",
                    event.name,
                    event.party.as_deref().unwrap_or_default()
                ),
                url: kind.app_path(&reference.name),
                kind,
                id: reference.name.clone(),
            })
        })
        .collect()
}

fn unsigned() -> ErpError {
    ErpError::Core(Error::Domain {
        status: StatusCode::UNAUTHORIZED,
        code: "erp_bad_signature",
        message: "the webhook signature does not match".to_owned(),
        hint: "Webhooks come from the ERP; erp.admin_reconfigure sets their secret again.",
    })
}

/// Records the event; false when it was already recorded.
#[cfg_attr(test, mutants::skip)]
async fn record(state: &AppState, event: &Hook, body: &Value) -> ErpResult<bool> {
    let done = sqlx::query(
        "INSERT INTO omz.erp_events (id, event, doctype, docname, actor_email, data) VALUES ($1, $2, $3, $4, $5, $6) \
         ON CONFLICT (event, doctype, docname) DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(&event.event)
    .bind(&event.doctype)
    .bind(&event.name)
    .bind(event.modified_by.as_deref().map(str::to_ascii_lowercase))
    .bind(body)
    .execute(state.db()?.pool())
    .await?;
    Ok(done.rows_affected() > 0)
}

/// The owners of the documents a payment settles, read as the service account.
#[cfg_attr(test, mutants::skip)]
async fn owners(state: &AppState, references: &[Reference]) -> Vec<(Reference, String)> {
    let Ok(engine) = store::load(state).await else {
        return Vec::new();
    };
    let Ok(service) = engine::service(state, &engine).await else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for reference in references {
        match service.get(&reference.doctype, &reference.name).await {
            Ok(doc) => found.push((reference.clone(), text(&doc, "owner"))),
            Err(error) => {
                warn!(?error, doc = %reference.name, "the paid document could not be read");
            }
        }
    }
    found
}

#[cfg_attr(test, mutants::skip)]
async fn deliver(state: &AppState, notices: Vec<Notice>, actor: Option<Uuid>) {
    for notice in notices {
        let Some(person) = person_by_email(state, &notice.to).await else {
            continue;
        };
        let mut message =
            Notification::new(NotifyKind::Module, notice.title, notice.body, notice.url);
        message.actor = actor;
        message.thread = Some(format!("erp:{}:{}", notice.kind.slug(), notice.id));
        message.data = json!({"module": "erp", "doctype": notice.kind.slug(), "id": notice.id});
        send(state, person, message).await;
    }
}

#[cfg_attr(test, mutants::skip)]
async fn receive(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ErpResult<(StatusCode, Json<Value>)> {
    let engine = store::load(&state).await?;
    if engine.phase != Phase::Installed {
        return Err(ErpError::Core(store::not_installed()));
    }
    let secrets = store::secrets(&state, &engine).await?;
    let signature = headers
        .get(SIGNATURE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !crypto::signed(&secrets.hook, &body, signature) {
        return Err(unsigned());
    }
    let raw: Value = serde_json::from_slice(&body)?;
    let event: Hook = serde_json::from_value(raw.clone())?;
    if !record(&state, &event, &raw).await? {
        return Ok((StatusCode::OK, Json(json!({"recorded": false}))));
    }
    let actor_email = event.modified_by.clone().unwrap_or_default();
    let actor = person_by_email(&state, &actor_email).await;
    let actor_name = match actor {
        Some(person) => name_of(&state, person).await,
        None => actor_email,
    };
    let notices = if event.doctype == Kind::Payment.doctype() {
        paid_notices(
            &event,
            &actor_name,
            &owners(&state, &event.references).await,
        )
    } else {
        notice(&event, &actor_name).into_iter().collect()
    };
    deliver(&state, notices, actor).await;
    Ok((StatusCode::OK, Json(json!({"recorded": true}))))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Hook, Reference, notice, paid_notices};
    use crate::docs::Kind;

    fn event(doctype: &str, owner: &str, by: &str) -> Hook {
        serde_json::from_value(json!({"event": "erp.bill.submitted", "doctype": doctype, "name": "ACC-PINV-2026-00004",
            "owner": owner, "modified_by": by, "party": "Mesa Logistics", "total": 4350, "currency": "USD"}))
        .unwrap()
    }

    #[test]
    fn owners_hear_when_someone_else_submits() {
        let found = notice(
            &event("Purchase Invoice", "ada@example.com", "bob@example.com"),
            "Bob Ross",
        )
        .unwrap();
        assert_eq!(found.to, "ada@example.com");
        assert_eq!(found.title, "Bob Ross submitted bill ACC-PINV-2026-00004");
        assert_eq!(found.body, "Mesa Logistics, 4350.00 USD");
        assert_eq!(found.url, "/erp/bills/ACC-PINV-2026-00004");
        assert_eq!(found.kind, Kind::Bill);
        let po = notice(
            &event("Purchase Order", "ada@example.com", "bob@example.com"),
            "Bob",
        )
        .unwrap();
        assert!(
            po.title.starts_with("Bob placed purchase order"),
            "{}",
            po.title
        );
        assert!(
            notice(
                &event("Purchase Invoice", "Ada@example.com", "ada@example.com"),
                "Ada"
            )
            .is_none()
        );
        assert!(
            notice(
                &event("Payment Entry", "ada@example.com", "bob@example.com"),
                "Bob"
            )
            .is_none()
        );
        assert!(
            notice(
                &event("Journal Entry", "ada@example.com", "bob@example.com"),
                "Bob"
            )
            .is_none()
        );
    }

    #[test]
    fn payments_tell_the_owners_of_what_they_settle() {
        let mut paid = event("Payment Entry", "bob@example.com", "bob@example.com");
        paid.name = "ACC-PAY-2026-00002".to_owned();
        let bill = Reference {
            doctype: "Purchase Invoice".to_owned(),
            name: "B1".to_owned(),
        };
        let invoice = Reference {
            doctype: "Sales Invoice".to_owned(),
            name: "I1".to_owned(),
        };
        let own = Reference {
            doctype: "Purchase Invoice".to_owned(),
            name: "B2".to_owned(),
        };
        let odd = Reference {
            doctype: "Journal Entry".to_owned(),
            name: "J1".to_owned(),
        };
        let found = paid_notices(
            &paid,
            "Bob",
            &[
                (bill, "ada@example.com".to_owned()),
                (invoice, "cy@example.com".to_owned()),
                (own, "BOB@example.com".to_owned()),
                (odd, "ada@example.com".to_owned()),
            ],
        );
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].title, "Bob paid bill B1");
        assert_eq!(
            found[0].body,
            "Payment ACC-PAY-2026-00002 to Mesa Logistics"
        );
        assert_eq!(found[1].title, "Bob recorded a payment of invoice I1");
        assert_eq!(found[1].url, "/erp/invoices/I1");
    }
}
