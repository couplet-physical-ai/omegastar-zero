//! Principal keys are ids: `everyone`, `person:<uuid>` (People), `department:<uuid>` (People's departments),
//! `team:<uuid>` and `group:<uuid>` (identity provider groups) and `role:<name>` (realm roles, API key scopes). No
//! route resolves an address or a name. `GET /api/v1/docs/principals` is the picker.

use std::cmp::Reverse;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use axum::extract::{Query, State};
use axum::routing::get;
use axum::{Json, Router};
use omz_core::page::{decode_cursor, encode_cursor};
use omz_core::{AppState, Error, ListQuery, Result};
use omz_identity::kc::{KcGroup, Keycloak};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use utoipa::{IntoParams, OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, PRINCIPALS_TTL};
use crate::error::{principal_form, unknown_principals};
use crate::hub::hub;

/// The principal every active person holds.
pub const EVERYONE: &str = "everyone";
const KINDS: [&str; 6] = ["everyone", "person", "department", "team", "group", "role"];
const DEFAULT_KINDS: [&str; 4] = ["person", "department", "team", "group"];
const MAX_ROLE: usize = 255;
const TEAMS: &str = "/teams";
const DEPARTMENTS: &str = "/departments";

/// The unit families a principal can name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum UnitKind {
    Department,
    Team,
    Group,
}

impl UnitKind {
    const ALL: [Self; 3] = [Self::Department, Self::Team, Self::Group];

    pub fn name(self) -> &'static str {
        match self {
            Self::Department => "department",
            Self::Team => "team",
            Self::Group => "group",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }

    fn rank(self) -> u8 {
        match self {
            Self::Department => 2,
            Self::Team => 3,
            Self::Group => 4,
        }
    }
}

/// `person:<id>`.
pub fn person_key(id: Uuid) -> String {
    format!("person:{id}")
}

/// The person a `person:<uuid>` key names.
pub fn person_of(key: &str) -> Option<Uuid> {
    key.strip_prefix("person:")
        .and_then(|id| Uuid::parse_str(id).ok())
}

/// `department:<id>`, `team:<id>` or `group:<id>`.
pub fn unit_key(kind: UnitKind, id: Uuid) -> String {
    format!("{}:{id}", kind.name())
}

/// The unit a `department:`, `team:` or `group:<uuid>` key names.
pub fn unit_of(key: &str) -> Option<(UnitKind, Uuid)> {
    let (kind, id) = key.split_once(':')?;
    Some((UnitKind::parse(kind)?, Uuid::parse_str(id).ok()?))
}

/// The stored key for what a client sent: `everyone`, a kind and an id in any case or form (written lower-case
/// hyphenated), or `role:` and a name of printable ASCII (written lower case); `None` in any other form.
pub fn normalize(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.eq_ignore_ascii_case(EVERYONE) {
        return Some(EVERYONE.to_owned());
    }
    let (kind, rest) = raw.split_once(':')?;
    let kind = kind.to_ascii_lowercase();
    if kind == "role" {
        let fits =
            (1..=MAX_ROLE).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_graphic());
        return fits.then(|| format!("role:{}", rest.to_ascii_lowercase()));
    }
    let id = Uuid::parse_str(rest).ok()?;
    (kind == "person" || UnitKind::parse(&kind).is_some()).then(|| format!("{kind}:{id}"))
}

/// `key` is already in its stored form.
pub fn well_formed(key: &str) -> bool {
    normalize(key).as_deref() == Some(key)
}

/// Stored keys for what a client sent, or one 422 `docs_principal_form` naming every key in no accepted form.
pub fn normalize_keys(raw: &[String]) -> Result<Vec<String>> {
    let mut keys = Vec::with_capacity(raw.len());
    let mut bad = Vec::new();
    for key in raw {
        match normalize(key) {
            Some(key) => keys.push(key),
            None => bad.push(key.clone()),
        }
    }
    if bad.is_empty() {
        Ok(keys)
    } else {
        Err(principal_form(&bad))
    }
}

/// Refuses stored `keys` unless each is well formed and names an active person, a department People lists, or a
/// team or group the identity provider lists; `everyone` and roles always pass.
pub async fn validate(conn: &mut PgConnection, state: &AppState, keys: &[String]) -> Result<()> {
    let bad: Vec<String> = keys
        .iter()
        .filter(|key| !well_formed(key))
        .cloned()
        .collect();
    if !bad.is_empty() {
        return Err(principal_form(&bad));
    }
    let mut unknown: Vec<String> = sqlx::query_scalar(
        "SELECT k FROM unnest($1::text[]) k \
         WHERE (k LIKE 'person:%' AND NOT EXISTS ( \
                 SELECT 1 FROM omz.people p WHERE p.id = omz.docs_principal_id(k) AND p.active)) \
            OR omz.docs_principal_gone(k)",
    )
    .bind(keys)
    .fetch_all(&mut *conn)
    .await?;
    let directory = directory(state).await;
    unknown.extend(keys.iter().filter(|key| directory.missing(key)).cloned());
    if unknown.is_empty() {
        Ok(())
    } else {
        Err(unknown_principals(&unknown))
    }
}

