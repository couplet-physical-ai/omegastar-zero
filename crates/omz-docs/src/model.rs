use chrono::{DateTime, Utc};
use omz_core::PersonRef;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::FromRow;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

/// A whole list in the shape every list has, `{"items":[…],"next_cursor":null}`.
/// These lists are not paged, so `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Items<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Items<T> {
    pub fn all(items: Vec<T>) -> Self {
        Self {
            items,
            next_cursor: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    Everyone,
    Members,
}

impl Visibility {
    pub(crate) fn parse(visibility: &str) -> Self {
        if visibility == "members" {
            Self::Members
        } else {
            Self::Everyone
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Everyone => "everyone",
            Self::Members => "members",
        }
    }
}

/// What a member or group may do in a members-only space.
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AccessLevel {
    Read,
    #[default]
    Write,
}

impl AccessLevel {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }

    pub(crate) fn parse(level: &str) -> Self {
        if level == "read" {
            Self::Read
        } else {
            Self::Write
        }
    }
}

/// A person given access to a space: a bare id means write access.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(untagged)]
pub enum MemberWrite {
    Id(Uuid),
    Level {
        person_id: Uuid,
        #[serde(default)]
        level: AccessLevel,
    },
}

impl MemberWrite {
    pub(crate) fn parts(&self) -> (Uuid, AccessLevel) {
        match self {
            Self::Id(id) => (*id, AccessLevel::Write),
            Self::Level { person_id, level } => (*person_id, *level),
        }
    }
}

/// A group (an identity role name) given access to a space: a bare key means write access.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(untagged)]
pub enum GroupWrite {
    Key(String),
    Level {
        key: String,
        #[serde(default)]
        level: AccessLevel,
    },
}

impl GroupWrite {
    pub(crate) fn parts(&self) -> (&str, AccessLevel) {
        match self {
            Self::Key(key) => (key.as_str(), AccessLevel::Write),
            Self::Level { key, level } => (key.as_str(), *level),
        }
    }
}

/// Who may open a space and what they may do there.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SpaceAccess {
    pub visibility: Visibility,
    pub members: Vec<SpaceMember>,
    pub groups: Vec<SpaceGroup>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SpaceMember {
    pub person_id: Uuid,
    pub level: AccessLevel,
    /// The person from People, when People knows the id.
    #[schema(value_type = Option<PersonRefSchema>)]
    pub person: Option<PersonRef>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SpaceGroup {
    pub key: String,
    pub level: AccessLevel,
}

/// A template's new title and description.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TemplatePatch {
    pub title: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct Space {
    pub id: Uuid,
    pub key: String,
    pub name: String,
    pub description: String,
    pub icon: Option<String>,
    pub visibility: String,
    pub created_by: Uuid,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SpaceWrite {
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub icon: Option<String>,
    pub visibility: Visibility,
    #[serde(default)]
    pub members: Vec<MemberWrite>,
    /// Identity role names used as group membership for this space.
    #[serde(default)]
    pub groups: Vec<GroupWrite>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SpaceDetailsWrite {
    pub name: String,
    pub description: String,
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SpaceAccessWrite {
    pub visibility: Visibility,
    #[serde(default)]
    pub members: Vec<MemberWrite>,
    /// Identity role names used as group membership for this space.
    #[serde(default)]
    pub groups: Vec<GroupWrite>,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct Page {
    pub id: Uuid,
    pub space_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub position: i64,
    pub title: String,
    #[schema(value_type = Object)]
    pub content: Value,
    pub plain_text: String,
    pub created_by: Uuid,
    pub updated_by: Uuid,
    pub updated_at: DateTime<Utc>,
    pub version: i32,
    pub deleted_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    #[default]
    Json,
    Markdown,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(untagged)]
pub enum ContentInput {
    Markdown(String),
    Json(Value),
}

impl ContentInput {
    pub(crate) fn into_parts(self, format: Option<Format>) -> (Format, Value) {
        let inferred_format = match &self {
            Self::Markdown(_) => Format::Markdown,
            Self::Json(_) => Format::Json,
        };
        let content = match self {
            Self::Markdown(value) => Value::String(value),
            Self::Json(value) => value,
        };
        (format.unwrap_or(inferred_format), content)
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PageWrite {
    pub title: String,
    pub parent_id: Option<Uuid>,
    pub position: Option<i64>,
    pub format: Option<Format>,
    pub content: ContentInput,
    pub version: Option<i32>,
}

/// A person shown as an author: People's id, email and name. The photo is at `/api/v1/people/{id}/photo`.
#[derive(Debug, Clone, ToSchema)]
#[schema(as = PersonRef)]
pub struct PersonRefSchema {
    pub id: Uuid,
    pub email: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PageView {
    pub page: Page,
    pub format: Format,
    pub markdown: Option<String>,
    /// Who saved the current version, when People knows them.
    #[schema(value_type = Option<PersonRefSchema>)]
    pub last_editor: Option<PersonRef>,
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct PageQuery {
    pub format: Option<Format>,
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SearchQuery {
    pub q: String,
    pub space: Option<String>,
    pub limit: Option<i64>,
    /// Opaque `next_cursor` of the previous page.
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SearchPage {
    pub items: Vec<SearchHit>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MovePage {
    pub parent_id: Option<Uuid>,
    pub position: i64,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct Revision {
    pub page_id: Uuid,
    pub version: i32,
    pub title: String,
    #[schema(value_type = Object)]
    pub content: Value,
    pub author_id: Uuid,
    pub created_at: DateTime<Utc>,
    /// True for the page's current version, listed first.
    #[sqlx(default)]
    pub current: bool,
    #[sqlx(skip)]
    #[schema(value_type = Option<PersonRefSchema>)]
    pub author: Option<PersonRef>,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct Comment {
    pub id: Uuid,
    pub page_id: Uuid,
    pub anchor_text: Option<String>,
    pub body: String,
    pub author_id: Uuid,
    pub resolved: bool,
    pub created_at: DateTime<Utc>,
    #[sqlx(skip)]
    #[schema(value_type = Option<PersonRefSchema>)]
    pub author: Option<PersonRef>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CommentWrite {
    pub anchor_text: Option<String>,
    pub body: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CommentResolve {
    pub resolved: bool,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct SearchHit {
    pub id: Uuid,
    pub space_key: String,
    pub parent_id: Option<Uuid>,
    pub title: String,
    pub excerpt: String,
    pub rank: f32,
    pub version: i32,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct RecentPage {
    pub id: Uuid,
    pub space_key: String,
    pub title: String,
    pub viewed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct Template {
    pub id: Uuid,
    pub space_id: Uuid,
    pub title: String,
    pub description: String,
    #[schema(value_type = Object)]
    pub content: Value,
    pub created_by: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TemplateWrite {
    pub page_id: Uuid,
    pub title: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TemplateUse {
    pub title: String,
    pub parent_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, ToSchema, FromRow)]
pub struct Attachment {
    pub id: Uuid,
    pub page_id: Uuid,
    pub file_name: String,
    pub content_type: String,
    pub size: i32,
    pub uploaded_by: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, ToSchema)]
pub struct AttachmentUploadForm {
    #[schema(value_type = String, format = Binary)]
    pub file: String,
}
