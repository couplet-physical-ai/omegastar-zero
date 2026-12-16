//! Who the caller is to docs: the [`Level`] scale, the principal keys of the person behind a request (reused for
//! [`PRINCIPALS_TTL`]) and the [`Caller`] every docs seam takes. Lists filter with `principal = ANY(keys)` in SQL.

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
    /// The caller of `actor`, principals reused for up to [`PRINCIPALS_TTL`]. Anonymous and setup callers, and
    /// people People does not list as active, are refused with 403 `docs_verified_required`.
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

    /// `person` reading as themselves (who may be told about a page): no roles, never a super admin. `None` when
    /// People does not list them as active.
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
        if let Some(hit) = self.fresh(person, max_age) {
            return Ok(Some(hit));
        }
        let Some(loaded) = load(state, person).await? else {
            self.lock().remove(&person);
            return Ok(None);
        };
        let loaded = Arc::new(loaded);
        let mut map = self.lock();
        if map.len() >= CACHE_SWEEP_AT {
            map.retain(|_, (at, _)| at.elapsed() < PRINCIPALS_TTL);
        }
        map.insert(person, (Instant::now(), Arc::clone(&loaded)));
        Ok(Some(loaded))
    }

    fn fresh(&self, person: Uuid, max_age: Duration) -> Option<Arc<Principals>> {
        self.lock()
            .get(&person)
            .filter(|(at, _)| at.elapsed() < max_age)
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