/// A team or group the identity provider lists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unit {
    pub kind: UnitKind,
    pub id: Uuid,
    pub name: String,
    path: String,
}

/// The teams (groups under `/teams`) and other groups of the identity provider; departments are People's.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Directory {
    units: Vec<Unit>,
}

impl Directory {
    fn from_groups(groups: Vec<KcGroup>) -> Self {
        let units = groups
            .into_iter()
            .filter_map(|group| {
                let kind = if group.path.starts_with(&format!("{TEAMS}/")) {
                    UnitKind::Team
                } else if [TEAMS, DEPARTMENTS].contains(&group.path.as_str())
                    || group.path.starts_with(&format!("{DEPARTMENTS}/"))
                {
                    return None;
                } else {
                    UnitKind::Group
                };
                Some(Unit {
                    kind,
                    id: group.id,
                    name: group.name,
                    path: group.path,
                })
            })
            .collect();
        Self { units }
    }

    /// The team or group with this id.
    pub fn unit(&self, id: Uuid) -> Option<&Unit> {
        self.units.iter().find(|unit| unit.id == id)
    }

    /// A team or group key naming nothing listed (or a team key naming a group, and the other way round).
    fn missing(&self, key: &str) -> bool {
        match unit_of(key) {
            Some((kind @ (UnitKind::Team | UnitKind::Group), id)) => {
                self.unit(id).is_none_or(|unit| unit.kind != kind)
            }
            Some((UnitKind::Department, _)) | None => false,
        }
    }
}

/// The identity provider's teams and groups, reused for [`PRINCIPALS_TTL`]. Without a configured identity provider
/// there are none; when it cannot be read, there are none until it can (fewer keys never widen access).
pub async fn directory(state: &AppState) -> Arc<Directory> {
    let hub = hub(state);
    if let Some(hit) = hub.directory.fresh() {
        return hit;
    }
    match load_directory(state).await {
        Ok(found) => {
            let found = Arc::new(found);
            hub.directory.put(Arc::clone(&found));
            found
        }
        Err(error) => {
            tracing::warn!(%error, "docs: cannot list identity provider groups; teams and groups confer nothing");
            Arc::new(Directory::default())
        }
    }
}

async fn load_directory(state: &AppState) -> Result<Directory> {
    if state.config().keycloak.url.is_none() {
        return Ok(Directory::default());
    }
    let groups = Keycloak::new(state).await?.list_groups().await?;
    Ok(Directory::from_groups(groups))
}

/// The `team:` and `group:` keys of `person`'s group memberships. Without them (the identity provider cannot be
/// read) the person resolves with fewer keys, never more.
pub(crate) async fn group_keys(state: &AppState, person: Uuid) -> Vec<String> {
    let paths = match state.membership(person).await {
        Ok(membership) => membership.groups,
        Err(error) => {
            tracing::warn!(%person, %error, "docs: group membership unavailable; no team or group keys");
            return Vec::new();
        }
    };
    let directory = directory(state).await;
    directory
        .units
        .iter()
        .filter(|unit| paths.contains(&unit.path))
        .map(|unit| unit_key(unit.kind, unit.id))
        .collect()
}

/// The directory snapshot the hub holds.
#[derive(Debug, Default)]
pub(crate) struct DirectoryCache {
    slot: Mutex<Option<(Instant, Arc<Directory>)>>,
}

impl DirectoryCache {
    fn fresh(&self) -> Option<Arc<Directory>> {
        self.lock()
            .as_ref()
            .filter(|(at, _)| at.elapsed() < PRINCIPALS_TTL)
            .map(|(_, directory)| Arc::clone(directory))
    }

    fn put(&self, directory: Arc<Directory>) {
        *self.lock() = Some((Instant::now(), directory));
    }

    pub(crate) fn clear(&self) {
        *self.lock() = None;
    }

    fn lock(&self) -> MutexGuard<'_, Option<(Instant, Arc<Directory>)>> {
        self.slot.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A person as docs responses show them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsPerson)]
pub struct Person {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    /// Their People photo, when they have one.
    pub avatar_url: Option<String>,
}

