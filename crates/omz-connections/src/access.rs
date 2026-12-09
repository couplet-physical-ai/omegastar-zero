use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Error, Result};
use omz_identity::kc::Keycloak;
use sqlx::FromRow;
use tokio::sync::Mutex;
use tokio::time::Instant;
use uuid::Uuid;

use crate::types::AccessLevel;

type GroupCache = Mutex<HashMap<Uuid, GroupCacheEntry>>;

#[derive(Debug)]
struct GroupCacheEntry {
    expires_at: Instant,
    groups: Vec<Uuid>,
}

static GROUP_CACHE: OnceLock<GroupCache> = OnceLock::new();

#[derive(Debug, FromRow)]
struct GrantAccess {
    level: String,
    expires_at: Option<DateTime<Utc>>,
}

pub(crate) async fn effective_level(
    state: &AppState,
    actor: &Actor,
    connection_id: Uuid,
) -> Result<Option<AccessLevel>> {
    let Some(person) = actor.person() else {
        return Ok(None);
    };
    let direct: Vec<GrantAccess> = sqlx::query_as(
        "SELECT level, expires_at FROM omz.connections_grants \
         WHERE connection_id = $1 AND target_kind = 'person' AND target_id = $2 \
         AND revoked_at IS NULL",
    )
    .bind(connection_id)
    .bind(person)
    .fetch_all(state.db()?.pool())
    .await?;
    let now = Utc::now();
    if has_level(&direct, "write", now) {
        return Ok(Some(AccessLevel::Write));
    }
    let groups = group_ids(state, person).await?;
    let grouped: Vec<GrantAccess> = sqlx::query_as(
        "SELECT level, expires_at FROM omz.connections_grants \
         WHERE connection_id = $1 AND target_kind = 'group' AND target_id = ANY($2) \
         AND revoked_at IS NULL",
    )
    .bind(connection_id)
    .bind(groups)
    .fetch_all(state.db()?.pool())
    .await?;
    if has_level(&grouped, "write", now) {
        return Ok(Some(AccessLevel::Write));
    }
    Ok(
        (has_level(&direct, "read", now) || has_level(&grouped, "read", now))
            .then_some(AccessLevel::Read),
    )
}

pub(crate) async fn has_access(
    state: &AppState,
    actor: &Actor,
    connection_id: Uuid,
    required: AccessLevel,
) -> Result<bool> {
    let Some(person) = actor.person() else {
        return Ok(false);
    };
    let direct: Vec<GrantAccess> = sqlx::query_as(
        "SELECT level, expires_at FROM omz.connections_grants \
         WHERE connection_id = $1 AND target_kind = 'person' AND target_id = $2 \
         AND revoked_at IS NULL",
    )
    .bind(connection_id)
    .bind(person)
    .fetch_all(state.db()?.pool())
    .await?;
    let now = Utc::now();
    let has_direct = match required {
        AccessLevel::Read => has_level(&direct, "read", now) || has_level(&direct, "write", now),
        AccessLevel::Write => has_level(&direct, "write", now),
    };
    if has_direct {
        return Ok(true);
    }
    let groups = group_ids(state, person).await?;
    let grouped: Vec<GrantAccess> = sqlx::query_as(
        "SELECT level, expires_at FROM omz.connections_grants \
         WHERE connection_id = $1 AND target_kind = 'group' AND target_id = ANY($2) \
         AND revoked_at IS NULL",
    )
    .bind(connection_id)
    .bind(groups)
    .fetch_all(state.db()?.pool())
    .await?;
    Ok(match required {
        AccessLevel::Read => has_level(&grouped, "read", now) || has_level(&grouped, "write", now),
        AccessLevel::Write => has_level(&grouped, "write", now),
    })
}

