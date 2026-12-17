//! What the ERP operations share: the conversion context, list paging, filters and the draft check.

use std::collections::HashMap;
use std::slice;

use axum::http::StatusCode;
use omz_core::{Actor, AppState, Error, audit};
use serde_json::{Value, json};
use sqlx::Row;

use crate::docs::{self, Context, Kind};
use crate::frappe::ListCall;
use crate::keys::Session;
use crate::model::{ErpError, ErpResult, Items, Paging, text};
use crate::store::Engine;
use crate::{ADMIN, APPROVE, READ, WRITE};

/// The company currency, `USD` until the books say otherwise.
pub(crate) fn currency(engine: &Engine) -> String {
    engine
        .company
        .as_ref()
        .and_then(|company| company.currency.clone())
        .unwrap_or_else(|| "USD".to_owned())
}

/// The context for converting `rows` of `kind`: the names of the people they name and who submitted them.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn context(
    state: &AppState,
    engine: &Engine,
    kind: Kind,
    rows: &[Value],
) -> ErpResult<Context> {
    let pool = state.db()?.pool();
    let mut emails: Vec<String> = rows.iter().flat_map(docs::emails).collect();
    let ids: Vec<String> = rows.iter().map(|row| text(row, "name")).collect();
    let mut submitters = HashMap::new();
    if !ids.is_empty() {
        let found = sqlx::query(
            "SELECT DISTINCT ON (docname) docname, actor_email FROM omz.erp_events \
             WHERE doctype = $1 AND docname = ANY($2) AND actor_email IS NOT NULL \
             ORDER BY docname, received_at DESC",
        )
        .bind(kind.doctype())
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        for row in found {
            let id: String = row.try_get(0)?;
            let email: String = row.try_get(1)?;
            emails.push(email.clone());
            submitters.insert((kind.doctype().to_owned(), id), email);
        }
    }
    Ok(Context {
        currency: currency(engine),
        desk: engine.url.clone(),
        names: names(state, emails).await?,
        submitters,
    })
}

/// The names Omegastar Zero knows for `emails`, by lowercase email.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn names(
    state: &AppState,
    emails: Vec<String>,
) -> ErpResult<HashMap<String, String>> {
    let mut wanted: Vec<String> = emails.iter().map(|e| e.to_ascii_lowercase()).collect();
    wanted.sort();
    wanted.dedup();
    if wanted.is_empty() {
        return Ok(HashMap::new());
    }
    let rows =
        sqlx::query("SELECT lower(email), name FROM omz.people WHERE lower(email) = ANY($1)")
            .bind(&wanted)
            .fetch_all(state.db()?.pool())
            .await?;
    let mut found = HashMap::new();
    for row in rows {
        let email: String = row.try_get(0)?;
        let name: Option<String> = row.try_get(1)?;
        if let Some(name) = name.filter(|n| !n.trim().is_empty()) {
            found.insert(email, name);
        }
    }
    Ok(found)
}

/// One page of a list call.
#[derive(Debug, Clone, Default)]
pub(crate) struct Query {
    pub(crate) filters: Vec<Value>,
    pub(crate) or_filters: Vec<Value>,
}

impl Query {
    pub(crate) fn add(&mut self, field: &str, op: &str, value: Value) {
        self.filters
            .push(Value::Array(vec![json!(field), json!(op), value]));
    }

    /// Matches `q` against each of `fields`.
    pub(crate) fn search(&mut self, q: Option<&String>, fields: &[&str]) {
        if let Some(q) = q.map(|q| q.trim()).filter(|q| !q.is_empty()) {
            let pattern = format!("%{}%", like_escape(q));
            self.or_filters = fields
                .iter()
                .map(|field| json!([field, "like", pattern]))
                .collect();
        }
    }
}

