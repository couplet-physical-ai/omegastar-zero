//! What the ERP is and what the caller may do in it, search across the books,
//! and a document's comments and files.

use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use omz_core::{Actor, AppState, Error};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::api::{self, Query as Filters};
use crate::docs::{Context, KINDS, Kind, Person, time};
use crate::keys::with_session;
use crate::model::{ErpError, ErpResult, Items, Paging, optional, text};
use crate::store::{self, Engine, Phase};
use crate::{ADMIN, APPROVE, READ, WRITE};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/erp/info", get(info))
        .route("/api/v1/erp/search", get(search))
        .route(
            "/api/v1/erp/{doctype}/{id}/comments",
            get(comments_list).post(comments_create),
        )
        .route(
            "/api/v1/erp/{doctype}/{id}/comments/{comment}",
            delete(comments_delete),
        )
        .route("/api/v1/erp/{doctype}/{id}/files", get(files_list))
}

#[derive(OpenApi)]
#[openapi(paths(
    info,
    search,
    comments_list,
    comments_create,
    comments_delete,
    files_list
))]
pub(crate) struct InfoApi;

/// What the caller's ERP roles allow, so the app shows only the actions that will work: `purchase`,
/// `accounts`, `approve` and `admin`, each true or false.
pub(crate) type Can = BTreeMap<String, bool>;

/// The ERP and the caller.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Info {
    /// False while the ERP is installed but not ready; `status` and `detail` say why.
    pub(crate) configured: bool,
    /// `ready`, `installing` or `error`.
    pub(crate) status: String,
    pub(crate) detail: Option<String>,
    pub(crate) company: Option<String>,
    pub(crate) currency: Option<String>,
    /// The ERP's own web interface, for rare admin work.
    pub(crate) desk_url: Option<String>,
    pub(crate) user: Option<Person>,
    /// The caller's roles in the ERP.
    pub(crate) roles: Vec<String>,
    /// The caller's `erp:*` permissions in Omegastar Zero.
    pub(crate) permissions: Vec<String>,
    #[schema(value_type = Object)]
    pub(crate) can: Can,
    /// How many documents of each type the caller can see.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub(crate) counts: Option<Value>,
}

/// Whether the caller holds `erp:admin` in Omegastar Zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OmzAdmin {
    Yes,
    No,
}

impl OmzAdmin {
    fn of(actor: &Actor) -> Self {
        if actor.can(ADMIN) {
            Self::Yes
        } else {
            Self::No
        }
    }
}

/// What `roles` in the ERP allow, plus `erp:admin` in Omegastar Zero.
pub(crate) fn can(roles: &[String], omz_admin: OmzAdmin) -> Can {
    let admin = omz_admin == OmzAdmin::Yes;
    let has = |wanted: &[&str]| roles.iter().any(|role| wanted.contains(&role.as_str()));
    BTreeMap::from([
        (
            "purchase".to_owned(),
            has(&["Purchase User", "Purchase Manager"]),
        ),
        (
            "accounts".to_owned(),
            has(&["Accounts User", "Accounts Manager"]),
        ),
        (
            "approve".to_owned(),
            has(&["Purchase Manager", "Accounts Manager", "Sales Manager"]),
        ),
        ("admin".to_owned(), admin || has(&["System Manager"])),
    ])
}

fn permissions(actor: &Actor) -> Vec<String> {
    [READ, WRITE, APPROVE, ADMIN]
        .into_iter()
        .filter(|permission| actor.can(permission))
        .map(str::to_owned)
        .collect()
}

/// The answer while the ERP is not ready, or `None` once it is.
pub(crate) fn not_ready(engine: &Engine, actor: &Actor) -> ErpResult<Option<Info>> {
    let (status, detail) = match engine.phase {
        Phase::Absent => {
            return Err(ErpError::Core(Error::Domain {
                status: StatusCode::NOT_FOUND,
                code: "erp_not_installed",
                message: "the ERP is not installed".to_owned(),
                hint: "An admin installs it with erp.admin_install (omzero erp admin-install).",
            }));
        }
        Phase::Installing => ("installing", engine.step.clone()),
        Phase::Failed => ("error", engine.error.clone()),
        Phase::Installed if !engine.enabled => (
            "error",
            Some("An admin turned the ERP off; erp.admin_enable turns it on again.".to_owned()),
        ),
        Phase::Installed => return Ok(None),
    };
    Ok(Some(Info {
        configured: false,
        status: status.to_owned(),
        detail,
        company: engine.company.as_ref().map(|c| c.name.clone()),
        currency: Some(api::currency(engine)),
        desk_url: None,
        user: None,
        roles: Vec::new(),
        permissions: permissions(actor),
        can: can(&[], OmzAdmin::of(actor)),
        counts: None,
    }))
}

