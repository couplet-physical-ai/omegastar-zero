//! Documents out for signature: upload, recipients, fields, sending, links, reminders, voiding and the audit trail.

use std::collections::{BTreeMap, BTreeSet};

use axum::extract::{Multipart, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use omz_core::{Actor, AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::api::{Caller, List, Need, Paging, UploadForm, caller, read_upload};
use crate::engine::has_smtp;
use crate::files;
use crate::live::{self, Change};
use crate::model::audit as audit_entry;
use crate::model::{
    AuditEntry, Distribution, Document, DocumentStatus, DocumentSummary, FieldInput, Items,
    RecipientInput, RecipientStatus, Role, SigningOrder, check_recipients, document, engine_field,
    engine_recipients, id_text, invalid, set_key, summary,
};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sign/documents", get(list).post(create))
        .route(
            "/api/v1/sign/documents/{id}",
            get(show).patch(update).delete(delete),
        )
        .route(
            "/api/v1/sign/documents/{id}/recipients",
            put(set_recipients),
        )
        .route("/api/v1/sign/documents/{id}/fields", put(set_fields))
        .route("/api/v1/sign/documents/{id}/send", post(send))
        .route("/api/v1/sign/documents/{id}/links", get(links))
        .route("/api/v1/sign/documents/{id}/remind", post(remind))
        .route("/api/v1/sign/documents/{id}/void", post(void))
        .route("/api/v1/sign/documents/{id}/audit", get(audit))
}

#[derive(OpenApi)]
#[openapi(paths(
    list,
    create,
    show,
    update,
    delete,
    set_recipients,
    set_fields,
    send,
    links,
    remind,
    void,
    audit
))]
pub(crate) struct DocumentsApi;

/// The engine's numeric id for the contract's `id`.
pub(crate) fn number(id: &str) -> Result<i64> {
    id.parse::<i64>()
        .ok()
        .filter(|n| *n > 0)
        .ok_or(Error::NotFound { what: "document" })
}

/// The engine's document `id`, as the caller sees it.
pub(crate) async fn fetch(caller: &Caller, id: i64) -> Result<Value> {
    caller.engine.get(&format!("/document/{id}"), &[]).await
}

/// The whole document, with what OMZ keeps beside it.
pub(crate) async fn whole(app: &AppState, caller: &Caller, id: i64) -> Result<Document> {
    let value = fetch(caller, id).await?;
    let mut doc = document(&value, caller.me(), caller.public_url.as_deref());
    doc.stored = files::stored(app, id).await?;
    doc.shares = files::shares(app, id).await?;
    Ok(doc)
}

fn status_of(value: &Value) -> DocumentStatus {
    DocumentStatus::of(
        value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
}

fn not_draft() -> Error {
    Error::Conflict {
        code: "sign_not_draft",
        message: "the document was sent; only a draft changes. Void it and send a new one."
            .to_owned(),
    }
}

fn require_draft(value: &Value) -> Result<()> {
    if status_of(value) == DocumentStatus::Draft {
        Ok(())
    } else {
        Err(not_draft())
    }
}

/// `status`, `q`, `limit` and `cursor`.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct ListQuery {
    /// `draft`, `pending`, `completed`, `declined` or `voided`.
    pub(crate) status: Option<DocumentStatus>,
    /// Words in the title.
    pub(crate) q: Option<String>,
    /// 1 to 100, default 50.
    pub(crate) limit: Option<u32>,
    /// The `next_cursor` of the page before.
    pub(crate) cursor: Option<String>,
}