/// The active people among `emails` (compared lower case) and `ids`, as (id, email) ordered by id.
pub async fn resolve(
    conn: &mut PgConnection,
    emails: &[String],
    ids: &[Uuid],
) -> Result<Vec<(Uuid, String)>> {
    if emails.is_empty() && ids.is_empty() {
        return Ok(Vec::new());
    }
    let lower: Vec<String> = emails
        .iter()
        .map(|email| email.trim().to_lowercase())
        .collect();
    let rows = sqlx::query_as(
        "SELECT id, email FROM omz.people WHERE active AND (lower(email) = ANY($1) OR id = ANY($2)) ORDER BY id",
    )
    .bind(&lower)
    .bind(ids)
    .fetch_all(conn)
    .await?;
    Ok(rows)
}

/// The ids among `ids` that name active people.
pub async fn visible_ids(conn: &mut PgConnection, ids: &[Uuid]) -> Result<Vec<Uuid>> {
    Ok(resolve(conn, &[], ids)
        .await?
        .into_iter()
        .map(|(id, _)| id)
        .collect())
}

/// `%`, `_` and `\` matched literally in a LIKE pattern.
pub fn like_escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct PrincipalQuery {
    /// Contains, in a name, an email or a role (prefix matches first); blank lists the first ones.
    pub q: Option<String>,
    /// Comma-separated: person, department, team, group, role (default all but role); everyone matches whenever
    /// `q` does.
    pub kinds: Option<String>,
    /// 1 to 200, default 50.
    pub limit: Option<u32>,
    /// The `next_cursor` of the previous page.
    pub cursor: Option<String>,
}

/// Something a grant can name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = DocsPrincipal)]
pub struct Principal {
    /// The key to send in grants.
    pub principal: String,
    pub kind: String,
    /// The person's or unit's id (null for everyone and roles).
    pub id: Option<Uuid>,
    /// The current name.
    pub label: String,
    /// A person's email.
    pub sublabel: Option<String>,
    pub avatar_url: Option<String>,
    /// Active people it covers, where known: everyone and departments.
    pub member_count: Option<i64>,
    #[serde(skip)]
    rank: u8,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsPrincipalPage)]
pub struct PrincipalPage {
    pub items: Vec<Principal>,
    pub next_cursor: Option<String>,
}

#[derive(OpenApi)]
#[openapi(
    paths(principals_list),
    components(schemas(Principal, PrincipalPage, Person))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/principals", get(principals_list))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/principals", operation_id = "docs.principals_list", tag = "docs",
    summary = "List the principals a grant can name",
    description = "List the principals a grant can name, for page_access_update and space_access_update: \
everyone, active people (person:<uuid>), departments, teams and groups (department:<uuid>, team:<uuid>, \
group:<uuid>) and roles (role:<name>), departments with their active head counts. q matches a name, an email or a \
role (prefix matches first; blank lists the first ones); kinds picks person, department, team, group, role \
(default all but role; everyone matches whenever q does). Returns items (principal: the key to send in grants, \
kind, id, label, sublabel, avatar_url, member_count) and next_cursor. Writes nothing. Needs an active person \
(docs_verified_required otherwise). Use page_access_get first when you need a page's or space's current grants.",
    responses((status = 200, body = PrincipalPage)))]
async fn principals_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(query): Query<PrincipalQuery>,
) -> Result<Json<PrincipalPage>> {
    caller.read()?;
    list(&state, &caller, &query).await.map(Json)
}

