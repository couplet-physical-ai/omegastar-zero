use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::FromRow;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    Everyone,
    Members,
}

impl Visibility {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Everyone => "everyone",
            Self::Members => "members",
        }
    }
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
    pub members: Vec<Uuid>,
    /// Identity role names used as group membership for this space.
    #[serde(default)]
    pub groups: Vec<String>,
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
    pub members: Vec<Uuid>,
    /// Identity role names used as group membership for this space.
    #[serde(default)]
    pub groups: Vec<String>,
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

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PageView {
    pub page: Page,
    pub format: Format,
    pub markdown: Option<String>,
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

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{ContentInput, Format, Visibility};

    #[test]
    fn visibility_values_are_stored_as_their_names() {
        assert_eq!(Visibility::Everyone.as_str(), "everyone");
        assert_eq!(Visibility::Members.as_str(), "members");
    }

    #[test]
    fn content_input_infers_format_and_honors_an_explicit_override() {
        let (format, markdown) = ContentInput::Markdown("text".to_owned()).into_parts(None);
        assert_eq!(format, Format::Markdown);
        assert_eq!(markdown, Value::String("text".to_owned()));
        let (format, document) =
            ContentInput::Json(json!({"type":"doc","content":[]})).into_parts(None);
        assert_eq!(format, Format::Json);
        assert_eq!(document["type"], "doc");
        let (format, content) =
            ContentInput::Markdown("text".to_owned()).into_parts(Some(Format::Json));
        assert_eq!(format, Format::Json);
        assert_eq!(content, Value::String("text".to_owned()));
    }
}