/// The ready answer from what the bridge reports.
pub(crate) fn ready(
    engine: &Engine,
    actor: &Actor,
    found: &Value,
    email: &str,
    name: Option<String>,
) -> Info {
    let roles: Vec<String> = found
        .get("roles")
        .and_then(Value::as_array)
        .map_or_default(|r| {
            r.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
    Info {
        configured: true,
        status: "ready".to_owned(),
        detail: None,
        company: optional(found, "company")
            .or_else(|| engine.company.as_ref().map(|c| c.name.clone())),
        currency: optional(found, "currency").or_else(|| Some(api::currency(engine))),
        desk_url: engine.url.clone(),
        user: Some(Person {
            email: email.to_owned(),
            name: name
                .or_else(|| optional(found, "full_name"))
                .unwrap_or_else(|| email.to_owned()),
        }),
        can: can(&roles, OmzAdmin::of(actor)),
        roles,
        permissions: permissions(actor),
        counts: found.get("counts").filter(|c| c.is_object()).cloned(),
    }
}

#[utoipa::path(get, path = "/api/v1/erp/info", operation_id = "erp.info", tag = "erp",
    summary = "Describe the ERP and what the caller may do in it",
    responses((status = 200, description = "The ERP and the caller", body = Info), (status = 404, description = "erp_not_installed")))]
async fn info(State(state): State<AppState>, actor: Actor) -> ErpResult<Json<Info>> {
    api::require(&actor, READ)?;
    let engine = store::load(&state).await?;
    if let Some(waiting) = not_ready(&engine, &actor)? {
        return Ok(Json(waiting));
    }
    with_session(&state, &actor, |session| {
        let (state, actor) = (state.clone(), actor.clone());
        async move {
            let found = session
                .frappe
                .call("omz_bridge.api.info", &json!({}))
                .await?;
            let email = match &actor {
                Actor::User { email, .. } => email.clone(),
                Actor::ApiKey { .. } | Actor::Anonymous | Actor::Setup | Actor::LocalRoot => {
                    session.user.clone()
                }
            };
            let known = api::names(&state, vec![email.clone()]).await?;
            let name = known.get(&email.to_ascii_lowercase()).cloned();
            Ok(ready(&session.engine, &actor, &found, &email, name))
        }
    })
    .await
    .map(Json)
}

/// A search across the books.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct SearchQuery {
    /// Matches ids and names.
    q: String,
    /// Comma-separated document types, such as `bill,supplier`; every type when absent.
    types: Option<String>,
    /// At most this many hits of each type; 10 when absent, at most 50.
    limit: Option<u32>,
}

/// One search hit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Hit {
    pub(crate) doctype: String,
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) status: Option<String>,
    /// The app page that opens it.
    pub(crate) url: String,
    pub(crate) desk_url: String,
}

/// The field each type's name is in.
pub(crate) fn title_field(kind: Kind) -> &'static str {
    match kind {
        Kind::PurchaseOrder | Kind::Bill | Kind::Supplier => "supplier_name",
        Kind::Invoice | Kind::Customer => "customer_name",
        Kind::Payment => "party_name",
        Kind::Item => "item_name",
    }
}

/// The types a search covers.
pub(crate) fn search_types(types: Option<&str>) -> ErpResult<Vec<Kind>> {
    let Some(types) = types.map(str::trim).filter(|t| !t.is_empty()) else {
        return Ok(KINDS.to_vec());
    };
    types
        .split(',')
        .map(|slug| {
            Kind::from_slug(slug.trim()).ok_or_else(|| {
                ErpError::field("types", &format!("{} is not a document type", slug.trim()))
            })
        })
        .collect()
}

