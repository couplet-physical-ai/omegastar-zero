//! The shapes of `contract/sign.md`, and how the engine's answers turn into them.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use omz_core::Error;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

/// A recipient's part in a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    Signer,
    Approver,
    Viewer,
    Cc,
}

impl Role {
    pub(crate) const fn engine(self) -> &'static str {
        match self {
            Self::Signer => "SIGNER",
            Self::Approver => "APPROVER",
            Self::Viewer => "VIEWER",
            Self::Cc => "CC",
        }
    }

    fn of(engine: &str) -> Self {
        match engine {
            "APPROVER" => Self::Approver,
            "VIEWER" => Self::Viewer,
            "CC" => Self::Cc,
            _ => Self::Signer,
        }
    }

    /// Whether the recipient gets a link to open: everyone but a copy.
    pub(crate) const fn opens(self) -> bool {
        !matches!(self, Self::Cc)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DocumentStatus {
    Draft,
    Pending,
    Completed,
    Declined,
    Voided,
}

impl DocumentStatus {
    pub(crate) fn of(engine: &str) -> Self {
        match engine {
            "PENDING" => Self::Pending,
            "COMPLETED" => Self::Completed,
            "REJECTED" => Self::Declined,
            "CANCELLED" => Self::Voided,
            _ => Self::Draft,
        }
    }

    pub(crate) const fn engine(self) -> &'static str {
        match self {
            Self::Draft => "DRAFT",
            Self::Pending => "PENDING",
            Self::Completed => "COMPLETED",
            Self::Declined => "REJECTED",
            Self::Voided => "CANCELLED",
        }
    }

    pub(crate) const ALL: [Self; 5] = [
        Self::Draft,
        Self::Pending,
        Self::Completed,
        Self::Declined,
        Self::Voided,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RecipientStatus {
    Draft,
    Waiting,
    Sent,
    Viewed,
    Signed,
    Declined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FieldType {
    Signature,
    Initials,
    Name,
    Email,
    Date,
    Text,
    Number,
    Checkbox,
    Radio,
    Dropdown,
}

impl FieldType {
    pub(crate) const fn engine(self) -> &'static str {
        match self {
            Self::Signature => "SIGNATURE",
            Self::Initials => "INITIALS",
            Self::Name => "NAME",
            Self::Email => "EMAIL",
            Self::Date => "DATE",
            Self::Text => "TEXT",
            Self::Number => "NUMBER",
            Self::Checkbox => "CHECKBOX",
            Self::Radio => "RADIO",
            Self::Dropdown => "DROPDOWN",
        }
    }

    fn of(engine: &str) -> Self {
        match engine {
            "INITIALS" => Self::Initials,
            "NAME" => Self::Name,
            "EMAIL" => Self::Email,
            "DATE" => Self::Date,
            "TEXT" => Self::Text,
            "NUMBER" => Self::Number,
            "CHECKBOX" => Self::Checkbox,
            "RADIO" => Self::Radio,
            "DROPDOWN" => Self::Dropdown,
            _ => Self::Signature,
        }
    }

    /// The `type` inside the engine's `fieldMeta`.
    const fn meta(self) -> &'static str {
        match self {
            Self::Signature => "signature",
            Self::Initials => "initials",
            Self::Name => "name",
            Self::Email => "email",
            Self::Date => "date",
            Self::Text => "text",
            Self::Number => "number",
            Self::Checkbox => "checkbox",
            Self::Radio => "radio",
            Self::Dropdown => "dropdown",
        }
    }

    const fn has_options(self) -> bool {
        matches!(self, Self::Checkbox | Self::Radio | Self::Dropdown)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Distribution {
    Link,
    Email,
}

impl Distribution {
    pub(crate) const fn engine(self) -> &'static str {
        match self {
            Self::Link => "NONE",
            Self::Email => "EMAIL",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SigningOrder {
    Parallel,
    Sequential,
}

impl SigningOrder {
    pub(crate) const fn engine(self) -> &'static str {
        match self {
            Self::Parallel => "PARALLEL",
            Self::Sequential => "SEQUENTIAL",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[expect(
    clippy::struct_field_names,
    reason = "the contract's name for the field"
)]
pub(crate) struct Person {
    pub(crate) person_id: Option<Uuid>,
    pub(crate) name: String,
    pub(crate) email: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Recipient {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) email: String,
    pub(crate) role: Role,
    pub(crate) order: Option<i64>,
    pub(crate) status: RecipientStatus,
    pub(crate) signing_url: Option<String>,
    pub(crate) signed_at: Option<String>,
    pub(crate) rejection_reason: Option<String>,
}

/// A recipient in a list.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct RecipientBrief {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) email: String,
    pub(crate) role: Role,
    pub(crate) status: RecipientStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Field {
    pub(crate) id: String,
    pub(crate) recipient_id: String,
    #[serde(rename = "type")]
    pub(crate) kind: FieldType,
    pub(crate) page: i64,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) required: bool,
    pub(crate) label: Option<String>,
    pub(crate) placeholder: Option<String>,
    pub(crate) options: Vec<String>,
    pub(crate) value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct DocumentSummary {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) status: DocumentStatus,
    pub(crate) sender: Person,
    pub(crate) recipients: Vec<RecipientBrief>,
    pub(crate) signing_order: SigningOrder,
    pub(crate) distribution: Distribution,
    /// `upload`, `template` or `public_link`.
    pub(crate) source: String,
    pub(crate) template_id: Option<String>,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) completed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct StoredFile {
    /// `signed` or `certificate`.
    pub(crate) kind: String,
    pub(crate) size: i64,
    pub(crate) sha256: String,
    pub(crate) stored_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Share {
    pub(crate) id: Uuid,
    pub(crate) url: String,
    pub(crate) created_at: String,
    pub(crate) expires_at: String,
    pub(crate) revoked_at: Option<String>,
    pub(crate) created_by: Person,
    pub(crate) views: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Document {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) status: DocumentStatus,
    pub(crate) sender: Person,
    pub(crate) recipients: Vec<Recipient>,
    pub(crate) fields: Vec<Field>,
    pub(crate) signing_order: SigningOrder,
    pub(crate) distribution: Distribution,
    pub(crate) source: String,
    pub(crate) template_id: Option<String>,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) completed_at: Option<String>,
    pub(crate) page_count: Option<i64>,
    pub(crate) subject: Option<String>,
    pub(crate) message: Option<String>,
    pub(crate) redirect_url: Option<String>,
    pub(crate) stored: Vec<StoredFile>,
    pub(crate) shares: Vec<Share>,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct PublicLink {
    pub(crate) url: String,
    pub(crate) enabled: bool,
    pub(crate) recipient_id: String,
}

/// A template recipient in a list.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct TemplateRecipient {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) email: String,
    pub(crate) role: Role,
    pub(crate) order: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct TemplateSummary {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) recipients: Vec<TemplateRecipient>,
    pub(crate) public_link: Option<PublicLink>,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Template {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) recipients: Vec<TemplateRecipient>,
    pub(crate) public_link: Option<PublicLink>,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) fields: Vec<Field>,
    pub(crate) page_count: Option<i64>,
    pub(crate) signing_order: SigningOrder,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct AuditActor {
    pub(crate) name: Option<String>,
    pub(crate) email: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct AuditEntry {
    pub(crate) at: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) summary: String,
    pub(crate) actor: AuditActor,
    pub(crate) ip: Option<String>,
    pub(crate) user_agent: Option<String>,
}

/// `{items, next_cursor}`.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Items<T> {
    pub(crate) items: Vec<T>,
    pub(crate) next_cursor: Option<String>,
}

/// A recipient as callers give it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RecipientInput {
    pub(crate) id: Option<String>,
    pub(crate) name: String,
    pub(crate) email: String,
    pub(crate) role: Role,
    pub(crate) order: Option<i64>,
}

/// A field as callers give it; `recipient_id` or `recipient_email` names its recipient.
#[derive(Debug, Clone, PartialEq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct FieldInput {
    pub(crate) id: Option<String>,
    pub(crate) recipient_id: Option<String>,
    pub(crate) recipient_email: Option<String>,
    #[serde(rename = "type")]
    pub(crate) kind: FieldType,
    pub(crate) page: i64,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
    #[serde(default)]
    pub(crate) required: Option<bool>,
    pub(crate) label: Option<String>,
    pub(crate) placeholder: Option<String>,
    #[serde(default)]
    pub(crate) options: Vec<String>,
}

/// Sets `key` of the JSON object `target`.
pub(crate) fn set_key(target: &mut Value, key: &str, value: Value) {
    if let Some(map) = target.as_object_mut() {
        map.insert(key.to_owned(), value);
    }
}

/// 422 `sign_invalid` naming `field`.
pub(crate) fn invalid(field: &str, message: &str) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "sign_invalid",
        message: format!("{field}: {message}"),
        hint: "Fix the value and try again.",
    }
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn text_or_empty(value: &Value, key: &str) -> String {
    text(value, key).unwrap_or_default()
}

/// A number the engine sends as a number or as a decimal string.
fn number(value: &Value, key: &str) -> f64 {
    match value.get(key) {
        Some(Value::Number(n)) => n.as_f64().unwrap_or_default(),
        Some(Value::String(s)) => s.parse().unwrap_or_default(),
        _ => 0.0,
    }
}

fn integer(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

/// An engine id as the string the contract uses.
pub(crate) fn id_text(value: &Value, key: &str) -> String {
    match value.get(key) {
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

/// Whether a sequential signing order has reached a recipient yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Turn {
    Waiting,
    Reached,
}

/// What a recipient has done, from the engine's three statuses and the document's state.
pub(crate) fn recipient_status(
    recipient: &Value,
    document: DocumentStatus,
    turn: Turn,
) -> RecipientStatus {
    let signing = recipient
        .get("signingStatus")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let read = recipient
        .get("readStatus")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let copy = recipient.get("role").and_then(Value::as_str) == Some(Role::Cc.engine());
    if copy {
        // The engine marks a copy signed from the start; it gets its copy when the document completes.
        return match document {
            DocumentStatus::Draft => RecipientStatus::Draft,
            DocumentStatus::Completed => RecipientStatus::Signed,
            DocumentStatus::Pending | DocumentStatus::Declined | DocumentStatus::Voided => {
                RecipientStatus::Waiting
            }
        };
    }
    match (signing, document) {
        ("REJECTED", _) => RecipientStatus::Declined,
        ("SIGNED", _) => RecipientStatus::Signed,
        (_, DocumentStatus::Draft) => RecipientStatus::Draft,
        _ if turn == Turn::Waiting => RecipientStatus::Waiting,
        _ if read == "OPENED" => RecipientStatus::Viewed,
        _ => RecipientStatus::Sent,
    }
}

/// The engine's recipients, in signing order, with whether each still waits for an earlier one.
fn ordered(document: &Value, order: SigningOrder) -> Vec<(Value, Turn)> {
    let sequential = order == SigningOrder::Sequential;
    let mut recipients: Vec<Value> = document
        .get("recipients")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    recipients.sort_by_key(|r| {
        (
            integer(r, "signingOrder").unwrap_or(i64::MAX),
            integer(r, "id").unwrap_or_default(),
        )
    });
    let mut blocked = false;
    recipients
        .into_iter()
        .map(|recipient| {
            let role = Role::of(
                recipient
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
            let done = recipient.get("signingStatus").and_then(Value::as_str) == Some("SIGNED");
            let turn = if sequential && blocked {
                Turn::Waiting
            } else {
                Turn::Reached
            };
            if sequential && role != Role::Cc && !done {
                blocked = true;
            }
            (recipient, turn)
        })
        .collect()
}

fn meta(document: &Value) -> &Value {
    document
        .get("documentMeta")
        .or_else(|| document.get("templateMeta"))
        .unwrap_or(&Value::Null)
}

fn signing_order(document: &Value) -> SigningOrder {
    if meta(document).get("signingOrder").and_then(Value::as_str) == Some("SEQUENTIAL") {
        SigningOrder::Sequential
    } else {
        SigningOrder::Parallel
    }
}

fn distribution(document: &Value) -> Distribution {
    if meta(document)
        .get("distributionMethod")
        .and_then(Value::as_str)
        == Some("EMAIL")
    {
        Distribution::Email
    } else {
        Distribution::Link
    }
}

fn source(document: &Value) -> String {
    match document.get("source").and_then(Value::as_str) {
        Some("TEMPLATE") => "template",
        Some("TEMPLATE_DIRECT_LINK") => "public_link",
        _ => "upload",
    }
    .to_owned()
}

fn status(document: &Value) -> DocumentStatus {
    DocumentStatus::of(
        document
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
}

/// Who sent `document`, from its `user` and the person it belongs to.
fn sender(document: &Value, owner: &Person) -> Person {
    match document.get("user") {
        Some(user) if user.is_object() => Person {
            person_id: owner.person_id,
            name: text(user, "name").unwrap_or_else(|| owner.name.clone()),
            email: text(user, "email").unwrap_or_else(|| owner.email.clone()),
        },
        _ => owner.clone(),
    }
}

/// The signing page of a recipient's `token`.
pub(crate) fn signing_url(public_url: Option<&str>, token: &str) -> Option<String> {
    public_url
        .filter(|_| !token.is_empty())
        .map(|base| format!("{}/sign/{token}", base.trim_end_matches('/')))
}

/// A document in a list.
pub(crate) fn summary(document: &Value, owner: &Person) -> DocumentSummary {
    let state = status(document);
    let order = signing_order(document);
    DocumentSummary {
        id: id_text(document, "id"),
        title: text_or_empty(document, "title"),
        status: state,
        sender: sender(document, owner),
        recipients: ordered(document, order)
            .into_iter()
            .map(|(r, turn)| RecipientBrief {
                id: id_text(&r, "id"),
                name: text_or_empty(&r, "name"),
                email: text_or_empty(&r, "email"),
                role: Role::of(r.get("role").and_then(Value::as_str).unwrap_or_default()),
                status: recipient_status(&r, state, turn),
            })
            .collect(),
        signing_order: order,
        distribution: distribution(document),
        source: source(document),
        template_id: document
            .get("templateId")
            .filter(|v| !v.is_null())
            .map(|_| id_text(document, "templateId")),
        created_at: text_or_empty(document, "createdAt"),
        updated_at: text_or_empty(document, "updatedAt"),
        completed_at: text(document, "completedAt"),
    }
}

/// The engine's field, in the contract's words.
pub(crate) fn field(value: &Value) -> Field {
    let meta = value.get("fieldMeta").unwrap_or(&Value::Null);
    let options = meta
        .get("values")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |values| {
            values
                .iter()
                .filter_map(|v| v.get("value").and_then(Value::as_str).map(str::to_owned))
                .collect()
        });
    Field {
        id: id_text(value, "id"),
        recipient_id: id_text(value, "recipientId"),
        kind: FieldType::of(
            value
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        page: integer(value, "page").unwrap_or(1),
        x: number(value, "positionX"),
        y: number(value, "positionY"),
        width: number(value, "width"),
        height: number(value, "height"),
        required: meta
            .get("required")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        label: text(meta, "label"),
        placeholder: text(meta, "placeholder"),
        options,
        value: value
            .get("inserted")
            .and_then(Value::as_bool)
            .filter(|inserted| *inserted)
            .and_then(|_| text(value, "customText")),
    }
}

/// A whole document.
pub(crate) fn document(value: &Value, owner: &Person, public_url: Option<&str>) -> Document {
    let brief = summary(value, owner);
    let state = brief.status;
    let recipients = ordered(value, brief.signing_order)
        .into_iter()
        .map(|(r, turn)| {
            let role = Role::of(r.get("role").and_then(Value::as_str).unwrap_or_default());
            let live = state == DocumentStatus::Pending || state == DocumentStatus::Completed;
            Recipient {
                id: id_text(&r, "id"),
                name: text_or_empty(&r, "name"),
                email: text_or_empty(&r, "email"),
                role,
                order: integer(&r, "signingOrder"),
                status: recipient_status(&r, state, turn),
                signing_url: if live && role.opens() {
                    signing_url(public_url, &text_or_empty(&r, "token"))
                } else {
                    None
                },
                signed_at: text(&r, "signedAt"),
                rejection_reason: text(&r, "rejectionReason"),
            }
        })
        .collect();
    let meta = meta(value);
    Document {
        id: brief.id,
        title: brief.title,
        status: state,
        sender: brief.sender,
        recipients,
        fields: value
            .get("fields")
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |fields| fields.iter().map(field).collect()),
        signing_order: brief.signing_order,
        distribution: brief.distribution,
        source: brief.source,
        template_id: brief.template_id,
        created_at: brief.created_at,
        updated_at: brief.updated_at,
        completed_at: brief.completed_at,
        page_count: None,
        subject: text(meta, "subject"),
        message: text(meta, "message"),
        redirect_url: text(meta, "redirectUrl"),
        stored: Vec::new(),
        shares: Vec::new(),
    }
}

/// A template's direct link, as a public link.
pub(crate) fn public_link(value: &Value, public_url: Option<&str>) -> Option<PublicLink> {
    let link = value.get("directLink").filter(|v| v.is_object())?;
    let token = text(link, "token")?;
    Some(PublicLink {
        url: format!(
            "{}/d/{token}",
            public_url.unwrap_or_default().trim_end_matches('/')
        ),
        enabled: link
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        recipient_id: id_text(link, "directTemplateRecipientId"),
    })
}

fn template_recipients(value: &Value) -> Vec<TemplateRecipient> {
    ordered(value, SigningOrder::Parallel)
        .into_iter()
        .map(|(r, _)| TemplateRecipient {
            id: id_text(&r, "id"),
            name: text_or_empty(&r, "name"),
            email: text_or_empty(&r, "email"),
            role: Role::of(r.get("role").and_then(Value::as_str).unwrap_or_default()),
            order: integer(&r, "signingOrder"),
        })
        .collect()
}

pub(crate) fn template_summary(value: &Value, public_url: Option<&str>) -> TemplateSummary {
    TemplateSummary {
        id: id_text(value, "id"),
        title: text_or_empty(value, "title"),
        recipients: template_recipients(value),
        public_link: public_link(value, public_url),
        created_at: text_or_empty(value, "createdAt"),
        updated_at: text_or_empty(value, "updatedAt"),
    }
}

pub(crate) fn template(value: &Value, public_url: Option<&str>) -> Template {
    let brief = template_summary(value, public_url);
    Template {
        id: brief.id,
        title: brief.title,
        recipients: brief.recipients,
        public_link: brief.public_link,
        created_at: brief.created_at,
        updated_at: brief.updated_at,
        fields: value
            .get("fields")
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |fields| fields.iter().map(field).collect()),
        page_count: None,
        signing_order: signing_order(value),
    }
}

/// One readable line for an audit entry.
fn audit_summary(kind: &str, who: &str, data: &Value) -> String {
    let recipient = data
        .get("recipientName")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| data.get("recipientEmail").and_then(Value::as_str))
        .unwrap_or(who);
    match kind {
        "DOCUMENT_CREATED" => format!("{who} created the document"),
        "DOCUMENT_SENT" => format!("{who} sent the document"),
        "DOCUMENT_OPENED" => format!("{recipient} opened the document"),
        "DOCUMENT_VIEWED" => format!("{recipient} viewed the document"),
        "DOCUMENT_RECIPIENT_COMPLETED" => format!("{recipient} completed their part"),
        "DOCUMENT_RECIPIENT_REJECTED" => format!("{recipient} declined"),
        "DOCUMENT_FIELD_INSERTED" => format!("{recipient} filled a field"),
        "DOCUMENT_FIELD_UNINSERTED" => format!("{recipient} cleared a field"),
        "DOCUMENT_COMPLETED" => "Everyone signed; the document is complete".to_owned(),
        "DOCUMENT_DELETED" | "DOCUMENT_CANCELLED" | "ENVELOPE_CANCELLED" => {
            format!("{who} voided the document")
        }
        "DOCUMENT_TITLE_UPDATED" => format!("{who} renamed the document"),
        "DOCUMENT_META_UPDATED" => format!("{who} changed the settings"),
        "RECIPIENT_CREATED" => format!("{who} added {recipient}"),
        "RECIPIENT_DELETED" => format!("{who} removed {recipient}"),
        "RECIPIENT_UPDATED" => format!("{who} changed {recipient}"),
        "FIELD_CREATED" => format!("{who} placed a field"),
        "FIELD_DELETED" => format!("{who} removed a field"),
        "FIELD_UPDATED" => format!("{who} moved a field"),
        "EMAIL_SENT" => format!("Email sent to {recipient}"),
        other => {
            let words = other.to_ascii_lowercase().replace('_', " ");
            format!("{who}: {words}")
        }
    }
}

/// The engine's audit log entry, in the contract's words. An entry the engine records with only an account id,
/// such as the document's creation, names `sender`, whose account made it.
pub(crate) fn audit(value: &Value, sender: &Person) -> AuditEntry {
    let kind = text_or_empty(value, "type");
    let by_account = value.get("userId").is_some_and(|id| !id.is_null());
    let mut name = text(value, "name");
    let mut email = text(value, "email");
    if name.is_none() && email.is_none() && by_account {
        name = Some(sender.name.clone());
        email = Some(sender.email.clone());
    }
    let who = name
        .clone()
        .or_else(|| email.clone())
        .unwrap_or_else(|| "Someone".to_owned());
    let data = value.get("data").unwrap_or(&Value::Null);
    AuditEntry {
        at: text_or_empty(value, "createdAt"),
        summary: audit_summary(&kind, &who, data),
        kind,
        actor: AuditActor { name, email },
        ip: text(value, "ipAddress"),
        user_agent: text(value, "userAgent"),
    }
}

/// The checked shape of recipients before they go to the engine.
pub(crate) fn check_recipients(recipients: &[RecipientInput]) -> Result<(), Error> {
    let mut seen = BTreeMap::new();
    for (index, recipient) in recipients.iter().enumerate() {
        let at = format!("recipients[{index}]");
        if recipient.name.trim().is_empty() {
            return Err(invalid(&format!("{at}.name"), "is required"));
        }
        let email = recipient.email.trim().to_ascii_lowercase();
        let plausible = email
            .split_once('@')
            .is_some_and(|(local, host)| !local.is_empty() && host.contains('.'));
        if !plausible {
            return Err(invalid(&format!("{at}.email"), "is not an email address"));
        }
        if seen.insert(email, index).is_some() {
            return Err(invalid(&format!("{at}.email"), "appears twice"));
        }
        if recipient.order.is_some_and(|order| order < 1) {
            return Err(invalid(&format!("{at}.order"), "starts at 1"));
        }
    }
    Ok(())
}

/// The engine's `recipients` for a create call.
pub(crate) fn engine_recipients(recipients: &[RecipientInput]) -> Vec<Value> {
    recipients
        .iter()
        .enumerate()
        .map(|(index, recipient)| {
            let order = recipient
                .order
                .unwrap_or_else(|| i64::try_from(index).unwrap_or_default() + 1);
            json!({
                "email": recipient.email.trim(),
                "name": recipient.name.trim(),
                "role": recipient.role.engine(),
                "signingOrder": order,
            })
        })
        .collect()
}

fn in_page(value: f64) -> bool {
    (0.0..=100.0).contains(&value)
}

/// The engine's `fieldMeta` for `input`: whether it is required, its label, placeholder and choices.
fn field_meta(input: &FieldInput) -> Value {
    let kind = input.kind;
    let mut meta = json!({"type": kind.meta(), "required": input.required.unwrap_or(true)});
    if let Some(label) = input.label.as_deref().filter(|s| !s.trim().is_empty()) {
        set_key(&mut meta, "label", json!(label));
    }
    if let Some(placeholder) = input
        .placeholder
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        set_key(&mut meta, "placeholder", json!(placeholder));
    }
    let choices: Vec<&str> = input
        .options
        .iter()
        .map(|o| o.trim())
        .filter(|o| !o.is_empty())
        .collect();
    match kind {
        FieldType::Checkbox | FieldType::Radio => {
            set_key(
                &mut meta,
                "values",
                choices
                    .iter()
                    .enumerate()
                    .map(|(n, value)| json!({"id": n + 1, "checked": false, "value": value}))
                    .collect::<Value>(),
            );
        }
        FieldType::Dropdown => {
            set_key(
                &mut meta,
                "values",
                choices
                    .iter()
                    .map(|value| json!({"value": value}))
                    .collect::<Value>(),
            );
        }
        FieldType::Signature
        | FieldType::Initials
        | FieldType::Name
        | FieldType::Email
        | FieldType::Date
        | FieldType::Text
        | FieldType::Number => {}
    }
    meta
}

/// The engine's field for `input`, given the recipient id it resolved to.
pub(crate) fn engine_field(
    input: &FieldInput,
    recipient: i64,
    index: usize,
) -> Result<Value, Error> {
    let at = format!("fields[{index}]");
    if input.page < 1 {
        return Err(invalid(&format!("{at}.page"), "starts at 1"));
    }
    for (name, value) in [("x", input.x), ("y", input.y)] {
        if !in_page(value) {
            return Err(invalid(
                &format!("{at}.{name}"),
                "is a percent of the page, 0 to 100",
            ));
        }
    }
    for (name, value) in [("width", input.width), ("height", input.height)] {
        if !(value > 0.0 && value <= 100.0) {
            return Err(invalid(
                &format!("{at}.{name}"),
                "is a percent of the page, above 0 up to 100",
            ));
        }
    }
    if input.x + input.width > 100.5 || input.y + input.height > 100.5 {
        return Err(invalid(&at, "reaches past the edge of the page"));
    }
    let kind = input.kind;
    if kind.has_options() && input.options.iter().all(|o| o.trim().is_empty()) {
        return Err(invalid(
            &format!("{at}.options"),
            "needs at least one choice",
        ));
    }
    let meta = field_meta(input);
    Ok(json!({
        "type": kind.engine(),
        "recipientId": recipient,
        "pageNumber": input.page,
        "pageX": input.x,
        "pageY": input.y,
        "width": input.width,
        "height": input.height,
        "fieldMeta": meta,
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        DocumentStatus, FieldInput, FieldType, Person, RecipientInput, RecipientStatus, Role,
        audit, check_recipients, document, engine_field, engine_recipients, public_link,
        signing_url, summary, template,
    };

    fn owner() -> Person {
        Person {
            person_id: None,
            name: "Ada Lovelace".to_owned(),
            email: "ada@example.com".to_owned(),
        }
    }

    fn engine_document(status: &str, order: &str) -> serde_json::Value {
        json!({
            "id": 7, "title": "Mutual NDA", "status": status, "source": "DOCUMENT", "templateId": null,
            "createdAt": "2026-12-16T10:00:00.000Z", "updatedAt": "2026-12-16T11:00:00.000Z", "completedAt": null,
            "documentMeta": {"signingOrder": order, "distributionMethod": "NONE", "subject": null, "message": "hi"},
            "user": {"id": 3, "name": "Ada Lovelace", "email": "ada@example.com"},
            "recipients": [
                {"id": 2, "name": "Cy", "email": "cy@example.net", "role": "APPROVER", "signingOrder": 2,
                 "signingStatus": "NOT_SIGNED", "readStatus": "NOT_OPENED", "token": "tok-cy"},
                {"id": 1, "name": "Bob", "email": "bob@example.net", "role": "SIGNER", "signingOrder": 1,
                 "signingStatus": "NOT_SIGNED", "readStatus": "OPENED", "token": "tok-bob"},
                {"id": 3, "name": "Dee", "email": "dee@example.net", "role": "CC", "signingOrder": 3,
                 "signingStatus": "NOT_SIGNED", "readStatus": "NOT_OPENED", "token": "tok-dee"}
            ],
            "fields": [
                {"id": 11, "recipientId": 1, "type": "CHECKBOX", "page": 2, "positionX": "15.5", "positionY": 76,
                 "width": "30", "height": "6", "inserted": true, "customText": "I agree",
                 "fieldMeta": {"type": "checkbox", "required": false, "label": "Terms",
                               "values": [{"id": 1, "checked": true, "value": "I agree"}]}}
            ]
        })
    }

    #[test]
    fn a_sequential_document_shows_who_waits_and_their_links() {
        let doc = document(
            &engine_document("PENDING", "SEQUENTIAL"),
            &owner(),
            Some("https://sign.example.com/"),
        );
        assert_eq!(doc.id, "7");
        assert_eq!(doc.status, DocumentStatus::Pending);
        let names: Vec<_> = doc.recipients.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, ["Bob", "Cy", "Dee"]);
        let statuses: Vec<_> = doc.recipients.iter().map(|r| r.status).collect();
        assert_eq!(
            statuses,
            [
                RecipientStatus::Viewed,
                RecipientStatus::Waiting,
                RecipientStatus::Waiting
            ]
        );
        assert_eq!(
            doc.recipients[0].signing_url.as_deref(),
            Some("https://sign.example.com/sign/tok-bob")
        );
        assert_eq!(doc.recipients[2].signing_url, None, "a copy gets no link");
        assert_eq!(doc.message.as_deref(), Some("hi"));
        let field = &doc.fields[0];
        assert_eq!(field.kind, FieldType::Checkbox);
        assert_eq!((field.page, field.x, field.y), (2, 15.5, 76.0));
        assert_eq!(field.options, ["I agree"]);
        assert_eq!(field.value.as_deref(), Some("I agree"));
        assert!(!field.required);
        assert_eq!(field.label.as_deref(), Some("Terms"));
    }

    #[test]
    fn drafts_have_no_links_and_parallel_documents_nobody_waiting() {
        let draft = document(
            &engine_document("DRAFT", "PARALLEL"),
            &owner(),
            Some("https://s"),
        );
        assert!(draft.recipients.iter().all(|r| r.signing_url.is_none()));
        assert!(
            draft
                .recipients
                .iter()
                .all(|r| r.status == RecipientStatus::Draft)
        );
        let sent = summary(&engine_document("PENDING", "PARALLEL"), &owner());
        assert!(
            sent.recipients
                .iter()
                .filter(|r| r.role != Role::Cc)
                .all(|r| r.status != RecipientStatus::Waiting)
        );
        assert_eq!(sent.source, "upload");
        assert_eq!(sent.sender.email, "ada@example.com");
        for (engine, status) in [
            ("COMPLETED", DocumentStatus::Completed),
            ("REJECTED", DocumentStatus::Declined),
            ("CANCELLED", DocumentStatus::Voided),
        ] {
            assert_eq!(DocumentStatus::of(engine), status);
            assert_eq!(status.engine(), engine);
        }
        assert_eq!(signing_url(None, "t"), None);
        assert_eq!(signing_url(Some("https://a"), ""), None);
    }

    #[test]
    fn templates_carry_their_public_link() {
        let value = json!({"id": 4, "title": "Volunteer form", "templateMeta": {"signingOrder": "SEQUENTIAL"},
            "directLink": {"token": "dl1", "enabled": true, "directTemplateRecipientId": 9},
            "recipients": [{"id": 9, "name": "", "email": "", "role": "SIGNER", "signingOrder": 1}], "fields": []});
        let t = template(&value, Some("https://sign.example.com"));
        let link = t.public_link.unwrap();
        assert_eq!(link.url, "https://sign.example.com/d/dl1");
        assert!(link.enabled);
        assert_eq!(link.recipient_id, "9");
        assert_eq!(t.recipients[0].role, Role::Signer);
        assert_eq!(public_link(&json!({"directLink": null}), None), None);
    }

    #[test]
    fn audit_entries_read_as_sentences() {
        let entry = audit(
            &json!({"type": "DOCUMENT_RECIPIENT_COMPLETED", "createdAt": "t",
            "name": "Bob", "email": "bob@example.net", "ipAddress": "203.0.113.9",
            "data": {"recipientName": "Bob Ray"}}),
            &owner(),
        );
        assert_eq!(entry.summary, "Bob Ray completed their part");
        assert_eq!(entry.ip.as_deref(), Some("203.0.113.9"));
        let other = audit(
            &json!({"type": "SOMETHING_NEW", "createdAt": "t"}),
            &owner(),
        );
        assert_eq!(other.summary, "Someone: something new");
        let created = audit(
            &json!({"type": "DOCUMENT_CREATED", "createdAt": "t", "userId": 3, "name": null}),
            &owner(),
        );
        assert_eq!(created.summary, "Ada Lovelace created the document");
    }

    fn input(kind: FieldType) -> FieldInput {
        FieldInput {
            id: None,
            recipient_id: Some("1".to_owned()),
            recipient_email: None,
            kind,
            page: 1,
            x: 10.0,
            y: 20.0,
            width: 30.0,
            height: 5.0,
            required: None,
            label: Some("Choose".to_owned()),
            placeholder: None,
            options: vec!["A".to_owned(), " ".to_owned(), "B".to_owned()],
        }
    }

    #[test]
    fn fields_go_to_the_engine_with_their_choices_and_are_checked() {
        let radio = engine_field(&input(FieldType::Radio), 5, 0).unwrap();
        assert_eq!(radio["type"], "RADIO");
        assert_eq!(radio["recipientId"], 5);
        assert_eq!(radio["fieldMeta"]["values"][1]["value"], "B");
        assert_eq!(radio["fieldMeta"]["required"], true);
        let dropdown = engine_field(&input(FieldType::Dropdown), 5, 0).unwrap();
        assert_eq!(
            dropdown["fieldMeta"]["values"],
            json!([{"value": "A"}, {"value": "B"}])
        );
        let mut empty = input(FieldType::Checkbox);
        empty.options = vec![];
        assert!(
            engine_field(&empty, 5, 3)
                .unwrap_err()
                .to_string()
                .contains("fields[3].options")
        );
        let mut off = input(FieldType::Signature);
        off.x = 90.0;
        assert!(
            engine_field(&off, 5, 0)
                .unwrap_err()
                .to_string()
                .contains("edge")
        );
        let mut zero = input(FieldType::Text);
        zero.height = 0.0;
        assert!(engine_field(&zero, 5, 0).is_err());
        let mut page = input(FieldType::Date);
        page.page = 0;
        assert!(engine_field(&page, 5, 0).is_err());
    }

    #[test]
    fn recipients_are_checked_and_numbered() {
        let r = |email: &str| RecipientInput {
            id: None,
            name: "N".to_owned(),
            email: email.to_owned(),
            role: Role::Signer,
            order: None,
        };
        assert!(check_recipients(&[r("a@example.com"), r("b@example.com")]).is_ok());
        assert!(check_recipients(&[r("a@example.com"), r("A@example.com")]).is_err());
        assert!(check_recipients(&[r("nope")]).is_err());
        let engine = engine_recipients(&[r("a@example.com"), r("b@example.com")]);
        assert_eq!(engine[1]["signingOrder"], 2);
        assert_eq!(engine[0]["role"], "SIGNER");
    }
}