/// `text` with the `LIKE` wildcards taken literally.
pub(crate) fn like_escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Rows of `kind` for one page, plus the offset they start at.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn rows(
    session: &Session,
    (kind, fields): (Kind, &[&str]),
    query: Query,
    order_by: &str,
    paging: &Paging,
) -> ErpResult<(u64, Vec<Value>)> {
    let start = paging.start()?;
    let found = session
        .frappe
        .list(&ListCall {
            doctype: kind.doctype(),
            fields,
            filters: query.filters,
            or_filters: query.or_filters,
            order_by,
            group_by: "",
            start,
            fetch: paging.limit().saturating_add(1),
        })
        .await?;
    Ok((start, found))
}

/// A page of `kind` converted with `convert`.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn page<T, F: Fn(&Context, &Value) -> T>(
    state: &AppState,
    session: &Session,
    (kind, convert): (Kind, F),
    (start, rows): (u64, Vec<Value>),
    paging: &Paging,
) -> ErpResult<Items<T>> {
    let ctx = context(state, &session.engine, kind, &rows).await?;
    Ok(paging.page(start, rows.iter().map(|row| convert(&ctx, row)).collect()))
}

/// The document as one, converted.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn one<T>(
    state: &AppState,
    session: &Session,
    kind: Kind,
    doc: Value,
    convert: impl Fn(&Context, &Value) -> T,
) -> ErpResult<T> {
    let ctx = context(state, &session.engine, kind, slice::from_ref(&doc)).await?;
    Ok(convert(&ctx, &doc))
}

/// A draft, or `409 erp_not_draft`.
pub(crate) fn draft(kind: Kind, doc: &Value) -> ErpResult<()> {
    if doc.get("docstatus").and_then(Value::as_i64).unwrap_or(0) == 0 {
        return Ok(());
    }
    Err(ErpError::Core(Error::Conflict {
        code: "erp_not_draft",
        message: format!(
            "{} {} is no longer a draft; cancel it and amend a copy instead",
            kind.label(),
            text(doc, "name")
        ),
    }))
}

/// A submitted document, or `409 erp_not_submitted`.
pub(crate) fn submitted(kind: Kind, doc: &Value) -> ErpResult<()> {
    if doc.get("docstatus").and_then(Value::as_i64) == Some(1) {
        return Ok(());
    }
    Err(ErpError::Core(Error::Conflict {
        code: "erp_not_submitted",
        message: format!("{} {} is not submitted", kind.label(), text(doc, "name")),
    }))
}

/// The caller needs `permission`; any ERP permission lets them read,
/// and approving counts as writing for approvals, whose actions the ERP's own roles then decide.
pub(crate) fn require(actor: &Actor, permission: &str) -> ErpResult<()> {
    let also: &[&str] = match permission {
        READ => &[WRITE, APPROVE, ADMIN],
        APPROVE => &[ADMIN],
        _other => &[],
    };
    if also.iter().any(|other| actor.can(other)) {
        return Ok(());
    }
    actor.require(permission).map_err(ErpError::Core)
}

/// A draft that may be deleted, or `409 erp_not_draft`: submitted and cancelled documents stay in the books.
pub(crate) fn deletable(kind: Kind, doc: &Value) -> ErpResult<()> {
    let state = match doc.get("docstatus").and_then(Value::as_i64).unwrap_or(0) {
        0 => return Ok(()),
        1 => "submitted; cancel it instead",
        _cancelled => "cancelled and stays in the books",
    };
    Err(ErpError::Core(Error::Conflict {
        code: "erp_not_draft",
        message: format!(
            "only a draft can be deleted; {} {} is {state}",
            kind.label(),
            text(doc, "name")
        ),
    }))
}