pub(crate) fn hit(ctx: &Context, kind: Kind, row: &Value) -> Hit {
    let id = text(row, "name");
    Hit {
        doctype: kind.slug().to_owned(),
        title: optional(row, title_field(kind)).unwrap_or_else(|| id.clone()),
        status: optional(row, "status"),
        url: kind.app_path(&id),
        desk_url: ctx.desk_url(kind, &id),
        id,
    }
}

#[utoipa::path(get, path = "/api/v1/erp/search", operation_id = "erp.search", tag = "erp",
    summary = "Find documents, suppliers, customers and items by id or name",
    params(SearchQuery),
    responses((status = 200, description = "The hits, grouped by type", body = Items<Hit>)))]
async fn search(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<SearchQuery>,
) -> ErpResult<Json<Items<Hit>>> {
    api::require(&actor, READ)?;
    if query.q.trim().is_empty() {
        return Err(ErpError::field("q", "is required"));
    }
    let kinds = search_types(query.types.as_deref())?;
    let limit = query.limit.unwrap_or(10).clamp(1, 50);
    with_session(&state, &actor, |session| {
        let (state, kinds, q) = (state.clone(), kinds.clone(), query.q.clone());
        async move {
            let mut found = Vec::new();
            for kind in kinds {
                let mut filters = Filters::default();
                filters.search(Some(&q), &["name", title_field(kind)]);
                let with_status = !matches!(kind, Kind::Supplier | Kind::Customer | Kind::Item);
                let mut fields = vec!["name", title_field(kind)];
                if with_status {
                    fields.push("status");
                }
                let paging = Paging {
                    limit: Some(limit),
                    cursor: None,
                };
                let rows =
                    match api::rows(&session, (kind, &fields), filters, "modified desc", &paging)
                        .await
                    {
                        Ok((_, rows)) => rows,
                        Err(ErpError::Core(Error::Forbidden { .. })) => continue,
                        Err(other) => return Err(other),
                    };
                let ctx = api::context(&state, &session.engine, kind, &[]).await?;
                found.extend(
                    rows.iter()
                        .take(usize::try_from(limit).unwrap_or(10))
                        .map(|row| hit(&ctx, kind, row)),
                );
            }
            Ok(Items {
                items: found,
                next_cursor: None,
            })
        }
    })
    .await
    .map(Json)
}

/// A comment on a document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Comment {
    pub(crate) id: String,
    /// The comment as the ERP keeps it, which may hold simple HTML.
    pub(crate) body: String,
    pub(crate) author: Person,
    pub(crate) created_at: String,
}

pub(crate) fn comment(ctx: &Context, row: &Value) -> Comment {
    let email = optional(row, "comment_email").unwrap_or_else(|| text(row, "comment_by"));
    let mut author = ctx.person(&email);
    if author.name == email
        && let Some(by) = optional(row, "comment_by")
    {
        author.name = by;
    }
    Comment {
        id: text(row, "name"),
        body: text(row, "content"),
        author,
        created_at: time(&text(row, "creation")),
    }
}

#[cfg_attr(test, mutants::skip)]
async fn with_rows<T>(
    state: &AppState,
    actor: &Actor,
    (doctype, id): (&str, &str),
    method: &'static str,
    convert: fn(&Context, &Value) -> T,
) -> ErpResult<Items<T>> {
    api::require(actor, READ)?;
    let kind = api::kind(doctype)?;
    with_session(state, actor, |session| {
        let (state, id) = (state.clone(), id.to_owned());
        async move {
            let found = session
                .frappe
                .call(method, &json!({"doctype": kind.doctype(), "name": id}))
                .await?;
            let rows: Vec<Value> = found.as_array().cloned().unwrap_or_default();
            let mut ctx = api::context(&state, &session.engine, kind, &[]).await?;
            let emails: Vec<String> = rows.iter().map(|row| text(row, "comment_email")).collect();
            ctx.names.extend(api::names(&state, emails).await?);
            Ok(Items {
                items: rows.iter().map(|row| convert(&ctx, row)).collect(),
                next_cursor: None,
            })
        }
    })
    .await
}

#[utoipa::path(get, path = "/api/v1/erp/{doctype}/{id}/comments", operation_id = "erp.comments_list", tag = "erp",
    summary = "List the comments on a document, newest first",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id")),
    responses((status = 200, description = "The comments", body = Items<Comment>)))]
