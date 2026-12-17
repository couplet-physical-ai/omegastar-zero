//! Templates: a PDF with recipients and fields set up once, used for many documents, and the public link
//! that lets anyone with it fill in one recipient and sign (the engine's direct template link).

use axum::extract::{Multipart, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use omz_core::{Actor, AppState, Error, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::api::{Caller, Need, Paging, UploadForm, caller, read_upload};
use crate::documents::{FieldsBody, RecipientsBody, apply_fields, apply_recipients, number, whole};
use crate::files::{Disposition, EncodedFile, Encoding, file_name, item, pdf_response, sha256};
use crate::live::{self, Change};
use crate::model::{
    Distribution, Document, Items, PublicLink, Role, SigningOrder, Template, TemplateSummary,
    check_recipients, id_text, invalid, public_link, set_key, template, template_summary,
};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sign/templates", get(list).post(create))
        .route(
            "/api/v1/sign/templates/{id}",
            get(show).patch(update).delete(remove),
        )
        .route(
            "/api/v1/sign/templates/{id}/recipients",
            put(set_recipients),
        )
        .route("/api/v1/sign/templates/{id}/fields", put(set_fields))
        .route("/api/v1/sign/templates/{id}/use", post(use_template))
        .route("/api/v1/sign/templates/{id}/file", get(file))
        .route(
            "/api/v1/sign/templates/{id}/public-link",
            post(create_link).patch(toggle_link).delete(delete_link),
        )
}

#[derive(OpenApi)]
#[openapi(paths(
    list,
    create,
    show,
    update,
    remove,
    set_recipients,
    set_fields,
    use_template,
    file,
    create_link,
    toggle_link,
    delete_link
))]
pub(crate) struct TemplatesApi;

fn not_found() -> Error {
    Error::NotFound { what: "template" }
}

/// A template id that is not a number names no template; why it does not parse says nothing more.
fn template_number(id: &str) -> Result<i64> {
    let Ok(number) = number(id) else {
        return Err(not_found());
    };
    Ok(number)
}

async fn fetch(caller: &Caller, id: i64) -> Result<Value> {
    caller
        .engine
        .get(&format!("/template/{id}"), &[])
        .await
        .map_err(|error| {
            if matches!(error, Error::NotFound { .. }) {
                not_found()
            } else {
                error
            }
        })
}

async fn whole_template(caller: &Caller, id: i64) -> Result<Template> {
    Ok(template(
        &fetch(caller, id).await?,
        caller.public_url.as_deref(),
    ))
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/templates",
    operation_id = "sign.templates_list",
    tag = "sign",
    summary = "List your templates",
    description = "Lists your templates, newest first, with their recipient slots and whether each has a public link. \
                   Filter with q (words in the title); page with limit and cursor.",
    params(Paging),
    responses((status = 200, description = "A page of templates", body = Items<TemplateSummary>))
)]
async fn list(
    State(app): State<AppState>,
    actor: Actor,
    Query(paging): Query<Paging>,
) -> Result<Json<Items<TemplateSummary>>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let mut params = vec![
        ("page", paging.page().to_string()),
        ("perPage", paging.per_page().to_string()),
    ];
    if let Some(q) = paging.q.as_deref().filter(|q| !q.trim().is_empty()) {
        params.push(("query", q.trim().to_owned()));
    }
    let page: Value = caller.engine.get("/template", &params).await?;
    let items = page
        .get("data")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |all| {
            all.iter()
                .map(|t| template_summary(t, caller.public_url.as_deref()))
                .collect()
        });
    let total = page.get("totalPages").and_then(Value::as_u64).unwrap_or(1);
    Ok(Json(Items {
        items,
        next_cursor: paging.next(total),
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/templates",
    operation_id = "sign.templates_create",
    tag = "sign",
    summary = "Upload a PDF as a new template",
    description = "Uploads a PDF (multipart field file, at most 20 MiB; optional title) as a new template. Then give it recipient slots \
                   (sign.template_recipients_set; names and emails may stay empty), place fields (sign.template_fields_set) and use it.",
    request_body(content = UploadForm, content_type = "multipart/form-data"),
    responses((status = 201, description = "The new template", body = Template))
)]
async fn create(
    State(app): State<AppState>,
    actor: Actor,
    form: Multipart,
) -> Result<(StatusCode, Json<Template>)> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let upload = read_upload(form).await?;
    let payload = json!({"title": upload.title, "meta": {"distributionMethod": "NONE", "signingOrder": "PARALLEL"}});
    let created: Value = caller
        .engine
        .upload("/template/create", &payload, &upload.file_name, upload.pdf)
        .await?;
    let id = template_number(&id_text(&created, "id"))?;
    Ok((
        StatusCode::CREATED,
        Json(whole_template(&caller, id).await?),
    ))
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/templates/{id}",
    operation_id = "sign.templates_get",
    tag = "sign",
    summary = "Show a template",
    description = "Shows a template: its recipient slots with roles and order, every field, the signing order and its public link \
                   (the url anyone can open to fill in and sign, and whether it is on).",
    params(("id" = String, Path, description = "Template id")),
    responses((status = 200, description = "The template", body = Template))
)]
async fn show(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<Template>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    Ok(Json(whole_template(&caller, template_number(&id)?).await?))
}