/// `409 erp_linked` for a record other records use, with the reason the books gave and how to disable it instead.
pub(crate) fn in_use(kind: Kind, id: &str, error: ErpError) -> ErpError {
    let ErpError::Core(Error::Conflict {
        code: "erp_linked",
        message,
    }) = error
    else {
        return error;
    };
    let hint = match kind {
        Kind::Supplier => "Disable it with erp.suppliers_update and {\"disabled\": true}.",
        Kind::Customer => "Disable it with erp.customers_update and {\"disabled\": true}.",
        Kind::Item => "Disable it with erp.items_update and {\"disabled\": true}.",
        Kind::PurchaseOrder | Kind::Bill | Kind::Invoice | Kind::Payment => {
            "Remove what links to it first."
        }
    };
    ErpError::Core(Error::Domain {
        status: StatusCode::CONFLICT,
        code: "erp_linked",
        message: format!(
            "{} {id} is used by other records, so it cannot be deleted; disable it instead. {message}",
            kind.label()
        ),
        hint,
    })
}

/// Writes `erp.<kind>_<what>` for `id` to the audit log, once the books took the change.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn record(
    state: &AppState,
    actor: &Actor,
    (kind, what): (Kind, &str),
    id: &str,
    data: &Value,
) -> ErpResult<()> {
    audit::record(
        state.db()?.pool(),
        actor,
        &format!("erp.{}_{what}", kind.slug()),
        &format!("erp:{}:{id}", kind.slug()),
        data,
    )
    .await?;
    Ok(())
}

/// Approvals: an approver or anyone who writes; the ERP's roles decide which actions they get.
pub(crate) fn require_approver(actor: &Actor) -> ErpResult<()> {
    if actor.can(WRITE) {
        return Ok(());
    }
    require(actor, APPROVE)
}

/// A document type in a path: one of the slugs, or `404`.
pub(crate) fn kind(slug: &str) -> ErpResult<Kind> {
    Kind::from_slug(slug).ok_or_else(|| {
        ErpError::Core(Error::NotFound {
            what: "ERP document type",
        })
    })
}

#[cfg(test)]
mod tests {
    use omz_core::{Actor, Error};
    use serde_json::json;
    use uuid::Uuid;

    use axum::http::StatusCode;

    use super::{
        Query, currency, deletable, draft, in_use, kind, like_escape, require, require_approver,
        submitted,
    };
    use crate::docs::Kind;
    use crate::model::ErpError;
    use crate::store::{Company, Engine};
    use crate::{ADMIN, APPROVE, READ, WRITE};

    #[test]
    fn the_currency_is_the_company_one() {
        let mut engine = Engine::default();
        assert_eq!(currency(&engine), "USD");
        engine.company = Some(Company {
            name: "X".to_owned(),
            abbr: None,
            currency: Some("EUR".to_owned()),
            country: None,
            timezone: None,
        });
        assert_eq!(currency(&engine), "EUR");
    }

    #[test]
    fn searches_match_every_field_literally() {
        let mut query = Query::default();
        query.search(Some(&"  ".to_owned()), &["name"]);
        assert_eq!(query.or_filters, Vec::<serde_json::Value>::new());
        query.search(Some(&"50%_off".to_owned()), &["name", "supplier_name"]);
        assert_eq!(
            query.or_filters,
            [
                json!(["name", "like", r"%50\%\_off%"]),
                json!(["supplier_name", "like", r"%50\%\_off%"])
            ]
        );
        query.add("docstatus", "=", json!(1));
        assert_eq!(query.filters, [json!(["docstatus", "=", 1])]);
        assert_eq!(like_escape(r"a\b"), r"a\\b");
    }

    #[test]
    fn only_drafts_change_and_only_submitted_documents_post() {
        assert!(draft(Kind::Bill, &json!({"name": "B1", "docstatus": 0})).is_ok());
        assert!(draft(Kind::Bill, &json!({"name": "B1"})).is_ok());
        let Err(ErpError::Core(Error::Conflict { code, message })) =
            draft(Kind::Bill, &json!({"name": "B1", "docstatus": 1}))
        else {
            panic!("a submitted bill changed");
        };
        assert_eq!(code, "erp_not_draft");
        assert!(
            message.starts_with("bill B1 is no longer a draft"),
            "{message}"
        );
        assert!(submitted(Kind::Bill, &json!({"docstatus": 1})).is_ok());
        assert!(submitted(Kind::Bill, &json!({"docstatus": 0})).is_err());
        assert!(submitted(Kind::Bill, &json!({"docstatus": 2})).is_err());
    }