impl ListQuery {
    fn paging(&self) -> Paging {
        Paging {
            limit: self.limit,
            cursor: self.cursor.clone(),
            q: self.q.clone(),
        }
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/documents",
    operation_id = "sign.documents_list",
    tag = "sign",
    summary = "List your documents out for signature",
    description = "Lists the documents you sent or drafted, newest first, each with its status and every recipient's status. \
                   Filter with status (draft, pending, completed, declined, voided) and q (words in the title); page with limit and cursor.",
    params(ListQuery),
    responses((status = 200, description = "A page of documents", body = Items<DocumentSummary>))
)]
async fn list(
    State(app): State<AppState>,
    actor: Actor,
    Query(query): Query<ListQuery>,
) -> Result<Json<Items<DocumentSummary>>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let paging = query.paging();
    let mut params = vec![
        ("page", paging.page().to_string()),
        ("perPage", paging.per_page().to_string()),
        ("orderByColumn", "createdAt".to_owned()),
        ("orderByDirection", "desc".to_owned()),
    ];
    if let Some(status) = query.status {
        params.push(("status", status.engine().to_owned()));
    }
    if let Some(q) = paging.q.as_deref().filter(|q| !q.trim().is_empty()) {
        params.push(("query", q.trim().to_owned()));
    }
    let page: Value = caller.engine.get("/document", &params).await?;
    let items = page
        .get("data")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |docs| {
            docs.iter().map(|doc| summary(doc, caller.me())).collect()
        });
    let total = page.get("totalPages").and_then(Value::as_u64).unwrap_or(1);
    Ok(Json(Items {
        items,
        next_cursor: paging.next(total),
    }))
}

/// How many of the caller's documents have each status.
pub(crate) async fn counts(caller: &Caller) -> Result<BTreeMap<&'static str, u64>> {
    let mut counts = BTreeMap::new();
    for status in DocumentStatus::ALL {
        let page: Value = caller
            .engine
            .get(
                "/document",
                &[
                    ("perPage", "1".to_owned()),
                    ("status", status.engine().to_owned()),
                ],
            )
            .await?;
        let name = match status {
            DocumentStatus::Draft => "draft",
            DocumentStatus::Pending => "pending",
            DocumentStatus::Completed => "completed",
            DocumentStatus::Declined => "declined",
            DocumentStatus::Voided => "voided",
        };
        counts.insert(name, page.get("count").and_then(Value::as_u64).unwrap_or(0));
    }
    Ok(counts)
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/documents",
    operation_id = "sign.documents_create",
    tag = "sign",
    summary = "Upload a PDF as a new draft",
    description = "Uploads a PDF (multipart field file, at most 20 MiB; optional title) as a new draft document. \
                   Then add recipients (sign.recipients_set), place fields (sign.fields_set) and send it (sign.documents_send).",
    request_body(content = UploadForm, content_type = "multipart/form-data"),
    responses((status = 201, description = "The new draft", body = Document))
)]
async fn create(
    State(app): State<AppState>,
    actor: Actor,
    form: Multipart,
) -> Result<(StatusCode, Json<Document>)> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let upload = read_upload(form).await?;
    let payload = json!({
        "title": upload.title,
        "meta": {"distributionMethod": "NONE", "signingOrder": "PARALLEL"},
    });
    let created: Value = caller
        .engine
        .upload("/document/create", &payload, &upload.file_name, upload.pdf)
        .await?;
    let id = number(&id_text(&created, "id"))?;
    let doc = whole(&app, &caller, id).await?;
    live::publish(Change::new("document.created", id, &caller));
    Ok((StatusCode::CREATED, Json(doc)))
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/documents/{id}",
    operation_id = "sign.documents_get",
    tag = "sign",
    summary = "Show a document with its recipients and fields",
    description = "Shows one of your documents: status, each recipient with role, signing order, status and their own signing link \
                   (once sent), every field, the signed copies OMZ keeps once it completes, and its share links.",
    params(("id" = String, Path, description = "Document id")),
    responses((status = 200, description = "The document", body = Document))
)]
async fn show(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<Document>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    Ok(Json(whole(&app, &caller, number(&id)?).await?))
}