/// What `sign.templates_update` changes.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct TemplateUpdate {
    pub(crate) title: Option<String>,
    pub(crate) signing_order: Option<SigningOrder>,
}

#[utoipa::path(
    patch,
    path = "/api/v1/sign/templates/{id}",
    operation_id = "sign.templates_update",
    tag = "sign",
    summary = "Rename a template or change its signing order",
    description = "Changes a template's title and its signing order (parallel: everyone at once; sequential: one after the other in \
                   the recipients' order). Documents already made from it keep theirs.",
    params(("id" = String, Path, description = "Template id")),
    request_body = TemplateUpdate,
    responses((status = 200, description = "The template", body = Template))
)]
async fn update(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<TemplateUpdate>,
) -> Result<Json<Template>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    fetch(&caller, id).await?;
    let mut request = json!({"templateId": id});
    if let Some(title) = &body.title {
        if title.trim().is_empty() {
            return Err(invalid("title", "is required"));
        }
        set_key(&mut request, "data", json!({"title": title.trim()}));
    }
    if let Some(order) = body.signing_order {
        set_key(
            &mut request,
            "meta",
            json!({"signingOrder": order.engine()}),
        );
    }
    caller.engine.call("/template/update", &request).await?;
    Ok(Json(whole_template(&caller, id).await?))
}

#[utoipa::path(
    delete,
    path = "/api/v1/sign/templates/{id}",
    operation_id = "sign.templates_delete",
    tag = "sign",
    summary = "Delete a template",
    description = "Deletes a template and turns off its public link. Documents already made from it stay as they are, \
                   with their signatures and audit trails.",
    params(("id" = String, Path, description = "Template id")),
    responses((status = 204, description = "Deleted"))
)]
async fn remove(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    fetch(&caller, id).await?;
    caller
        .engine
        .call("/template/delete", &json!({"templateId": id}))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    put,
    path = "/api/v1/sign/templates/{id}/recipients",
    operation_id = "sign.template_recipients_set",
    tag = "sign",
    summary = "Set a template's recipient slots",
    description = "Replaces a template's recipient slots: role (signer, approver, viewer, cc), order, and a name and email that may be \
                   placeholders such as Client and client@example.com, replaced when the template is used. Keep ids to keep fields.",
    params(("id" = String, Path, description = "Template id")),
    request_body = RecipientsBody,
    responses((status = 200, description = "The template", body = Template))
)]
async fn set_recipients(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<RecipientsBody>,
) -> Result<Json<Template>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    check_recipients(&body.recipients)?;
    let current = fetch(&caller, id).await?;
    let recipients = current
        .get("recipients")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    apply_recipients(&caller, "template", id, &recipients, &body.recipients).await?;
    Ok(Json(whole_template(&caller, id).await?))
}