async fn comments_list(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id)): Path<(String, String)>,
) -> ErpResult<Json<Items<Comment>>> {
    with_rows(
        &state,
        &actor,
        (&doctype, &id),
        "omz_bridge.api.comments",
        comment,
    )
    .await
    .map(Json)
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CommentWrite {
    body: String,
}

#[utoipa::path(post, path = "/api/v1/erp/{doctype}/{id}/comments", operation_id = "erp.comments_create", tag = "erp",
    summary = "Comment on a document",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id")),
    request_body = CommentWrite,
    responses((status = 200, description = "The comment", body = Comment)))]
async fn comments_create(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id)): Path<(String, String)>,
    Json(body): Json<CommentWrite>,
) -> ErpResult<Json<Comment>> {
    api::require(&actor, WRITE)?;
    let kind = api::kind(&doctype)?;
    if body.body.trim().is_empty() {
        return Err(ErpError::field("body", "is required"));
    }
    with_session(&state, &actor, |session| {
        let (state, id, content) = (state.clone(), id.clone(), body.body.trim().to_owned());
        async move {
            let row = session
                .frappe
                .call(
                    "omz_bridge.api.comment",
                    &json!({"doctype": kind.doctype(), "name": id, "content": content}),
                )
                .await?;
            let mut ctx = api::context(&state, &session.engine, kind, &[]).await?;
            ctx.names
                .extend(api::names(&state, vec![text(&row, "comment_email")]).await?);
            Ok(comment(&ctx, &row))
        }
    })
    .await
    .map(Json)
}

/// Whose comments the caller may delete: their own, or anyone's as an ERP admin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reach {
    Own,
    Any,
}

/// Only its author or an ERP admin deletes a comment.
fn may_delete(row: &Value, user: &str, reach: Reach) -> ErpResult<()> {
    let author = optional(row, "comment_email").unwrap_or_default();
    if reach == Reach::Any || author.trim().eq_ignore_ascii_case(user.trim()) {
        return Ok(());
    }
    Err(ErpError::Core(Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "forbidden",
        message: "only its author or an ERP admin can delete this comment".to_owned(),
        hint: "Ask the author, or someone with erp:admin.",
    }))
}

#[utoipa::path(delete, path = "/api/v1/erp/{doctype}/{id}/comments/{comment}", operation_id = "erp.comments_delete", tag = "erp",
    summary = "Delete a comment on a document: your own, or anyone's as an ERP admin",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id"), ("comment" = String, Path, description = "The comment's id")),
    responses((status = 204, description = "Deleted"), (status = 403, description = "Someone else's comment, and the caller has no erp:admin"),
        (status = 404, description = "No such comment on the document")))]
