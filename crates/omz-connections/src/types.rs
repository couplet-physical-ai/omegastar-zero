use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AuthKind {
    Bearer,
    Header,
    Basic,
    Query,
    None,
}

impl AuthKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::Header => "header",
            Self::Basic => "basic",
            Self::Query => "query",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AccessLevel {
    Read,
    Write,
}

impl AccessLevel {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TargetKind {
    Person,
    Group,
}

impl TargetKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Group => "group",
        }
    }
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct ConnectionSummary {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) slug: String,
    pub(crate) description: String,
    pub(crate) base_url: String,
    pub(crate) auth_kind: AuthKind,
    pub(crate) auth_parameter: Option<String>,
    pub(crate) secret_set: bool,
    pub(crate) my_access: Option<AccessLevel>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct ConnectionCatalog {
    pub(crate) items: Vec<ConnectionSummary>,
    /// The whole catalogue comes in one answer, so this is always null.
    pub(crate) next_cursor: Option<String>,
    pub(crate) can_admin: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct ConnectionInput {
    pub(crate) name: String,
    pub(crate) slug: String,
    pub(crate) description: String,
    pub(crate) base_url: String,
    pub(crate) auth_kind: AuthKind,
    pub(crate) auth_parameter: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct ProxyCallInput {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) query: Option<String>,
    pub(crate) body: Option<String>,
    pub(crate) content_type: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct SecretInput {
    pub(crate) secret: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct AccessRequest {
    pub(crate) id: Uuid,
    pub(crate) requester: Uuid,
    pub(crate) connection_id: Uuid,
    pub(crate) connection_slug: String,
    pub(crate) level: AccessLevel,
    pub(crate) reason: String,
    pub(crate) status: String,
    pub(crate) decided_by: Option<Uuid>,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) decided_at: Option<DateTime<Utc>>,
    pub(crate) can_decide: bool,
    /// The caller made it and it is still pending, so they may withdraw it.
    pub(crate) can_withdraw: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct RequestInput {
    pub(crate) connection_slug: String,
    pub(crate) level: AccessLevel,
    pub(crate) reason: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct ApprovalInput {
    pub(crate) level: Option<AccessLevel>,
    pub(crate) expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct GrantInput {
    pub(crate) connection_slug: String,
    pub(crate) target_kind: TargetKind,
    pub(crate) target_id: Uuid,
    pub(crate) level: AccessLevel,
    pub(crate) expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct AccessGrant {
    pub(crate) id: Uuid,
    pub(crate) connection_id: Uuid,
    pub(crate) connection_slug: String,
    pub(crate) target_kind: TargetKind,
    pub(crate) target_id: Uuid,
    pub(crate) level: AccessLevel,
    pub(crate) expires_at: Option<DateTime<Utc>>,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) revoked_at: Option<DateTime<Utc>>,
    pub(crate) can_revoke: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct ApproverSet {
    pub(crate) people: Vec<Uuid>,
    pub(crate) groups: Vec<Uuid>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct Approver {
    pub(crate) target_kind: TargetKind,
    pub(crate) target_id: Uuid,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct MyAccess {
    pub(crate) connection_id: Uuid,
    pub(crate) connection_slug: String,
    pub(crate) connection_name: String,
    pub(crate) level: AccessLevel,
    pub(crate) expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct CallEntry {
    pub(crate) actor_id: Uuid,
    pub(crate) connection_slug: String,
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) status: u16,
    pub(crate) duration_ms: i64,
    pub(crate) created_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct RequestFilter {
    pub(crate) status: Option<String>,
}

/// Approvers of a service, in the list shape `{items, next_cursor}`; `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct ApproverPage {
    pub(crate) items: Vec<Approver>,
    pub(crate) next_cursor: Option<String>,
}

/// Visible access requests, newest first; `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct RequestPage {
    pub(crate) items: Vec<AccessRequest>,
    pub(crate) next_cursor: Option<String>,
}

/// Visible access grants, newest first; `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct GrantPage {
    pub(crate) items: Vec<AccessGrant>,
    pub(crate) next_cursor: Option<String>,
}

/// The caller's active access per service; `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct MyAccessPage {
    pub(crate) items: Vec<MyAccess>,
    pub(crate) next_cursor: Option<String>,
}

/// Recent proxy calls, newest first; `next_cursor` is always null.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct CallPage {
    pub(crate) items: Vec<CallEntry>,
    pub(crate) next_cursor: Option<String>,
}