/// What `sign.documents_update` changes.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateBody {
    pub(crate) title: Option<String>,
    /// The email subject, for distribution email.
    pub(crate) subject: Option<String>,
    pub(crate) message: Option<String>,
    pub(crate) signing_order: Option<SigningOrder>,
    pub(crate) distribution: Option<Distribution>,
    /// Where recipients land after signing.
    pub(crate) redirect_url: Option<String>,
    /// Email reminders every this many days to recipients who have not signed; 0 turns them off.
    pub(crate) remind_every_days: Option<u32>,
}

/// The engine's `meta` for `body`.
pub(crate) fn meta(body: &UpdateBody) -> Result<Value> {
    let mut meta = json!({});
    if let Some(subject) = &body.subject {
        set_key(&mut meta, "subject", json!(subject));
    }
    if let Some(message) = &body.message {
        set_key(&mut meta, "message", json!(message));
    }
    if let Some(order) = body.signing_order {
        set_key(&mut meta, "signingOrder", json!(order.engine()));
    }
    if let Some(distribution) = body.distribution {
        set_key(
            &mut meta,
            "distributionMethod",
            json!(distribution.engine()),
        );
    }
    if let Some(url) = &body.redirect_url {
        let fine = url.is_empty() || url.starts_with("https://") || url.starts_with("http://");
        if !fine {
            return Err(invalid("redirect_url", "is an http(s) address"));
        }
        set_key(&mut meta, "redirectUrl", json!(url));
    }
    if let Some(days) = body.remind_every_days {
        set_key(
            &mut meta,
            "reminderSettings",
            if days == 0 {
                json!({"sendAfter": {"disabled": true}, "repeatEvery": {"disabled": true}})
            } else {
                json!({"sendAfter": {"unit": "day", "amount": days}, "repeatEvery": {"unit": "day", "amount": days}})
            },
        );
    }
    Ok(meta)
}

#[utoipa::path(
    patch,
    path = "/api/v1/sign/documents/{id}",
    operation_id = "sign.documents_update",
    tag = "sign",
    summary = "Change a draft's title and settings",
    description = "Changes a draft's title, email subject and message, signing order (parallel or sequential), distribution \
                   (link: you share each signing link yourself; email), redirect_url after signing and email reminders. Drafts only.",
    params(("id" = String, Path, description = "Document id")),
    request_body = UpdateBody,
    responses((status = 200, description = "The document", body = Document))
)]
async fn update(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<UpdateBody>,
) -> Result<Json<Document>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    require_draft(&fetch(&caller, id).await?)?;
    let mut request = json!({"documentId": id, "meta": meta(&body)?});
    if let Some(title) = &body.title {
        if title.trim().is_empty() {
            return Err(invalid("title", "is required"));
        }
        set_key(&mut request, "data", json!({"title": title.trim()}));
    }
    caller.engine.call("/document/update", &request).await?;
    live::publish(Change::new("document.updated", id, &caller));
    Ok(Json(whole(&app, &caller, id).await?))
}

#[utoipa::path(
    delete,
    path = "/api/v1/sign/documents/{id}",
    operation_id = "sign.documents_delete",
    tag = "sign",
    summary = "Delete a document that is not out for signature",
    description = "Deletes a draft, or removes a completed, declined or voided document from your list. A pending document \
                   must be voided first (sign.documents_void). Copies OMZ kept and its share links go too.",
    params(("id" = String, Path, description = "Document id")),
    responses((status = 204, description = "Deleted"))
)]
async fn delete(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    if status_of(&fetch(&caller, id).await?) == DocumentStatus::Pending {
        return Err(Error::Conflict {
            code: "sign_not_draft",
            message: "the document is out for signature; void it first".to_owned(),
        });
    }
    caller
        .engine
        .call("/document/delete", &json!({"documentId": id}))
        .await?;
    files::forget(&app, id).await?;
    live::publish(Change::new("document.deleted", id, &caller));
    Ok(StatusCode::NO_CONTENT)
}

/// `{recipients}`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RecipientsBody {
    pub(crate) recipients: Vec<RecipientInput>,
}