async fn comments_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id, comment)): Path<(String, String, String)>,
) -> ErpResult<StatusCode> {
    let reach = if actor.can(ADMIN) {
        Reach::Any
    } else {
        api::require(&actor, WRITE)?;
        Reach::Own
    };
    let kind = api::kind(&doctype)?;
    with_session(&state, &actor, |session| {
        let (id, comment) = (id.clone(), comment.clone());
        async move {
            let found = session
                .frappe
                .call(
                    "omz_bridge.api.comments",
                    &json!({"doctype": kind.doctype(), "name": id}),
                )
                .await?;
            let row = found
                .as_array()
                .and_then(|rows| rows.iter().find(|row| text(row, "name") == comment))
                .ok_or(ErpError::Core(Error::NotFound { what: "comment" }))?;
            may_delete(row, &session.user, reach)?;
            session.frappe.delete("Comment", &comment).await
        }
    })
    .await?;
    api::record(
        &state,
        &actor,
        (kind, "comment_deleted"),
        &id,
        &json!({"comment": comment}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A file attached to a document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct File {
    pub(crate) id: String,
    pub(crate) name: String,
    /// Where the ERP serves it; a private file needs an ERP sign-in.
    pub(crate) url: String,
    pub(crate) size: u64,
    pub(crate) private: bool,
    pub(crate) created_at: String,
}

pub(crate) fn file(ctx: &Context, row: &Value) -> File {
    let path = text(row, "file_url");
    let url = match ctx.desk.as_deref() {
        Some(base) if path.starts_with('/') => format!("{}{path}", base.trim_end_matches('/')),
        Some(_) | None => path,
    };
    File {
        id: text(row, "name"),
        name: text(row, "file_name"),
        url,
        size: row.get("file_size").and_then(Value::as_u64).unwrap_or(0),
        private: row.get("is_private").and_then(Value::as_i64).unwrap_or(0) != 0,
        created_at: time(&text(row, "creation")),
    }
}

#[utoipa::path(get, path = "/api/v1/erp/{doctype}/{id}/files", operation_id = "erp.files_list", tag = "erp",
    summary = "List the files attached to a document, newest first",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id")),
    responses((status = 200, description = "The files", body = Items<File>)))]
async fn files_list(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id)): Path<(String, String)>,
) -> ErpResult<Json<Items<File>>> {
    with_rows(
        &state,
        &actor,
        (&doctype, &id),
        "omz_bridge.api.files",
        file,
    )
    .await
    .map(Json)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use omz_core::Actor;
    use serde_json::json;
    use uuid::Uuid;

    use axum::http::StatusCode;

    use super::{
        OmzAdmin, Reach, can, comment, file, hit, may_delete, not_ready, ready, search_types,
    };
    use crate::docs::{Context, Kind};
    use crate::model::ErpError;
    use crate::store::{Engine, Phase};

    fn actor(roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "ada@example.com".to_owned(),
            roles: roles.iter().map(|r| (*r).to_owned()).collect(),
        }
    }

    fn ctx() -> Context {
        Context {
            currency: "USD".to_owned(),
            desk: Some("https://erp.example.com".to_owned()),
            names: HashMap::from([("ada@example.com".to_owned(), "Ada Lovelace".to_owned())]),
            submitters: HashMap::new(),
        }
    }

    #[test]
    fn erp_roles_decide_what_the_app_offers() {
        let roles = |r: &[&str]| r.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert!(can(&roles(&["Purchase User", "OMZ Reader"]), OmzAdmin::No)["purchase"]);
        let clerk = can(&roles(&["Accounts User"]), OmzAdmin::No);
        assert!(clerk["accounts"] && !clerk["purchase"] && !clerk["approve"] && !clerk["admin"]);
        assert!(can(&roles(&["Accounts Manager"]), OmzAdmin::No)["approve"]);
        assert!(can(&roles(&["Sales Manager"]), OmzAdmin::No)["approve"]);
        assert!(can(&roles(&["System Manager"]), OmzAdmin::No)["admin"]);
        assert!(can(&[], OmzAdmin::Yes)["admin"]);
    }

    #[test]
    fn info_says_why_the_erp_is_not_ready() {
        let mut engine = Engine::default();
        assert!(matches!(
            not_ready(&engine, &actor(&["erp:read"])),
            Err(ErpError::Core(_))
        ));
        engine.phase = Phase::Installing;
        engine.step = Some("creating the books".to_owned());
        let waiting = not_ready(&engine, &actor(&["erp:read"])).unwrap().unwrap();
        assert!(!waiting.configured);
        assert_eq!(waiting.status, "installing");
        assert_eq!(waiting.detail.as_deref(), Some("creating the books"));
        assert_eq!(waiting.permissions, ["erp:read"]);
        engine.phase = Phase::Failed;
        engine.error = Some("boom".to_owned());
        let failed = not_ready(&engine, &actor(&["admin"])).unwrap().unwrap();
        assert_eq!(
            (failed.status.as_str(), failed.detail.as_deref()),
            ("error", Some("boom"))
        );
        assert!(failed.can["admin"]);
        engine.phase = Phase::Installed;
        let off = not_ready(&engine, &actor(&["erp:read"])).unwrap().unwrap();
        assert!(off.detail.unwrap().contains("turned the ERP off"));
        engine.enabled = true;
        assert!(not_ready(&engine, &actor(&["erp:read"])).unwrap().is_none());
    }

    #[test]
    fn ready_info_comes_from_the_bridge() {
        let engine = Engine {
            url: Some("https://erp.example.com".to_owned()),
            ..Engine::default()
        };
        let found = json!({"user": "ada@example.com", "full_name": "Ada L", "roles": ["Accounts User", "Purchase User", 4],
            "company": "Example Works", "currency": "USD", "counts": {"bills": 4}});
        let info = ready(
            &engine,
            &actor(&["erp:write", "erp:read"]),
            &found,
            "ada@example.com",
            Some("Ada Lovelace".to_owned()),
        );
        assert!(info.configured);
        assert_eq!(info.status, "ready");
        assert_eq!(info.company.as_deref(), Some("Example Works"));
        assert_eq!(info.desk_url.as_deref(), Some("https://erp.example.com"));
        assert_eq!(
            info.user.as_ref().map(|u| u.name.as_str()),
            Some("Ada Lovelace")
        );
        assert_eq!(info.roles, ["Accounts User", "Purchase User"]);
        assert_eq!(info.permissions, ["erp:read", "erp:write"]);
        assert!(info.can["purchase"] && info.can["accounts"] && !info.can["approve"]);
        assert_eq!(info.counts, Some(json!({"bills": 4})));
        let bare = ready(
            &engine,
            &actor(&["erp:read"]),
            &json!({"full_name": "Ada L"}),
            "ada@example.com",
            None,
        );
        assert_eq!(bare.user.map(|u| u.name), Some("Ada L".to_owned()));
        assert_eq!(bare.currency.as_deref(), Some("USD"));
        assert!(bare.counts.is_none());
    }

    #[test]
    fn searches_cover_the_named_types() {
        assert_eq!(search_types(None).unwrap().len(), 7);
        assert_eq!(
            search_types(Some(" bill, supplier ")).unwrap(),
            [Kind::Bill, Kind::Supplier]
        );
        assert!(search_types(Some("bill,ledger")).is_err());
        let found = hit(
            &ctx(),
            Kind::Bill,
            &json!({"name": "B1", "supplier_name": "Mesa", "status": "Unpaid"}),
        );
        assert_eq!(found.title, "Mesa");
        assert_eq!(found.url, "/erp/bills/B1");
        assert_eq!(
            found.desk_url,
            "https://erp.example.com/app/purchase-invoice/B1"
        );
        assert_eq!(hit(&ctx(), Kind::Item, &json!({"name": "X"})).title, "X");
    }

    #[test]
    fn only_authors_and_admins_delete_comments() {
        let row = json!({"name": "c1", "comment_email": "Ada@Example.com"});
        assert!(may_delete(&row, "ada@example.com", Reach::Own).is_ok());
        assert!(may_delete(&row, "bo@example.com", Reach::Any).is_ok());
        let Err(ErpError::Core(error)) = may_delete(&row, "bo@example.com", Reach::Own) else {
            panic!("someone else deleted Ada's comment");
        };
        assert_eq!(error.status(), StatusCode::FORBIDDEN);
        assert_eq!(error.body().error.code, "forbidden");
        assert!(may_delete(&json!({"name": "c2"}), "bo@example.com", Reach::Own).is_err());
    }

    #[test]
    fn comments_and_files_read_back() {
        let found = comment(
            &ctx(),
            &json!({"name": "c1", "content": "<p>ok</p>", "comment_email": "ada@example.com",
            "comment_by": "Ada", "creation": "2026-12-16 09:30:00"}),
        );
        assert_eq!(found.author.name, "Ada Lovelace");
        assert_eq!(found.created_at, "2026-12-16T09:30:00Z");
        let stranger = comment(
            &ctx(),
            &json!({"comment_email": "x@example.com", "comment_by": "Xavier"}),
        );
        assert_eq!(stranger.author.name, "Xavier");
        let attached = file(
            &ctx(),
            &json!({"name": "f1", "file_name": "quote.pdf", "file_url": "/private/files/quote.pdf",
            "file_size": 2048, "is_private": 1, "creation": "2026-12-16 09:30:00"}),
        );
        assert_eq!(
            attached.url,
            "https://erp.example.com/private/files/quote.pdf"
        );
        assert!(attached.private);
        assert_eq!(attached.size, 2048);
        let public = file(&Context::default(), &json!({"file_url": "/files/a.png"}));
        assert_eq!(public.url, "/files/a.png");
        assert!(!public.private);
    }
}