#[utoipa::path(
    put,
    path = "/api/v1/sign/templates/{id}/fields",
    operation_id = "sign.template_fields_set",
    tag = "sign",
    summary = "Place a template's fields",
    description = "Replaces a template's fields, each for one recipient slot (recipient_id or recipient_email), with type, page and \
                   x, y, width, height as percent of the page, as sign.fields_set does for a document.",
    params(("id" = String, Path, description = "Template id")),
    request_body = FieldsBody,
    responses((status = 200, description = "The template", body = Template))
)]
async fn set_fields(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<FieldsBody>,
) -> Result<Json<Template>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    let current = fetch(&caller, id).await?;
    apply_fields(&caller, "template", id, &current, &body.fields).await?;
    Ok(Json(whole_template(&caller, id).await?))
}

/// One recipient slot filled in.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Filled {
    /// The template recipient's id.
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) email: String,
}

/// What `sign.templates_use` takes.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct UseBody {
    pub(crate) title: Option<String>,
    pub(crate) recipients: Vec<Filled>,
    /// Send at once; default false (a draft).
    pub(crate) send: Option<bool>,
    /// `link` (default) or `email`.
    pub(crate) distribution: Option<Distribution>,
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/templates/{id}/use",
    operation_id = "sign.templates_use",
    tag = "sign",
    summary = "Make a document from a template",
    description = "Makes a new document from a template, each recipient slot filled with a real name and email, as a draft or, with \
                   send true, sent at once (distribution link by default: the answer holds every signing_url).",
    params(("id" = String, Path, description = "Template id")),
    request_body = UseBody,
    responses((status = 201, description = "The new document", body = Document))
)]
async fn use_template(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<UseBody>,
) -> Result<(StatusCode, Json<Document>)> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    let current = fetch(&caller, id).await?;
    let mut recipients = Vec::new();
    for (index, filled) in body.recipients.iter().enumerate() {
        let Ok(number) = filled.id.parse::<i64>() else {
            return Err(invalid(
                &format!("recipients[{index}].id"),
                "is a template recipient id",
            ));
        };
        if filled.email.trim().is_empty() || !filled.email.contains('@') {
            return Err(invalid(
                &format!("recipients[{index}].email"),
                "is not an email address",
            ));
        }
        recipients
            .push(json!({"id": number, "name": filled.name.trim(), "email": filled.email.trim()}));
    }
    let distribution = body.distribution.unwrap_or(Distribution::Link);
    let mut over = json!({"distributionMethod": distribution.engine()});
    if let Some(title) = body.title.as_deref().filter(|t| !t.trim().is_empty()) {
        set_key(&mut over, "title", json!(title.trim()));
    }
    let made: Value = caller
        .engine
        .post(
            "/template/use",
            &json!({
                "templateId": id,
                "recipients": recipients,
                "distributeDocument": body.send.unwrap_or(false),
                "override": over,
            }),
        )
        .await?;
    let doc_id = number(&id_text(&made, "id"))?;
    drop(current);
    live::publish(Change::new("document.created", doc_id, &caller));
    Ok((
        StatusCode::CREATED,
        Json(whole(&app, &caller, doc_id).await?),
    ))
}

/// `encoding`.
#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct TemplateFileQuery {
    /// `pdf` (default) answers the bytes; `base64` answers JSON, for agents.
    pub(crate) encoding: Option<Encoding>,
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/templates/{id}/file",
    operation_id = "sign.templates_file",
    tag = "sign",
    summary = "Download a template's PDF",
    description = "Downloads the PDF a template was made from, for placing its fields. encoding=base64 answers JSON with filename, \
                   size, sha256 and content_base64, for agents.",
    params(("id" = String, Path, description = "Template id"), TemplateFileQuery),
    responses(
        (status = 200, description = "The PDF", content_type = "application/pdf"),
        (status = 200, description = "The PDF as JSON, with encoding=base64", body = EncodedFile)
    )
)]
async fn file(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Query(query): Query<TemplateFileQuery>,
) -> Result<Response> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let value = fetch(&caller, template_number(&id)?).await?;
    let bytes = caller
        .engine
        .bytes(
            &format!("/envelope/item/{}/download", item(&value)?),
            &[("version", "original".to_owned())],
        )
        .await?;
    let name = file_name(
        value
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        "original",
    );
    if query.encoding.unwrap_or_default() == Encoding::Base64 {
        return Ok(Json(EncodedFile {
            filename: name,
            content_type: "application/pdf".to_owned(),
            size: bytes.len(),
            sha256: sha256(&bytes),
            content_base64: STANDARD.encode(&bytes),
        })
        .into_response());
    }
    Ok(pdf_response(bytes, &name, Disposition::Inline))
}