/// Which recipients to update, add and remove so the list becomes `wanted`.
pub(crate) fn plan_recipients(
    current: &[Value],
    wanted: &[RecipientInput],
) -> (Vec<Value>, Vec<Value>, Vec<i64>) {
    let known: BTreeSet<String> = current.iter().map(|r| id_text(r, "id")).collect();
    let engine = engine_recipients(wanted);
    let mut updates = Vec::new();
    let mut adds = Vec::new();
    let mut kept = BTreeSet::new();
    for (input, mut value) in wanted.iter().zip(engine) {
        match input.id.as_deref().filter(|id| known.contains(*id)) {
            Some(id) => {
                kept.insert(id.to_owned());
                set_key(
                    &mut value,
                    "id",
                    json!(id.parse::<i64>().unwrap_or_default()),
                );
                updates.push(value);
            }
            None => adds.push(value),
        }
    }
    let removed = current
        .iter()
        .map(|r| id_text(r, "id"))
        .filter(|id| !kept.contains(id))
        .filter_map(|id| id.parse().ok())
        .collect();
    (updates, adds, removed)
}

/// Makes the recipients of document or template `id` (`kind` `document` or `template`) the `wanted` ones.
pub(crate) async fn apply_recipients(
    caller: &Caller,
    kind: &str,
    id: i64,
    current: &[Value],
    wanted: &[RecipientInput],
) -> Result<()> {
    let key = format!("{kind}Id");
    let (updates, adds, removed) = plan_recipients(current, wanted);
    for recipient in removed {
        caller
            .engine
            .call(
                &format!("/{kind}/recipient/delete"),
                &json!({"recipientId": recipient}),
            )
            .await?;
    }
    if !updates.is_empty() {
        caller
            .engine
            .call(
                &format!("/{kind}/recipient/update-many"),
                &json!({key.clone(): id, "recipients": updates}),
            )
            .await?;
    }
    if !adds.is_empty() {
        caller
            .engine
            .call(
                &format!("/{kind}/recipient/create-many"),
                &json!({key: id, "recipients": adds}),
            )
            .await?;
    }
    Ok(())
}

fn recipients_of(value: &Value) -> Vec<Value> {
    value
        .get("recipients")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

#[utoipa::path(
    put,
    path = "/api/v1/sign/documents/{id}/recipients",
    operation_id = "sign.recipients_set",
    tag = "sign",
    summary = "Set a draft's recipients",
    description = "Replaces a draft's recipients with the list given: name, email, role (signer, approver, viewer, cc) and order \
                   (1-based, for a sequential signing order). Keep a recipient's id to keep their fields; a recipient left out is removed.",
    params(("id" = String, Path, description = "Document id")),
    request_body = RecipientsBody,
    responses((status = 200, description = "The document", body = Document))
)]
async fn set_recipients(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<RecipientsBody>,
) -> Result<Json<Document>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    check_recipients(&body.recipients)?;
    let current = fetch(&caller, id).await?;
    require_draft(&current)?;
    apply_recipients(
        &caller,
        "document",
        id,
        &recipients_of(&current),
        &body.recipients,
    )
    .await?;
    live::publish(Change::new("document.updated", id, &caller));
    Ok(Json(whole(&app, &caller, id).await?))
}

/// `{fields}`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct FieldsBody {
    pub(crate) fields: Vec<FieldInput>,
}

/// The engine's fields for `inputs`, each recipient found by id or email among `recipients`.
pub(crate) fn engine_fields(recipients: &[Value], inputs: &[FieldInput]) -> Result<Vec<Value>> {
    inputs
        .iter()
        .enumerate()
        .map(|(index, input)| {
            let found = recipients.iter().find(|r| {
                input.recipient_id.as_deref() == Some(id_text(r, "id").as_str())
                    || input.recipient_email.as_deref().is_some_and(|email| {
                        r.get("email")
                            .and_then(Value::as_str)
                            .is_some_and(|known| known.eq_ignore_ascii_case(email.trim()))
                    })
            });
            let recipient = found.ok_or_else(|| {
                invalid(
                    &format!("fields[{index}].recipient_id"),
                    "names no recipient of this document",
                )
            })?;
            let role = recipient
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if role == Role::Cc.engine() {
                return Err(invalid(
                    &format!("fields[{index}].recipient_id"),
                    "a cc recipient fills in nothing",
                ));
            }
            let number = recipient
                .get("id")
                .and_then(Value::as_i64)
                .unwrap_or_default();
            engine_field(input, number, index)
        })
        .collect()
}

