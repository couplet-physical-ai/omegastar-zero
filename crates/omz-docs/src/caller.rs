//! Who the caller is to docs: the [`Level`] scale, the principal keys of the person behind a request,
//! and the [`Caller`] every docs seam takes.
//! Keys are reused for [`PRINCIPALS_TTL`]. Lists filter with `principal = ANY(keys)` in SQL.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use omz_core::actor::ADMIN;
use omz_core::{Actor, AppState, Error, Result};
use omz_docmodel::access as rules;
use omz_services::AgentCall;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::verified_required;
use crate::hub::hub;
use crate::principals::{self, EVERYONE, UnitKind};

/// A person's principals are reused this long; a change in People or in group membership lands within it.
pub const PRINCIPALS_TTL: Duration = Duration::from_secs(30);
const CACHE_SWEEP_AT: usize = 4096;

/// The permission every docs read needs before any access list is consulted.
pub const READ: &str = "docs:read";
/// The permission every docs write needs before any access list is consulted.
pub const WRITE: &str = "docs:write";
/// Docs-wide administration: settings, health, imports, restoring spaces and global templates.
pub const DOCS_ADMIN: &str = "docs:admin";

/// view < comment < edit < admin, stored as 1 to 4.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
#[schema(as = DocsLevel)]
pub enum Level {
    View,
    Comment,
    Edit,
    Admin,
}

impl Level {
    const ALL: [Self; 4] = [Self::View, Self::Comment, Self::Edit, Self::Admin];

    pub fn code(self) -> u8 {
        match self {
            Self::View => rules::VIEW,
            Self::Comment => rules::COMMENT,
            Self::Edit => rules::EDIT,
            Self::Admin => rules::ADMIN,
        }
    }

    /// The level as the database stores it.
    pub fn rank(self) -> i16 {
        i16::from(self.code())
    }

    /// The level for a stored or computed rank; 0 (no access) and anything else is `None`.
    pub fn from_rank(rank: i16) -> Option<Self> {
        Self::ALL.into_iter().find(|level| level.rank() == rank)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::View => "view",
            Self::Comment => "comment",
            Self::Edit => "edit",
            Self::Admin => "admin",
        }
    }
}

/// The active person behind a request and the keys People and group membership give them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Principals {
    pub person_id: Uuid,
    pub email: String,
    pub name: String,
    /// `everyone`, `person:`, `department:`, `team:` and `group:` keys, sorted.
    pub keys: Vec<String>,
}

/// How a request reached docs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    /// A client called the API itself.
    Direct,
    /// An agent called it through MCP.
    Agent,
}

/// A docs caller: an active person, signed in or through one of their API keys, with their principal keys.
#[derive(Debug, Clone)]
pub struct Caller {
    actor: Actor,
    principals: Arc<Principals>,
    keys: Vec<String>,
    origin: Origin,
}

impl Caller {
    /// The caller of `actor`, principals reused for up to [`PRINCIPALS_TTL`].
    /// Anonymous and setup callers, and people People does not list as active,
    /// are refused with 403 `docs_verified_required`.
    pub async fn resolve(state: &AppState, actor: &Actor, origin: Origin) -> Result<Self> {
        Self::resolve_within(state, actor, origin, PRINCIPALS_TTL).await
    }

    /// [`Caller::resolve`] with principals read now: a live socket's periodic re-check never trusts the cache.
    pub async fn resolve_fresh(state: &AppState, actor: &Actor, origin: Origin) -> Result<Self> {
        Self::resolve_within(state, actor, origin, Duration::ZERO).await
    }

    async fn resolve_within(
        state: &AppState,
        actor: &Actor,
        origin: Origin,
        max_age: Duration,
    ) -> Result<Self> {
        let person = actor.person().ok_or_else(verified_required)?;
        let principals = hub(state)
            .principals
            .get_or_load(state, person, max_age)
            .await?
            .ok_or_else(verified_required)?;
        let mut keys = principals.keys.clone();
        keys.extend(role_keys(actor));
        keys.sort();
        keys.dedup();
        Ok(Self {
            actor: actor.clone(),
            principals,
            keys,
            origin,
        })
    }

    /// `person` reading as themselves, to decide who may be told about a page: no roles, never a super admin.
    /// `None` when People does not list them as active.
    pub async fn reader(state: &AppState, person: Uuid) -> Result<Option<Self>> {
        let Some(principals) = hub(state)
            .principals
            .get_or_load(state, person, PRINCIPALS_TTL)
            .await?
        else {
            return Ok(None);
        };
        let actor = Actor::User {
            id: person,
            email: principals.email.clone(),
            roles: Vec::new(),
        };
        Ok(Some(Self {
            actor,
            keys: principals.keys.clone(),
            principals,
            origin: Origin::Direct,
        }))
    }