/// `{recipient_id}`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct LinkBody {
    /// The template's signer slot that whoever opens the link fills in.
    pub(crate) recipient_id: String,
}

fn link_of(caller: &Caller, value: &Value) -> Result<PublicLink> {
    public_link(value, caller.public_url.as_deref()).ok_or(Error::NotFound {
        what: "public link",
    })
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/templates/{id}/public-link",
    operation_id = "sign.public_link_create",
    tag = "sign",
    summary = "Make a public 'anyone with the link can sign' link",
    description = "Makes the template's public link: anyone who opens it types their name and email into the given signer slot, signs, \
                   and a new document is made and completed for them. For one-off forms; other slots must have real recipients.",
    params(("id" = String, Path, description = "Template id")),
    request_body = LinkBody,
    responses((status = 200, description = "The public link", body = PublicLink))
)]
async fn create_link(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<LinkBody>,
) -> Result<Json<PublicLink>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    let current = template(&fetch(&caller, id).await?, caller.public_url.as_deref());
    let slot = current
        .recipients
        .iter()
        .find(|r| r.id == body.recipient_id)
        .ok_or_else(|| invalid("recipient_id", "names no recipient of this template"))?;
    if slot.role != Role::Signer {
        return Err(invalid("recipient_id", "must be a signer"));
    }
    let Ok(recipient) = body.recipient_id.parse::<i64>() else {
        return Err(invalid("recipient_id", "is a template recipient id"));
    };
    if current.public_link.is_some() {
        caller
            .engine
            .call("/template/direct/delete", &json!({"templateId": id}))
            .await?;
    }
    caller
        .engine
        .call(
            "/template/direct/create",
            &json!({"templateId": id, "directRecipientId": recipient}),
        )
        .await?;
    link_of(&caller, &fetch(&caller, id).await?).map(Json)
}

/// `{enabled}`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ToggleBody {
    pub(crate) enabled: bool,
}

#[utoipa::path(
    patch,
    path = "/api/v1/sign/templates/{id}/public-link",
    operation_id = "sign.public_link_update",
    tag = "sign",
    summary = "Turn a template's public link on or off",
    description = "Turns the public link on or off without changing its address: while off, opening it shows nothing to sign. \
                   Documents already signed through it stay.",
    params(("id" = String, Path, description = "Template id")),
    request_body = ToggleBody,
    responses((status = 200, description = "The public link", body = PublicLink))
)]
async fn toggle_link(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<ToggleBody>,
) -> Result<Json<PublicLink>> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    link_of(&caller, &fetch(&caller, id).await?)?;
    caller
        .engine
        .call(
            "/template/direct/toggle",
            &json!({"templateId": id, "enabled": body.enabled}),
        )
        .await?;
    link_of(&caller, &fetch(&caller, id).await?).map(Json)
}

#[utoipa::path(
    delete,
    path = "/api/v1/sign/templates/{id}/public-link",
    operation_id = "sign.public_link_delete",
    tag = "sign",
    summary = "Delete a template's public link",
    description = "Deletes the public link: its address stops working for good. A new public link gets a new address. \
                   The template and documents already signed through the link stay.",
    params(("id" = String, Path, description = "Template id")),
    responses((status = 204, description = "Deleted"))
)]
async fn delete_link(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = template_number(&id)?;
    link_of(&caller, &fetch(&caller, id).await?)?;
    caller
        .engine
        .call("/template/direct/delete", &json!({"templateId": id}))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