/// Makes the fields of document or template `id` the `wanted` ones.
pub(crate) async fn apply_fields(
    caller: &Caller,
    kind: &str,
    id: i64,
    current: &Value,
    wanted: &[FieldInput],
) -> Result<()> {
    let fields = engine_fields(&recipients_of(current), wanted)?;
    let old: Vec<i64> =
        current
            .get("fields")
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |fields| {
                fields
                    .iter()
                    .filter_map(|f| f.get("id").and_then(Value::as_i64))
                    .collect()
            });
    for field in old {
        caller
            .engine
            .call(&format!("/{kind}/field/delete"), &json!({"fieldId": field}))
            .await?;
    }
    if !fields.is_empty() {
        caller
            .engine
            .call(
                &format!("/{kind}/field/create-many"),
                &json!({format!("{kind}Id"): id, "fields": fields}),
            )
            .await?;
    }
    Ok(())
}

#[utoipa::path(
    put,
    path = "/api/v1/sign/documents/{id}/fields",
    operation_id = "sign.fields_set",
    tag = "sign",
    summary = "Place a draft's fields",
    description = "Replaces a draft's fields: type (signature, initials, name, email, date, text, number, checkbox, radio, dropdown), \
                   the recipient (recipient_id or recipient_email), page (1-based) and x, y, width, height as percent of the page, \
                   required, label, placeholder and options (choices of checkbox, radio and dropdown).",
    params(("id" = String, Path, description = "Document id")),
    request_body = FieldsBody,
    responses((status = 200, description = "The document", body = Document))
)]
async fn set_fields(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<FieldsBody>,
) -> Result<Json<Document>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    let current = fetch(&caller, id).await?;
    require_draft(&current)?;
    apply_fields(&caller, "document", id, &current, &body.fields).await?;
    live::publish(Change::new("document.updated", id, &caller));
    Ok(Json(whole(&app, &caller, id).await?))
}

/// What `sign.documents_send` takes.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SendBody {
    /// `link` (default): nobody is emailed, you share each signing link. `email`: the engine mails them.
    pub(crate) distribution: Option<Distribution>,
    pub(crate) subject: Option<String>,
    pub(crate) message: Option<String>,
}

/// Why `doc` cannot go out yet, if it cannot.
pub(crate) fn unsendable(doc: &Document) -> Option<String> {
    if doc.recipients.is_empty() {
        return Some("add at least one recipient".to_owned());
    }
    let missing: Vec<&str> = doc
        .recipients
        .iter()
        .filter(|r| r.role == Role::Signer)
        .filter(|r| !doc.fields.iter().any(|f| f.recipient_id == r.id))
        .map(|r| r.name.as_str())
        .collect();
    (!missing.is_empty()).then(|| format!("place at least one field for {}", missing.join(", ")))
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/documents/{id}/send",
    operation_id = "sign.documents_send",
    tag = "sign",
    summary = "Send a draft out for signature",
    description = "Sends a draft. With distribution link (the default) nobody is emailed: the answer holds each recipient's signing_url, \
                   to paste anywhere. With email the engine mails each recipient their link (needs SMTP, see sign.info email).",
    params(("id" = String, Path, description = "Document id")),
    request_body = SendBody,
    responses((status = 200, description = "The document, out for signature", body = Document))
)]
async fn send(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<SendBody>,
) -> Result<Json<Document>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    let draft = whole(&app, &caller, id).await?;
    if draft.status != DocumentStatus::Draft {
        return Err(not_draft());
    }
    if let Some(reason) = unsendable(&draft) {
        return Err(Error::Conflict {
            code: "sign_not_ready_to_send",
            message: format!("the document is not ready to send: {reason}"),
        });
    }
    let distribution = body.distribution.unwrap_or(Distribution::Link);
    if distribution == Distribution::Email && !has_smtp(&app).await? {
        return Err(invalid(
            "distribution",
            "email needs an SMTP server; share the links instead",
        ));
    }
    let mut meta = json!({"distributionMethod": distribution.engine()});
    if let Some(subject) = &body.subject {
        set_key(&mut meta, "subject", json!(subject));
    }
    if let Some(message) = &body.message {
        set_key(&mut meta, "message", json!(message));
    }
    caller
        .engine
        .call(
            "/document/distribute",
            &json!({"documentId": id, "meta": meta}),
        )
        .await?;
    live::publish(Change::new("document.sent", id, &caller));
    Ok(Json(whole(&app, &caller, id).await?))
}

