use axum::http::StatusCode;
use omz_core::{Actor, Error, Result};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use crate::markdown;
use crate::model::Format;

pub(crate) const MAX_CONTENT_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(crate) enum PageStatus {
    Current,
    Trash,
}

pub(crate) fn require_read(actor: &Actor) -> Result<()> {
    if actor.can("docs:read") || actor.can("docs:write") || actor.can("docs:admin") {
        Ok(())
    } else {
        actor.require("docs:read")
    }
}

pub(crate) fn require_write(actor: &Actor) -> Result<()> {
    if actor.can("docs:write") || actor.can("docs:admin") {
        Ok(())
    } else {
        actor.require("docs:write")
    }
}

pub(crate) fn require_admin(actor: &Actor) -> Result<()> {
    actor.require("docs:admin")
}

pub(crate) fn person_id(actor: &Actor) -> Result<Uuid> {
    actor.person().ok_or(Error::Unauthorized)
}

pub(crate) async fn space_by_key(pool: &PgPool, key: &str, actor: &Actor) -> Result<Uuid> {
    let id = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM omz.docs_spaces WHERE key = $1 AND \
         (visibility = 'everyone' OR created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = docs_spaces.id AND m.person_id = $2) OR \
          EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = docs_spaces.id AND g.group_key = ANY($3)))",
    )
    .bind(key)
    .bind(actor.person())
    .bind(role_keys(actor))
    .bind(actor.can("admin") || actor.can("docs:admin"))
    .fetch_optional(pool)
    .await?;
    id.ok_or(Error::NotFound { what: "space" })
}

pub(crate) async fn page_space(
    pool: &PgPool,
    page_id: Uuid,
    actor: &Actor,
    status: PageStatus,
) -> Result<Uuid> {
    let space_id = sqlx::query_scalar::<_, Uuid>(
        "SELECT s.id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.id = $1 AND ($5 OR p.deleted_at IS NULL) AND \
         (s.visibility = 'everyone' OR s.created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $2) OR \
          EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($3)))",
    )
    .bind(page_id)
    .bind(actor.person())
    .bind(role_keys(actor))
    .bind(actor.can("admin") || actor.can("docs:admin"))
    .bind(matches!(status, PageStatus::Trash))
    .fetch_optional(pool)
    .await?;
    space_id.ok_or(Error::NotFound { what: "page" })
}

pub(crate) async fn space_id(pool: &PgPool, id: Uuid, actor: &Actor) -> Result<()> {
    let visible = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM omz.docs_spaces s WHERE s.id = $1 AND \
         (s.visibility = 'everyone' OR s.created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $2) OR \
          EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($3))))",
    )
    .bind(id)
    .bind(actor.person())
    .bind(role_keys(actor))
    .bind(actor.can("admin") || actor.can("docs:admin"))
    .fetch_one(pool)
    .await?;
    if visible {
        Ok(())
    } else {
        Err(Error::NotFound { what: "space" })
    }
}

pub(crate) fn format_content(format: Format, content: Value) -> Result<(Value, String)> {
    let document = match format {
        Format::Markdown => {
            let markdown = content
                .as_str()
                .ok_or_else(|| invalid_content("markdown content must be a string"))?;
            markdown::from_markdown(markdown)
        }
        Format::Json => {
            if content.get("type").and_then(Value::as_str) != Some("doc")
                || !content.get("content").is_some_and(Value::is_array)
            {
                return Err(invalid_content(
                    "JSON content must be a ProseMirror doc with a content array",
                ));
            }
            content
        }
    };
    let encoded = serde_json::to_vec(&document)?;
    if encoded.len() > MAX_CONTENT_BYTES {
        return Err(Error::Domain {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "docs_content_too_large",
            message: "page content exceeds the 2 MiB limit".to_owned(),
            hint: "Reduce the page content and retry.",
        });
    }
    let plain = markdown::plain_text(&document);
    Ok((document, plain))
}

pub(crate) fn validate_title(title: &str) -> Result<()> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 500 {
        return Err(Error::BadRequest {
            code: "invalid_title",
            message: "title must contain 1 to 500 characters".to_owned(),
        });
    }
    Ok(())
}

pub(crate) fn role_keys(actor: &Actor) -> Vec<String> {
    match actor {
        Actor::User { roles, .. } => roles.clone(),
        Actor::ApiKey { scopes, .. } => scopes.clone(),
        Actor::Anonymous | Actor::Setup => Vec::new(),
    }
}

pub(crate) fn invalid_content(message: &str) -> Error {
    Error::BadRequest {
        code: "invalid_content",
        message: message.to_owned(),
    }
}