    pub fn actor(&self) -> &Actor {
        &self.actor
    }

    /// The caller's principal keys, sorted: their person's keys plus `role:` keys from their roles or key scopes.
    pub fn keys(&self) -> &[String] {
        &self.keys
    }

    pub fn principals(&self) -> &Principals {
        &self.principals
    }

    pub fn person_id(&self) -> Uuid {
        self.principals.person_id
    }

    /// A server admin signed in as themselves; an API key never is one, whatever its scopes.
    pub fn super_admin(&self) -> bool {
        let Actor::User { .. } = &self.actor else {
            return false;
        };
        self.actor.can(ADMIN)
    }

    /// Holds `docs:admin` (or `admin`): docs-wide settings, health and imports. Personal spaces stay out of reach.
    pub fn docs_admin(&self) -> bool {
        self.actor.can(DOCS_ADMIN)
    }

    /// The request came from an agent through MCP.
    pub fn via_agent(&self) -> bool {
        self.origin == Origin::Agent
    }

    /// The API key the request came with, if any.
    pub fn api_key_id(&self) -> Option<Uuid> {
        let Actor::ApiKey { key_id, .. } = &self.actor else {
            return None;
        };
        Some(*key_id)
    }

    /// The coarse gate of every docs read, before the access lists decide.
    pub fn origin(&self) -> Origin {
        self.origin
    }

    pub fn read(&self) -> Result<&Self> {
        self.actor.require(READ)?;
        Ok(self)
    }

    /// The coarse gate of every docs write, before the access lists decide.
    pub fn write(&self) -> Result<&Self> {
        self.actor.require(WRITE)?;
        Ok(self)
    }
}

impl FromRequestParts<AppState> for Caller {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self> {
        let actor = parts
            .extensions
            .get::<Actor>()
            .cloned()
            .unwrap_or(Actor::Anonymous);
        let origin = if parts.extensions.get::<AgentCall>().is_some() {
            Origin::Agent
        } else {
            Origin::Direct
        };
        Self::resolve(state, &actor, origin).await
    }
}

/// Forgets every cached principal set and the group directory, so the next request reads People, group
/// membership and the identity provider's groups again.
pub fn forget_principals(state: &AppState) {
    let hub = hub(state);
    hub.principals.clear();
    hub.directory.clear();
}

// Realm roles of a signed-in person, scopes of an API key: today's v0.1 group keys, so role grants keep working.
fn role_keys(actor: &Actor) -> Vec<String> {
    let granted: &[String] = if let Actor::User { roles, .. } = actor {
        roles
    } else if let Actor::ApiKey { scopes, .. } = actor {
        scopes
    } else {
        &[]
    };
    granted
        .iter()
        .filter_map(|role| principals::normalize(&format!("role:{role}")))
        .collect()
}

/// Principals per person, reused for [`PRINCIPALS_TTL`].
#[derive(Debug, Default)]
pub(crate) struct PrincipalCache {
    map: Mutex<HashMap<Uuid, (Instant, Arc<Principals>)>>,
}

impl PrincipalCache {
    async fn get_or_load(
        &self,
        state: &AppState,
        person: Uuid,
        max_age: Duration,
    ) -> Result<Option<Arc<Principals>>> {
        if let Some(hit) = self.fresh(person, max_age, Instant::now()) {
            return Ok(Some(hit));
        }
        let Some(loaded) = load(state, person).await? else {
            self.lock().remove(&person);
            return Ok(None);
        };
        let loaded = Arc::new(loaded);
        self.put(person, Arc::clone(&loaded), Instant::now());
        Ok(Some(loaded))
    }

    // Expired entries are dropped once the map is big, so people who stopped calling do not pile up.
    fn put(&self, person: Uuid, principals: Arc<Principals>, now: Instant) {
        let mut map = self.lock();
        if map.len() >= CACHE_SWEEP_AT {
            map.retain(|_, (at, _)| now.saturating_duration_since(*at) < PRINCIPALS_TTL);
        }
        map.insert(person, (now, principals));
    }

    fn fresh(&self, person: Uuid, max_age: Duration, now: Instant) -> Option<Arc<Principals>> {
        self.lock()
            .get(&person)
            .filter(|(at, _)| now.saturating_duration_since(*at) < max_age)
            .map(|(_, principals)| Arc::clone(principals))
    }