/// One recipient's signing link.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Link {
    pub(crate) recipient_id: String,
    pub(crate) name: String,
    pub(crate) email: String,
    pub(crate) role: Role,
    pub(crate) status: RecipientStatus,
    pub(crate) url: String,
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/documents/{id}/links",
    operation_id = "sign.documents_links",
    tag = "sign",
    summary = "Each recipient's signing link",
    description = "Lists each recipient's own signing link of a sent document, to paste into a chat, a text message or an email \
                   yourself. Anyone holding a link signs as that recipient, so send each only to its recipient.",
    params(("id" = String, Path, description = "Document id")),
    responses((status = 200, description = "The links", body = List<Link>))
)]
async fn links(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<List<Link>>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let doc = document(
        &fetch(&caller, number(&id)?).await?,
        caller.me(),
        caller.public_url.as_deref(),
    );
    let items = doc
        .recipients
        .into_iter()
        .filter_map(|r| {
            Some(Link {
                url: r.signing_url?,
                recipient_id: r.id,
                name: r.name,
                email: r.email,
                role: r.role,
                status: r.status,
            })
        })
        .collect();
    Ok(Json(List { items }))
}

/// `{recipient_ids?}`.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RemindBody {
    /// Default: everyone who has not signed yet.
    pub(crate) recipient_ids: Option<Vec<String>>,
}

/// `{reminded}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Reminded {
    pub(crate) reminded: Vec<String>,
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/documents/{id}/remind",
    operation_id = "sign.documents_remind",
    tag = "sign",
    summary = "Email a reminder to recipients who have not signed",
    description = "Emails the signing request again to the recipients given (default: everyone who has not signed). Only for documents \
                   sent by email; for link distribution share the link again (sign.documents_links).",
    params(("id" = String, Path, description = "Document id")),
    request_body = RemindBody,
    responses((status = 200, description = "Who was reminded", body = Reminded))
)]
async fn remind(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<RemindBody>,
) -> Result<Json<Reminded>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    let doc = document(
        &fetch(&caller, id).await?,
        caller.me(),
        caller.public_url.as_deref(),
    );
    if doc.status != DocumentStatus::Pending {
        return Err(not_pending());
    }
    if doc.distribution == Distribution::Link {
        return Err(Error::Conflict {
            code: "sign_link_only",
            message: "this document goes out by link; share the link again (sign.documents_links)"
                .to_owned(),
        });
    }
    let wanted: Vec<String> = doc
        .recipients
        .iter()
        .filter(|r| {
            r.role.opens()
                && r.status != RecipientStatus::Signed
                && r.status != RecipientStatus::Declined
        })
        .filter(|r| {
            body.recipient_ids
                .as_ref()
                .is_none_or(|ids| ids.contains(&r.id))
        })
        .map(|r| r.id.clone())
        .collect();
    let numbers: Vec<i64> = wanted.iter().filter_map(|id| id.parse().ok()).collect();
    if !numbers.is_empty() {
        caller
            .engine
            .call(
                "/document/redistribute",
                &json!({"documentId": id, "recipients": numbers}),
            )
            .await?;
    }
    Ok(Json(Reminded { reminded: wanted }))
}

