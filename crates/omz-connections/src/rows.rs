use chrono::{DateTime, Utc};
use sqlx::FromRow;
use uuid::Uuid;

#[derive(Debug, FromRow)]
pub(crate) struct ConnectionRow {
    pub id: Uuid,
    pub name: String,
    pub slug: String,
    pub description: String,
    pub base_url: String,
    pub auth_kind: String,
    pub auth_parameter: Option<String>,
    pub secret_ciphertext: Option<Vec<u8>>,
}

#[derive(Debug, FromRow)]
pub(crate) struct RequestRow {
    pub id: Uuid,
    pub requester: Uuid,
    pub connection_id: Uuid,
    pub connection_slug: String,
    pub level: String,
    pub reason: String,
    pub status: String,
    pub decided_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
}

#[derive(Debug, FromRow)]
pub(crate) struct GrantRow {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub connection_slug: String,
    pub target_kind: String,
    pub target_id: Uuid,
    pub level: String,
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, FromRow)]
pub(crate) struct CallRow {
    pub actor_id: Uuid,
    pub connection_slug: String,
    pub method: String,
    pub path: String,
    pub status: i32,
    pub duration_ms: i64,
    pub created_at: DateTime<Utc>,
}