pub(crate) async fn is_approver(
    state: &AppState,
    actor: &Actor,
    connection_id: Uuid,
) -> Result<bool> {
    if actor.can("connections:admin") {
        return Ok(true);
    }
    let Some(person) = actor.person() else {
        return Ok(false);
    };
    let direct: Option<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM omz.connections_approvers \
         WHERE connection_id = $1 AND target_kind = 'person' AND target_id = $2",
    )
    .bind(connection_id)
    .bind(person)
    .fetch_optional(state.db()?.pool())
    .await?;
    if direct.is_some() {
        return Ok(true);
    }
    let groups = group_ids(state, person).await?;
    let grouped: Option<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM omz.connections_approvers \
         WHERE connection_id = $1 AND target_kind = 'group' AND target_id = ANY($2) LIMIT 1",
    )
    .bind(connection_id)
    .bind(groups)
    .fetch_optional(state.db()?.pool())
    .await?;
    Ok(grouped.is_some())
}

pub(crate) async fn group_ids(state: &AppState, person: Uuid) -> Result<Vec<Uuid>> {
    let cache = GROUP_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let now = Instant::now();
    {
        let cached = cache.lock().await;
        if let Some(entry) = cached.get(&person)
            && cache_is_fresh(entry.expires_at, now)
        {
            return Ok(entry.groups.clone());
        }
    }
    let keycloak = Keycloak::new(state).await?;
    let groups = keycloak
        .user_groups(person)
        .await?
        .into_iter()
        .map(|group| group.id)
        .collect::<Vec<_>>();
    let expires_at = cache_expiry(now);
    let mut cached = cache.lock().await;
    cached.retain(|_, entry| cache_is_fresh(entry.expires_at, now));
    cached.insert(
        person,
        GroupCacheEntry {
            expires_at,
            groups: groups.clone(),
        },
    );
    Ok(groups)
}

fn has_level(grants: &[GrantAccess], level: &str, now: DateTime<Utc>) -> bool {
    grants
        .iter()
        .any(|grant| grant.level == level && grant.expires_at.is_none_or(|expiry| expiry > now))
}

fn cache_expiry(now: Instant) -> Instant {
    now + Duration::from_secs(60)
}

fn cache_is_fresh(expires_at: Instant, now: Instant) -> bool {
    expires_at > now
}

#[cfg(test)]
pub(crate) async fn cache_groups_for_test(person: Uuid, groups: Vec<Uuid>) {
    let cache = GROUP_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    cache.lock().await.insert(
        person,
        GroupCacheEntry {
            expires_at: cache_expiry(Instant::now()),
            groups,
        },
    );
}

pub(crate) fn require_person(actor: &Actor) -> Result<Uuid> {
    actor.person().ok_or(Error::Unauthorized)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use chrono::{Duration as ChronoDuration, Utc};
    use tokio::time::Instant;

    use super::{GrantAccess, cache_expiry, cache_is_fresh, has_level};

    #[test]
    fn group_cache_expires_after_sixty_seconds() {
        let now = Instant::now();
        let expires_at = cache_expiry(now);

        assert_eq!(expires_at.duration_since(now), Duration::from_secs(60));
        assert!(cache_is_fresh(expires_at, now));
        assert!(!cache_is_fresh(expires_at, expires_at));
    }

    #[test]
    fn grant_expiry_is_exclusive_and_future_grants_are_active() {
        let now = Utc::now();
        let active = GrantAccess {
            level: "read".to_owned(),
            expires_at: Some(now + ChronoDuration::seconds(60)),
        };
        let boundary = GrantAccess {
            level: "read".to_owned(),
            expires_at: Some(now),
        };
        let expired = GrantAccess {
            level: "read".to_owned(),
            expires_at: Some(now - ChronoDuration::seconds(60)),
        };
        let permanent = GrantAccess {
            level: "read".to_owned(),
            expires_at: None,
        };

        assert!(has_level(&[active], "read", now));
        assert!(!has_level(&[boundary], "read", now));
        assert!(!has_level(&[expired], "read", now));
        assert!(has_level(&[permanent], "read", now));
    }
}