    #[test]
    fn only_drafts_are_deleted() {
        assert!(
            deletable(
                Kind::PurchaseOrder,
                &json!({"name": "PO-1", "docstatus": 0})
            )
            .is_ok()
        );
        assert!(deletable(Kind::PurchaseOrder, &json!({"name": "PO-1"})).is_ok());
        for (docstatus, says) in [
            (
                1,
                "only a draft can be deleted; invoice I-1 is submitted; cancel it instead",
            ),
            (
                2,
                "only a draft can be deleted; invoice I-1 is cancelled and stays in the books",
            ),
        ] {
            let Err(ErpError::Core(Error::Conflict { code, message })) = deletable(
                Kind::Invoice,
                &json!({"name": "I-1", "docstatus": docstatus}),
            ) else {
                panic!("a posted invoice was deletable");
            };
            assert_eq!(code, "erp_not_draft");
            assert_eq!(message, says);
        }
    }

    #[test]
    fn parties_in_use_say_to_disable_them() {
        let linked = || {
            ErpError::Core(Error::Conflict {
                code: "erp_linked",
                message: "Linked with PO-1".to_owned(),
            })
        };
        for (kind, op) in [
            (Kind::Supplier, "erp.suppliers_update"),
            (Kind::Customer, "erp.customers_update"),
            (Kind::Item, "erp.items_update"),
        ] {
            let ErpError::Core(error) = in_use(kind, "Acme", linked()) else {
                panic!("not a conflict");
            };
            assert_eq!(error.status(), StatusCode::CONFLICT);
            assert_eq!(
                error.to_string(),
                format!(
                    "{} Acme is used by other records, so it cannot be deleted; disable it instead. Linked with PO-1",
                    kind.label()
                )
            );
            let body = error.body().error;
            assert_eq!(body.code, "erp_linked");
            assert!(body.hint.contains(op), "{}", body.hint);
        }
        let ErpError::Core(draft) = in_use(Kind::Bill, "B-1", linked()) else {
            panic!("not a conflict");
        };
        assert_eq!(draft.body().error.hint, "Remove what links to it first.");
        let other = in_use(
            Kind::Item,
            "X",
            ErpError::Core(Error::NotFound { what: "ERP record" }),
        );
        assert!(matches!(other, ErpError::Core(Error::NotFound { .. })));
    }

    #[test]
    fn any_erp_permission_reads_and_writers_or_approvers_act() {
        let actor = |roles: &[&str]| Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".to_owned(),
            roles: roles.iter().map(|r| (*r).to_owned()).collect(),
        };
        for roles in [
            &["erp:read"][..],
            &["erp:write"],
            &["erp:approve"],
            &["erp:admin"],
            &["admin"],
        ] {
            assert!(require(&actor(roles), READ).is_ok(), "{roles:?}");
        }
        assert!(require(&actor(&["chat:read"]), READ).is_err());
        assert!(require(&actor(&["erp:read"]), WRITE).is_err());
        assert!(require(&actor(&["erp:approve"]), WRITE).is_err());
        assert!(require(&actor(&["erp:admin"]), APPROVE).is_ok());
        assert!(require(&actor(&["erp:write"]), ADMIN).is_err());
        assert!(require_approver(&actor(&["erp:write"])).is_ok());
        assert!(require_approver(&actor(&["erp:approve"])).is_ok());
        assert!(require_approver(&actor(&["erp:read"])).is_err());
        assert!(matches!(
            require(&Actor::Anonymous, READ),
            Err(ErpError::Core(Error::Unauthorized))
        ));
    }

    #[test]
    fn path_types_are_the_slugs() {
        assert_eq!(kind("purchase_order").ok(), Some(Kind::PurchaseOrder));
        assert!(kind("Purchase Order").is_err());
    }
}