fn not_pending() -> Error {
    Error::Conflict {
        code: "sign_not_pending",
        message: "the document is not out for signature".to_owned(),
    }
}

/// `{reason?}`.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct VoidBody {
    pub(crate) reason: Option<String>,
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/documents/{id}/void",
    operation_id = "sign.documents_void",
    tag = "sign",
    summary = "Void a document out for signature",
    description = "Cancels a pending document: its signing links stop working and nobody can sign it any more. \
                   The reason is kept in the audit trail. The document stays in your list as voided.",
    params(("id" = String, Path, description = "Document id")),
    request_body = VoidBody,
    responses((status = 200, description = "The voided document", body = Document)),
    extensions(("x-omz-destructive" = json!(true)))
)]
async fn void(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<VoidBody>,
) -> Result<Json<Document>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    let value = fetch(&caller, id).await?;
    if status_of(&value) != DocumentStatus::Pending {
        return Err(not_pending());
    }
    let envelope = id_text(&value, "envelopeId");
    let mut request = json!({"envelopeId": envelope});
    if let Some(reason) = body.reason.as_deref().filter(|r| !r.trim().is_empty()) {
        set_key(&mut request, "reason", json!(reason.trim()));
    }
    caller.engine.call("/envelope/cancel", &request).await?;
    live::publish(Change::new("document.voided", id, &caller));
    Ok(Json(whole(&app, &caller, id).await?))
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/documents/{id}/audit",
    operation_id = "sign.documents_audit",
    tag = "sign",
    summary = "A document's audit trail",
    description = "Lists what happened to the document, oldest first: created, sent, opened, each field filled, each recipient \
                   completing or declining, completed or voided, with who did it, when, and from which address and browser.",
    params(("id" = String, Path, description = "Document id")),
    responses((status = 200, description = "The audit trail", body = List<AuditEntry>))
)]
async fn audit(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<List<AuditEntry>>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let value = fetch(&caller, number(&id)?).await?;
    let envelope = id_text(&value, "envelopeId");
    let page: Value = caller
        .engine
        .get(
            &format!("/envelope/{envelope}/audit-log"),
            &[
                ("perPage", "100".to_owned()),
                ("orderByColumn", "createdAt".to_owned()),
                ("orderByDirection", "asc".to_owned()),
            ],
        )
        .await?;
    let items = page
        .get("data")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |entries| {
            entries
                .iter()
                .map(|entry| audit_entry(entry, caller.me()))
                .collect()
        });
    Ok(Json(List { items }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{UpdateBody, engine_fields, meta, number, plan_recipients, unsendable};
    use crate::model::{
        Distribution, Document, DocumentStatus, FieldInput, FieldType, Person, RecipientInput,
        Role, SigningOrder, document,
    };

    fn input(id: Option<&str>, email: &str) -> RecipientInput {
        RecipientInput {
            id: id.map(str::to_owned),
            name: "N".to_owned(),
            email: email.to_owned(),
            role: Role::Signer,
            order: None,
        }
    }

    #[test]
    fn recipients_are_updated_added_and_removed_by_id() {
        let current = vec![
            json!({"id": 1, "email": "a@example.com"}),
            json!({"id": 2, "email": "b@example.com"}),
        ];
        let (updates, adds, removed) = plan_recipients(
            &current,
            &[
                input(Some("2"), "b2@example.com"),
                input(None, "c@example.com"),
            ],
        );
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["id"], 2);
        assert_eq!(updates[0]["email"], "b2@example.com");
        assert_eq!(adds.len(), 1);
        assert_eq!(adds[0]["signingOrder"], 2);
        assert_eq!(removed, [1]);
        let (_, adds, _) = plan_recipients(&current, &[input(Some("99"), "d@example.com")]);
        assert_eq!(adds.len(), 1, "an unknown id is a new recipient");
    }

    fn field(recipient_id: Option<&str>, email: Option<&str>) -> FieldInput {
        FieldInput {
            id: None,
            recipient_id: recipient_id.map(str::to_owned),
            recipient_email: email.map(str::to_owned),
            kind: FieldType::Signature,
            page: 1,
            x: 10.0,
            y: 10.0,
            width: 20.0,
            height: 5.0,
            required: None,
            label: None,
            placeholder: None,
            options: vec![],
        }
    }

    #[test]
    fn fields_find_their_recipient_by_id_or_email() {
        let recipients = vec![
            json!({"id": 4, "email": "Bob@Example.net", "role": "SIGNER"}),
            json!({"id": 5, "email": "cc@example.net", "role": "CC"}),
        ];
        let fields = engine_fields(
            &recipients,
            &[field(Some("4"), None), field(None, Some("bob@example.net"))],
        )
        .unwrap();
        assert_eq!(fields[0]["recipientId"], 4);
        assert_eq!(fields[1]["recipientId"], 4);
        let nobody = engine_fields(&recipients, &[field(Some("9"), None)])
            .unwrap_err()
            .to_string();
        assert!(nobody.contains("fields[0].recipient_id"), "{nobody}");
        assert!(
            engine_fields(&recipients, &[field(Some("5"), None)]).is_err(),
            "cc fills nothing"
        );
    }

    #[test]
    fn settings_become_the_engines_meta() {
        let body = UpdateBody {
            subject: Some("Please sign".to_owned()),
            signing_order: Some(SigningOrder::Sequential),
            distribution: Some(Distribution::Email),
            redirect_url: Some("https://example.com/thanks".to_owned()),
            remind_every_days: Some(3),
            ..UpdateBody::default()
        };
        let m = meta(&body).unwrap();
        assert_eq!(m["subject"], "Please sign");
        assert_eq!(m["signingOrder"], "SEQUENTIAL");
        assert_eq!(m["distributionMethod"], "EMAIL");
        assert_eq!(m["reminderSettings"]["repeatEvery"]["amount"], 3);
        let off = meta(&UpdateBody {
            remind_every_days: Some(0),
            ..UpdateBody::default()
        })
        .unwrap();
        assert_eq!(off["reminderSettings"]["sendAfter"]["disabled"], true);
        assert!(
            meta(&UpdateBody {
                redirect_url: Some("javascript:x".to_owned()),
                ..UpdateBody::default()
            })
            .is_err()
        );
        assert_eq!(meta(&UpdateBody::default()).unwrap(), json!({}));
    }

    fn doc(fields: &serde_json::Value) -> Document {
        let owner = Person {
            person_id: None,
            name: "A".to_owned(),
            email: "a@example.com".to_owned(),
        };
        document(
            &json!({"id": 1, "status": "DRAFT", "recipients": [
                {"id": 1, "name": "Bob", "email": "b@example.net", "role": "SIGNER"},
                {"id": 2, "name": "Cy", "email": "c@example.net", "role": "VIEWER"}
            ], "fields": fields}),
            &owner,
            None,
        )
    }

    #[test]
    fn a_draft_goes_out_only_with_a_field_for_every_signer() {
        assert_eq!(
            unsendable(&doc(&json!([]))).as_deref(),
            Some("place at least one field for Bob")
        );
        let ready = doc(&json!([{"id": 9, "recipientId": 1, "type": "SIGNATURE", "page": 1}]));
        assert_eq!(ready.status, DocumentStatus::Draft);
        assert_eq!(unsendable(&ready), None);
        let empty = document(&json!({"id": 1, "status": "DRAFT"}), &ready.sender, None);
        assert_eq!(
            unsendable(&empty).as_deref(),
            Some("add at least one recipient")
        );
    }

    #[test]
    fn ids_are_positive_numbers() {
        assert_eq!(number("42").unwrap(), 42);
        assert!(number("0").is_err());
        assert!(number("abc").is_err());
    }
}
