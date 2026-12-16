use std::collections::HashMap;

use axum::http::StatusCode;
use omz_core::{Actor, Error, PersonRef, Result};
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

/// Names of the given people from People, keyed by id; ids People does not know are left out.
pub(crate) async fn people(
    pool: &PgPool,
    ids: impl IntoIterator<Item = Uuid>,
) -> Result<HashMap<Uuid, PersonRef>> {
    let ids = ids.into_iter().collect::<Vec<_>>();
    let rows = sqlx::query_as::<_, (Uuid, String, String)>(
        "SELECT id, email, name FROM omz.people WHERE id = ANY($1)",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, email, name)| (id, PersonRef { id, email, name }))
        .collect())
}

pub(crate) async fn space_by_key(pool: &PgPool, key: &str, actor: &Actor) -> Result<Uuid> {
    let id = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM omz.docs_v1_spaces WHERE key = $1 AND \
         (visibility = 'everyone' OR created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = docs_v1_spaces.id AND m.person_id = $2) OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = docs_v1_spaces.id AND g.group_key = ANY($3)))",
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
        "SELECT s.id FROM omz.docs_v1_pages p JOIN omz.docs_v1_spaces s ON s.id = p.space_id \
         WHERE p.id = $1 AND ($5 OR p.deleted_at IS NULL) AND \
         (s.visibility = 'everyone' OR s.created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $2) OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($3)))",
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
    if space_visible(pool, id, actor).await? {
        Ok(())
    } else {
        Err(Error::NotFound { what: "space" })
    }
}

pub(crate) async fn space_visible(pool: &PgPool, id: Uuid, actor: &Actor) -> Result<bool> {
    let visible = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM omz.docs_v1_spaces s WHERE s.id = $1 AND \
         (s.visibility = 'everyone' OR s.created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $2) OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($3))))",
    )
    .bind(id)
    .bind(actor.person())
    .bind(role_keys(actor))
    .bind(actor.can("admin") || actor.can("docs:admin"))
    .fetch_one(pool)
    .await?;
    Ok(visible)
}

/// Allows a change in a space the actor can see. A space open to everyone allows it.
/// A members-only space needs its creator, a write member, or a role listed as a write group.
pub(crate) async fn require_space_write(pool: &PgPool, id: Uuid, actor: &Actor) -> Result<()> {
    let allowed = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM omz.docs_v1_spaces s WHERE s.id = $1 AND \
         (s.visibility = 'everyone' OR s.created_by = $2 OR $4 OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $2 AND m.level = 'write') OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($3) AND g.level = 'write')))",
    )
    .bind(id)
    .bind(actor.person())
    .bind(role_keys(actor))
    .bind(is_docs_admin(actor))
    .fetch_one(pool)
    .await?;
    if allowed {
        Ok(())
    } else {
        Err(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "docs_read_only",
            message: "you can read this space but not change it".to_owned(),
            hint: "Ask a Docs admin or the space's creator for write access.",
        })
    }
}

/// Allows changing who may use a space: Docs admins and the space's creator.
pub(crate) async fn require_space_manager(pool: &PgPool, id: Uuid, actor: &Actor) -> Result<()> {
    if is_docs_admin(actor) {
        return Ok(());
    }
    let creator =
        sqlx::query_scalar::<_, Uuid>("SELECT created_by FROM omz.docs_v1_spaces WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await?;
    if actor.person() == Some(creator) {
        Ok(())
    } else {
        require_admin(actor)
    }
}

pub(crate) fn is_docs_admin(actor: &Actor) -> bool {
    actor.can("admin") || actor.can("docs:admin")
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

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use omz_core::{Actor, Error};
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::{format_content, require_admin, require_read, require_write};
    use crate::model::Format;

    fn actor(roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::now_v7(),
            email: "reader@example.org".to_owned(),
            roles: roles.iter().map(|role| (*role).to_owned()).collect(),
        }
    }

    fn text_document(text: &str) -> Value {
        json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]})
    }

    #[test]
    fn permission_checks_accept_each_granted_level_and_reject_others() {
        assert!(require_read(&actor(&["docs:read"])).is_ok());
        assert!(require_read(&actor(&["docs:write"])).is_ok());
        assert!(require_read(&actor(&["docs:admin"])).is_ok());
        assert!(require_read(&actor(&[])).is_err());

        assert!(require_write(&actor(&["docs:write"])).is_ok());
        assert!(require_write(&actor(&["docs:admin"])).is_ok());
        assert!(require_write(&actor(&["docs:read"])).is_err());
        assert!(require_admin(&actor(&["docs:admin"])).is_ok());
        assert!(require_admin(&actor(&["docs:write"])).is_err());
    }

    #[test]
    fn content_formatting_checks_markdown_json_and_byte_boundaries() {
        let (markdown, plain) = format_content(
            Format::Markdown,
            Value::String("# Heading\n\n**text**".to_owned()),
        )
        .unwrap();
        assert_eq!(markdown["content"][0]["type"], "heading");
        assert_eq!(plain, "Heading text");
        assert!(format_content(Format::Markdown, json!({"type":"doc"})).is_err());
        assert!(format_content(Format::Json, json!({"type":"paragraph"})).is_err());
        let doc = json!({"type":"doc","content":[]});
        assert_eq!(format_content(Format::Json, doc.clone()).unwrap().0, doc);

        let empty = text_document("");
        let overhead = serde_json::to_vec(&empty).unwrap().len();
        let maximum_bytes = 2_097_152;
        let exact = text_document(&"x".repeat(maximum_bytes - overhead));
        assert_eq!(serde_json::to_vec(&exact).unwrap().len(), maximum_bytes);
        assert!(format_content(Format::Json, exact).is_ok());
        let over = text_document(&"x".repeat(maximum_bytes - overhead + 1));
        assert!(matches!(
            format_content(Format::Json, over),
            Err(Error::Domain {
                status: StatusCode::PAYLOAD_TOO_LARGE,
                code: "docs_content_too_large",
                ..
            })
        ));
    }
}