/// The picker: empty departments last, then prefix matches, then kind (everyone, people, departments, teams,
/// groups, roles), head count (most first) and name.
pub async fn list(
    state: &AppState,
    caller: &Caller,
    query: &PrincipalQuery,
) -> Result<PrincipalPage> {
    let kinds = kinds(query.kinds.as_deref())?;
    let needle = query.q.as_deref().map_or_default(str::trim).to_lowercase();
    let pattern = like_escape(&needle);
    let mut found: Vec<Principal> = sqlx::query_as::<_, (String, String, Option<Uuid>, String, Option<String>, Option<String>, i16, Option<i64>)>(
        "WITH found AS ( \
           SELECT 'everyone' AS principal, 'everyone' AS kind, NULL::uuid AS id, 'Everyone' AS label, \
                  NULL::text AS sublabel, NULL::text AS avatar_url, 0::int2 AS rank, \
                  omz.docs_principal_members('everyone') AS members \
           UNION ALL \
           SELECT 'person:' || p.id, 'person', p.id, omz.docs_display_name(p.name, p.email), p.email, \
                  omz.docs_person_json(p.id) ->> 'avatar_url', 1::int2, NULL::bigint \
           FROM omz.people p WHERE p.active \
           UNION ALL \
           SELECT 'department:' || d.id, 'department', d.id, d.name, NULL, NULL, 2::int2, \
                  omz.docs_principal_members('department:' || d.id) \
           FROM omz.people_departments d \
           UNION ALL \
           SELECT DISTINCT g.principal, 'role', NULL::uuid, substr(g.principal, 6), NULL, NULL, 5::int2, NULL::bigint \
           FROM omz.docs_acl_grants g WHERE g.principal LIKE 'role:%') \
         SELECT principal, kind, id, label, sublabel, avatar_url, rank, members FROM found \
         WHERE (kind = ANY($1) OR kind = 'everyone') \
           AND ($2 = '' OR label ILIKE '%' || $2 || '%' OR sublabel ILIKE '%' || $2 || '%')",
    )
    .bind(&kinds)
    .bind(&pattern)
    .fetch_all(state.db()?.pool())
    .await?
    .into_iter()
    .map(|(principal, kind, id, label, sublabel, avatar_url, rank, member_count)| Principal {
        principal,
        kind,
        id,
        label,
        sublabel,
        avatar_url,
        member_count,
        rank: u8::try_from(rank).unwrap_or(u8::MAX),
    })
    .collect();
    let matches = |label: &str| needle.is_empty() || label.to_lowercase().contains(&needle);
    if kinds.iter().any(|kind| kind == "role") {
        found.extend(
            caller
                .keys()
                .iter()
                .filter_map(|key| key.strip_prefix("role:").map(|role| (key, role)))
                .filter(|(_, role)| matches(role))
                .map(|(key, role)| role_principal(key, role)),
        );
    }
    let directory = directory(state).await;
    found.extend(
        directory
            .units
            .iter()
            .filter(|unit| kinds.iter().any(|kind| kind == unit.kind.name()) && matches(&unit.name))
            .map(unit_principal),
    );
    found.sort_by_key(|p| {
        let label = p.label.to_lowercase();
        let prefix = !needle.is_empty()
            && (label.starts_with(&needle)
                || p.sublabel
                    .as_deref()
                    .is_some_and(|s| s.to_lowercase().starts_with(&needle)));
        let empty = p.kind == "department" && p.member_count == Some(0);
        (
            empty,
            !prefix,
            p.rank,
            Reverse(p.member_count),
            label,
            p.principal.clone(),
        )
    });
    found.dedup_by(|a, b| a.principal == b.principal);
    page(found, query)
}

fn role_principal(key: &str, role: &str) -> Principal {
    Principal {
        principal: key.to_owned(),
        kind: "role".to_owned(),
        id: None,
        label: role.to_owned(),
        sublabel: None,
        avatar_url: None,
        member_count: None,
        rank: 5,
    }
}

fn unit_principal(unit: &Unit) -> Principal {
    Principal {
        principal: unit_key(unit.kind, unit.id),
        kind: unit.kind.name().to_owned(),
        id: Some(unit.id),
        label: unit.name.clone(),
        sublabel: None,
        avatar_url: None,
        member_count: None,
        rank: unit.kind.rank(),
    }
}

fn page(found: Vec<Principal>, query: &PrincipalQuery) -> Result<PrincipalPage> {
    let list = ListQuery {
        limit: query.limit,
        cursor: query.cursor.clone(),
    };
    let offset: usize = list
        .cursor
        .as_deref()
        .map(decode_cursor)
        .transpose()?
        .unwrap_or(0);
    let limit = usize::try_from(list.limit()).unwrap_or(usize::MAX);
    let mut items: Vec<Principal> = found.into_iter().skip(offset).collect();
    let next_cursor = if items.len() > limit {
        items.truncate(limit);
        Some(encode_cursor(&(offset + limit))?)
    } else {
        None
    };
    Ok(PrincipalPage { items, next_cursor })
}

fn kinds(raw: Option<&str>) -> Result<Vec<String>> {
    let wanted: Vec<String> = raw
        .unwrap_or_default()
        .split(',')
        .map(|kind| kind.trim().to_lowercase())
        .filter(|kind| !kind.is_empty())
        .collect();
    if wanted.is_empty() {
        return Ok(DEFAULT_KINDS
            .iter()
            .map(|kind| (*kind).to_owned())
            .collect());
    }
    match wanted.iter().find(|kind| !KINDS.contains(&kind.as_str())) {
        Some(bad) => Err(Error::BadRequest {
            code: "docs_unknown_kind",
            message: format!("unknown kind `{bad}`: use {}", KINDS.join(", ")),
        }),
        None => Ok(wanted),
    }
}