    pub(crate) fn clear(&self) {
        self.lock().clear();
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Uuid, (Instant, Arc<Principals>)>> {
        self.map.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

// Ids only, so a reused address or name never reaches a grant made for someone else. An inactive person, or one
// People does not list, has no principals at all.
async fn load(state: &AppState, person: Uuid) -> Result<Option<Principals>> {
    let row: Option<(String, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT email, name, department_id FROM omz.people WHERE id = $1 AND active",
    )
    .bind(person)
    .fetch_optional(state.db()?.pool())
    .await?;
    let Some((email, name, department)) = row else {
        return Ok(None);
    };
    let mut keys = vec![EVERYONE.to_owned(), principals::person_key(person)];
    keys.extend(department.map(|id| principals::unit_key(UnitKind::Department, id)));
    keys.extend(principals::group_keys(state, person).await);
    keys.sort();
    keys.dedup();
    Ok(Some(Principals {
        person_id: person,
        email,
        name,
        keys,
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use omz_core::Actor;
    use uuid::Uuid;

    use super::{CACHE_SWEEP_AT, Level, PRINCIPALS_TTL, PrincipalCache, Principals, role_keys};

    #[test]
    fn levels_have_their_code_rank_name_and_wire_form() {
        let cases = [
            (Level::View, 1, "view"),
            (Level::Comment, 2, "comment"),
            (Level::Edit, 3, "edit"),
            (Level::Admin, 4, "admin"),
        ];
        for (level, code, name) in cases {
            assert_eq!(level.code(), code);
            assert_eq!(level.rank(), i16::from(code));
            assert_eq!(Level::from_rank(i16::from(code)), Some(level));
            assert_eq!(level.name(), name);
            assert_eq!(serde_json::to_value(level).unwrap(), name);
        }
        for rank in [-1, 0, 5] {
            assert_eq!(Level::from_rank(rank), None, "{rank}");
        }
        assert!(
            Level::View < Level::Comment
                && Level::Comment < Level::Edit
                && Level::Edit < Level::Admin
        );
    }

    #[test]
    fn role_keys_come_from_user_roles_and_key_scopes() {
        let user = Actor::User {
            id: Uuid::nil(),
            email: String::new(),
            roles: vec![
                "Docs:Write".to_owned(),
                "a b".to_owned(),
                "admin".to_owned(),
            ],
        };
        let key = Actor::ApiKey {
            key_id: Uuid::nil(),
            owner: Uuid::nil(),
            scopes: vec!["docs:read".to_owned()],
        };
        let cases = [
            (user, vec!["role:docs:write", "role:admin"]),
            (key, vec!["role:docs:read"]),
            (Actor::Anonymous, vec![]),
            (Actor::Setup, vec![]),
        ];
        for (actor, want) in cases {
            assert_eq!(role_keys(&actor), want, "{actor:?}");
        }
    }

    fn principals() -> Arc<Principals> {
        Arc::new(Principals {
            person_id: Uuid::nil(),
            email: "ada@example.org".to_owned(),
            name: "Ada".to_owned(),
            keys: vec!["everyone".to_owned()],
        })
    }

    #[test]
    fn cached_principals_are_reused_until_they_are_older_than_asked() {
        let cache = PrincipalCache::default();
        let person = Uuid::from_u128(1);
        let at = Instant::now();
        let edge = at + PRINCIPALS_TTL;
        let just_before = at + PRINCIPALS_TTL.saturating_sub(Duration::from_nanos(1));
        assert_eq!(cache.fresh(person, PRINCIPALS_TTL, at), None);
        cache.put(person, principals(), at);
        let seen = [
            cache.fresh(person, PRINCIPALS_TTL, just_before),
            cache.fresh(person, PRINCIPALS_TTL, edge),
            cache.fresh(person, Duration::ZERO, at),
        ];
        assert_eq!(seen, [Some(principals()), None, None]);
        cache.clear();
        assert!(cache.lock().is_empty());
    }

    #[test]
    fn a_full_cache_drops_expired_entries_and_keeps_fresh_ones() {
        let cache = PrincipalCache::default();
        let old = Instant::now();
        let now = old + PRINCIPALS_TTL;
        let stale = u128::try_from(CACHE_SWEEP_AT - 1).unwrap();
        for id in 0..stale {
            cache
                .lock()
                .insert(Uuid::from_u128(id), (old, principals()));
        }
        let kept = old + PRINCIPALS_TTL.saturating_sub(Duration::from_nanos(1));
        cache.put(Uuid::from_u128(u128::MAX), principals(), kept);
        assert_eq!(cache.lock().len(), CACHE_SWEEP_AT);
        cache.put(Uuid::from_u128(u128::MAX - 1), principals(), now);
        let mut left: Vec<Uuid> = cache.lock().keys().copied().collect();
        left.sort();
        assert_eq!(
            left,
            [Uuid::from_u128(u128::MAX - 1), Uuid::from_u128(u128::MAX)]
        );
    }
}
