//! Keycloak admin REST client for the server's realm.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use axum::http::header::LOCATION;
use omz_core::config::Secret;
use omz_core::error::HINT_STARTING;
use omz_core::{AppState, Error, Result, settings};
use reqwest::{Client, Method, RequestBuilder, Response, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::cache::TtlMap;

/// The realm every user, role and group lives in.
pub const REALM: &str = "omz";
/// The confidential client the server signs users in with and administers the realm through.
pub const CLIENT_ID: &str = "omz-server";
/// Settings key that points the server at another realm than [`REALM`], for tests against a shared Keycloak.
pub const REALM_SETTING: &str = "access.realm";
/// Settings key of the generated secret of [`CLIENT_ID`].
pub const SECRET_SETTING: &str = "access.client_secret";
/// User attribute holding a person's other emails, which sign in like the primary one.
pub const SECONDARY_EMAILS: &str = "secondary_emails";
const ADMIN_SCOPE: &str = "kc-admin-api";
const MASTER: &str = "master";
const TOKEN_MARGIN: Duration = Duration::from_secs(30);
const HINT_KEYCLOAK: &str =
    "Check that Keycloak is running and the server's Keycloak settings are right.";

static TOKENS: LazyLock<TtlMap<String>> = LazyLock::new(TtlMap::new);

/// Admin client for one realm, holding a short-lived admin token.
#[derive(Clone)]
pub struct Keycloak {
    http: Client,
    base: Url,
    realm: String,
    token: String,
    token_key: String,
}

impl fmt::Debug for Keycloak {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Keycloak")
            .field("base", &self.base.as_str())
            .field("realm", &self.realm)
            .finish_non_exhaustive()
    }
}

/// Whether an account may sign in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Enabled {
    Yes,
    No,
}

/// Whether the user must change the password at the next sign-in.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PasswordKind {
    #[default]
    Permanent,
    Temporary,
}

/// A user to create. The email is also the username.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewUser {
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub password: Option<Secret>,
    pub temporary_password: PasswordKind,
    pub enabled: Enabled,
    pub attributes: BTreeMap<String, Vec<String>>,
}

/// Changes to a user. `None` keeps a field.
/// Attributes merge by key: a listed key takes the given values, an empty list removes it, others stay.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UserPatch {
    pub email: Option<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub attributes: Option<BTreeMap<String, Vec<String>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KcUser {
    pub id: Uuid,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub first_name: String,
    #[serde(default)]
    pub last_name: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub attributes: BTreeMap<String, Vec<String>>,
}

impl KcUser {
    /// First and last name, or the email when both are empty.
    pub fn display_name(&self) -> String {
        let name = format!("{} {}", self.first_name, self.last_name);
        let name = name.trim();
        if name.is_empty() {
            self.email.clone()
        } else {
            name.to_owned()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct KcGroup {
    pub id: Uuid,
    pub name: String,
    /// Full path such as `/teams/platform`.
    pub path: String,
    pub parent_id: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupRep {
    id: Uuid,
    name: String,
    #[serde(default)]
    path: String,
    parent_id: Option<Uuid>,
    #[serde(default)]
    sub_group_count: u64,
}

impl GroupRep {
    fn into_group(self, parent: Option<Uuid>) -> KcGroup {
        KcGroup {
            id: self.id,
            name: self.name,
            path: self.path,
            parent_id: self.parent_id.or(parent),
        }
    }
}

#[derive(Debug, Deserialize)]
struct TokenAnswer {
    access_token: String,
    #[serde(default)]
    expires_in: u64,
}

impl Keycloak {
    /// Admin client for the server's realm.
    /// Uses the `omz-server` service account once [`crate::bootstrap`] stored its secret,
    /// and the master admin from the server config before that.
    pub async fn new(state: &AppState) -> Result<Self> {
        let pool = state.db()?.pool();
        let realm = realm_name(pool).await?;
        match settings::get::<String>(pool, SECRET_SETTING).await? {
            Some(secret) => Self::service(state, realm, &secret).await,
            None => Self::master(state, realm).await,
        }
    }

    pub(crate) async fn service(state: &AppState, realm: String, secret: &str) -> Result<Self> {
        let base = base_url(state)?;
        let form = [
            ("grant_type", "client_credentials"),
            ("client_id", CLIENT_ID),
            ("client_secret", secret),
            ("scope", ADMIN_SCOPE),
        ];
        let token_key = service_token_key(&base, &realm);
        let token = cached_token(state.http(), &base, &realm, &form, &token_key).await?;
        Ok(Self {
            http: state.http().clone(),
            base,
            realm,
            token,
            token_key,
        })
    }

    /// Admin client for `realm` authenticated as the master realm admin from the server config.
    pub(crate) async fn master(state: &AppState, realm: String) -> Result<Self> {
        let base = base_url(state)?;
        let service = &state.config().keycloak;
        let (Some(user), Some(password)) = (&service.admin_user, &service.admin_password) else {
            return Err(Error::Domain {
                status: StatusCode::SERVICE_UNAVAILABLE,
                code: "keycloak_not_configured",
                message: "no Keycloak admin credentials are configured".to_owned(),
                hint: "Set [keycloak] admin_user and admin_password in server.toml.",
            });
        };
        let form = [
            ("grant_type", "password"),
            ("client_id", "admin-cli"),
            ("username", user.as_str()),
            ("password", password.expose()),
        ];
        let token_key = format!("{base}|{MASTER}|{user}");
        let token = cached_token(state.http(), &base, MASTER, &form, &token_key).await?;
        Ok(Self {
            http: state.http().clone(),
            base,
            realm,
            token,
            token_key,
        })
    }

    pub fn realm(&self) -> &str {
        &self.realm
    }

    /// Creates the user with its email as username and returns its id.
    pub async fn create_user(&self, user: &NewUser) -> Result<Uuid> {
        let mut rep = json!({
            "username": user.email,
            "email": user.email,
            "emailVerified": true,
            "enabled": user.enabled == Enabled::Yes,
            "firstName": user.first_name,
            "lastName": user.last_name,
            "attributes": user.attributes,
        });
        if let (Some(password), Some(object)) = (&user.password, rep.as_object_mut()) {
            object.insert(
                "credentials".to_owned(),
                json!([{
                    "type": "password",
                    "value": password.expose(),
                    "temporary": user.temporary_password == PasswordKind::Temporary,
                }]),
            );
        }
        let response = self
            .send(self.http.post(self.url(&["users"])?).json(&rep), "user")
            .await?;
        id_from_location(
            response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok()),
        )
    }

    pub async fn get_user(&self, id: Uuid) -> Result<KcUser> {
        self.get_json(self.url(&["users", &id.to_string()])?, "user")
            .await
    }

    /// Users matching `search` (email, name or username), `max` at most starting at `first`.
    pub async fn list_users(
        &self,
        search: Option<&str>,
        first: u32,
        max: u32,
    ) -> Result<Vec<KcUser>> {
        let mut url = self.url(&["users"])?;
        url.query_pairs_mut()
            .append_pair("briefRepresentation", "false")
            .append_pair("first", &first.to_string())
            .append_pair("max", &max.to_string());
        if let Some(search) = search {
            url.query_pairs_mut().append_pair("search", search);
        }
        self.get_json(url, "user").await
    }

    /// The one user whose [`SECONDARY_EMAILS`] holds `email`, ignoring case; `None` when none or several do.
    pub async fn user_by_alias(&self, email: &str) -> Result<Option<KcUser>> {
        let mut url = self.url(&["users"])?;
        url.query_pairs_mut()
            .append_pair(
                "q",
                &format!("{SECONDARY_EMAILS}:{}", email.trim().to_lowercase()),
            )
            .append_pair("briefRepresentation", "false")
            .append_pair("max", "2");
        let mut users: Vec<KcUser> = self.get_json(url, "user").await?;
        Ok(if users.len() == 1 { users.pop() } else { None })
    }

    pub async fn update_user(&self, id: Uuid, patch: &UserPatch) -> Result<()> {
        self.edit_user(id, |rep| apply_patch(rep, patch)).await
    }

    pub async fn set_enabled(&self, id: Uuid, enabled: Enabled) -> Result<()> {
        self.edit_user(id, |rep| {
            rep.insert("enabled".to_owned(), Value::Bool(enabled == Enabled::Yes));
        })
        .await
    }

    pub(crate) async fn edit_user(
        &self,
        id: Uuid,
        edit: impl FnOnce(&mut Map<String, Value>),
    ) -> Result<()> {
        let url = self.url(&["users", &id.to_string()])?;
        let mut rep: Map<String, Value> = self.get_json(url.clone(), "user").await?;
        edit(&mut rep);
        self.send(self.http.put(url).json(&rep), "user").await?;
        Ok(())
    }

    pub async fn set_password(&self, id: Uuid, password: &Secret) -> Result<()> {
        let url = self.url(&["users", &id.to_string(), "reset-password"])?;
        let body = json!({"type": "password", "value": password.expose(), "temporary": false});
        self.send(self.http.put(url).json(&body), "user").await?;
        Ok(())
    }

    /// Realm roles granted to the user directly.
    pub async fn user_roles(&self, id: Uuid) -> Result<Vec<String>> {
        self.role_names(Holder::User, id, Expansion::Direct).await
    }

    /// Every realm role the user holds, with composites and group roles expanded.
    pub async fn effective_roles(&self, id: Uuid) -> Result<Vec<String>> {
        self.role_names(Holder::User, id, Expansion::Effective)
            .await
    }

    /// Realm roles granted to the group directly; its members hold them too.
    pub async fn group_roles(&self, group: Uuid) -> Result<Vec<String>> {
        self.role_names(Holder::Group, group, Expansion::Direct)
            .await
    }

    /// Every realm role the group grants, with composites expanded.
    pub async fn group_effective_roles(&self, group: Uuid) -> Result<Vec<String>> {
        self.role_names(Holder::Group, group, Expansion::Effective)
            .await
    }

    async fn role_names(
        &self,
        holder: Holder,
        id: Uuid,
        expansion: Expansion,
    ) -> Result<Vec<String>> {
        let id = id.to_string();
        let mut path = vec![holder.segment(), &id, "role-mappings", "realm"];
        if expansion == Expansion::Effective {
            path.push("composite");
        }
        let roles: Vec<Value> = self.get_json(self.url(&path)?, holder.what()).await?;
        Ok(roles.iter().filter_map(role_name).collect())
    }

    pub async fn grant_roles(&self, id: Uuid, roles: &[String]) -> Result<()> {
        self.map_roles(Holder::User, id, roles, Change::Add).await
    }

    pub async fn revoke_roles(&self, id: Uuid, roles: &[String]) -> Result<()> {
        self.map_roles(Holder::User, id, roles, Change::Remove)
            .await
    }

    pub async fn grant_group_roles(&self, group: Uuid, roles: &[String]) -> Result<()> {
        self.map_roles(Holder::Group, group, roles, Change::Add)
            .await
    }

    pub async fn revoke_group_roles(&self, group: Uuid, roles: &[String]) -> Result<()> {
        self.map_roles(Holder::Group, group, roles, Change::Remove)
            .await
    }

    async fn map_roles(
        &self,
        holder: Holder,
        id: Uuid,
        roles: &[String],
        change: Change,
    ) -> Result<()> {
        if roles.is_empty() {
            return Ok(());
        }
        let reps = self.role_reps(roles).await?;
        let url = self.url(&[holder.segment(), &id.to_string(), "role-mappings", "realm"])?;
        let request = match change {
            Change::Add => self.http.post(url),
            Change::Remove => self.http.delete(url),
        };
        self.send(request.json(&reps), holder.what()).await?;
        Ok(())
    }

    /// The `{id, name}` representations of realm roles, failing with `not_found` on an unknown name.
    pub(crate) async fn role_reps(&self, names: &[String]) -> Result<Vec<Value>> {
        let mut reps = Vec::with_capacity(names.len());
        for name in names {
            let rep: Value = self.get_json(self.url(&["roles", name])?, "role").await?;
            reps.push(json!({"id": rep.get("id"), "name": rep.get("name")}));
        }
        Ok(reps)
    }
}

#[derive(Debug, Clone, Copy)]
enum Change {
    Add,
    Remove,
}

#[derive(Debug, Clone, Copy)]
enum Holder {
    User,
    Group,
}

impl Holder {
    fn segment(self) -> &'static str {
        match self {
            Self::User => "users",
            Self::Group => "groups",
        }
    }

    fn what(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Group => "group",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Expansion {
    Direct,
    Effective,
}

impl Keycloak {
    /// Every group, children included, sorted by path.
    pub async fn list_groups(&self) -> Result<Vec<KcGroup>> {
        let mut groups = Vec::new();
        let mut pending = vec![(None, self.url(&["groups"])?)];
        while let Some((parent, mut url)) = pending.pop() {
            url.query_pairs_mut()
                .append_pair("briefRepresentation", "true")
                .append_pair("max", "10000");
            let reps: Vec<GroupRep> = self.get_json(url, "group").await?;
            for rep in reps {
                if rep.sub_group_count > 0 {
                    let id = rep.id.to_string();
                    pending.push((Some(rep.id), self.url(&["groups", &id, "children"])?));
                }
                groups.push(rep.into_group(parent));
            }
        }
        groups.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(groups)
    }

    /// Creates a group at the top level or under `parent` and returns its id.
    pub async fn create_group(&self, name: &str, parent: Option<Uuid>) -> Result<Uuid> {
        let url = match parent {
            Some(parent) => self.url(&["groups", &parent.to_string(), "children"])?,
            None => self.url(&["groups"])?,
        };
        let response = self
            .send(self.http.post(url).json(&json!({"name": name})), "group")
            .await?;
        id_from_location(
            response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok()),
        )
    }

    pub async fn delete_user(&self, id: Uuid) -> Result<()> {
        let url = self.url(&["users", &id.to_string()])?;
        self.send(self.http.delete(url), "user").await?;
        Ok(())
    }

    pub async fn delete_group(&self, id: Uuid) -> Result<()> {
        let url = self.url(&["groups", &id.to_string()])?;
        self.send(self.http.delete(url), "group").await?;
        Ok(())
    }

    pub async fn add_member(&self, group: Uuid, user: Uuid) -> Result<()> {
        let url = self.url(&["users", &user.to_string(), "groups", &group.to_string()])?;
        self.send(self.http.put(url), "group").await?;
        Ok(())
    }

    pub async fn remove_member(&self, group: Uuid, user: Uuid) -> Result<()> {
        let url = self.url(&["users", &user.to_string(), "groups", &group.to_string()])?;
        self.send(self.http.delete(url), "group").await?;
        Ok(())
    }

    pub async fn group_members(&self, group: Uuid) -> Result<Vec<KcUser>> {
        let mut url = self.url(&["groups", &group.to_string(), "members"])?;
        url.query_pairs_mut()
            .append_pair("briefRepresentation", "false")
            .append_pair("max", "10000");
        self.get_json(url, "group").await
    }

    /// Users who hold realm role `role` directly, not through a group or another role.
    pub async fn role_users(&self, role: &str) -> Result<Vec<KcUser>> {
        let mut url = self.url(&["roles", role, "users"])?;
        url.query_pairs_mut()
            .append_pair("briefRepresentation", "false")
            .append_pair("max", "10000");
        self.get_json(url, "role").await
    }

    /// The groups the user is a direct member of.
    pub async fn user_groups(&self, user: Uuid) -> Result<Vec<KcGroup>> {
        let mut url = self.url(&["users", &user.to_string(), "groups"])?;
        url.query_pairs_mut()
            .append_pair("briefRepresentation", "true")
            .append_pair("max", "10000");
        let reps: Vec<GroupRep> = self.get_json(url, "user").await?;
        Ok(reps.into_iter().map(|rep| rep.into_group(None)).collect())
    }

    /// `<keycloak>/admin/realms/<realm>/<path…>`, each part percent-encoded as one segment.
    pub fn url(&self, path: &[&str]) -> Result<Url> {
        let realm = [self.realm.as_str()];
        join(&self.base, &["admin", "realms"], &realm, path)
    }

    /// `<keycloak>/admin/realms`, where realms are created.
    pub(crate) fn realms_url(&self) -> Result<Url> {
        join(&self.base, &["admin", "realms"], &[], &[])
    }

    pub fn request(&self, method: Method, url: Url) -> RequestBuilder {
        self.http.request(method, url)
    }

    /// Sends `request` with the admin token. A token Keycloak refuses is not reused.
    pub async fn send(&self, request: RequestBuilder, what: &'static str) -> Result<Response> {
        let response = request
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(upstream)?;
        if response.status() == StatusCode::UNAUTHORIZED {
            TOKENS.remove(&self.token_key);
        }
        checked(response, what).await
    }

    /// Drops the cached service-account token of this realm, which a new `frontendUrl` invalidates.
    pub(crate) fn forget_service_token(&self) {
        TOKENS.remove(&service_token_key(&self.base, &self.realm));
    }

    pub async fn get_json<T: DeserializeOwned>(&self, url: Url, what: &'static str) -> Result<T> {
        self.send(self.http.get(url), what)
            .await?
            .json()
            .await
            .map_err(upstream)
    }
}

/// [`REALM`], or the realm named by [`REALM_SETTING`].
pub(crate) async fn realm_name(pool: &PgPool) -> Result<String> {
    Ok(settings::get::<String>(pool, REALM_SETTING)
        .await?
        .unwrap_or_else(|| REALM.to_owned()))
}

/// The Keycloak base URL from the server config, such as `http://127.0.0.1:8180/kc`.
pub(crate) fn base_url(state: &AppState) -> Result<Url> {
    let Some(url) = state.config().keycloak.url.as_deref() else {
        return Err(Error::Domain {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "keycloak_not_configured",
            message: "no Keycloak URL is configured".to_owned(),
            hint: "Set [keycloak] url in server.toml.",
        });
    };
    Url::parse(url).map_err(|source| Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "keycloak_not_configured",
        message: format!("invalid Keycloak URL: {source}"),
        hint: "Set [keycloak] url in server.toml to an http(s) URL.",
    })
}

/// `base` with the segments of every part appended.
pub(crate) fn join(base: &Url, a: &[&str], b: &[&str], c: &[&str]) -> Result<Url> {
    let mut url = base.clone();
    url.set_query(None);
    url.path_segments_mut()
        .map_err(|()| Error::Domain {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "keycloak_not_configured",
            message: format!("{base} cannot be a base URL"),
            hint: "Set [keycloak] url in server.toml to an http(s) URL.",
        })?
        .pop_if_empty()
        .extend(a)
        .extend(b)
        .extend(c);
    Ok(url)
}

fn service_token_key(base: &Url, realm: &str) -> String {
    format!("{base}|{realm}|{CLIENT_ID}")
}

/// An admin token for `realm`, reused until shortly before it expires.
async fn cached_token(
    http: &Client,
    base: &Url,
    realm: &str,
    form: &[(&str, &str)],
    key: &str,
) -> Result<String> {
    if let Some(token) = TOKENS.get(key, Instant::now()) {
        return Ok(token);
    }
    let answer: TokenAnswer = token(http, base, realm, form).await?;
    let lifetime = Duration::from_secs(answer.expires_in).saturating_sub(TOKEN_MARGIN);
    TOKENS.put_for(key.to_owned(), answer.access_token.clone(), lifetime);
    Ok(answer.access_token)
}

/// Posts `form` to the token endpoint of `realm`.
pub(crate) async fn token<T: DeserializeOwned>(
    http: &Client,
    base: &Url,
    realm: &str,
    form: &[(&str, &str)],
) -> Result<T> {
    let url = join(
        base,
        &["realms"],
        &[realm],
        &["protocol", "openid-connect", "token"],
    )?;
    let response = http.post(url).form(form).send().await.map_err(upstream)?;
    checked(response, "token")
        .await?
        .json()
        .await
        .map_err(upstream)
}

pub(crate) fn upstream(source: reqwest::Error) -> Error {
    Error::Upstream {
        service: "keycloak",
        source,
    }
}

pub(crate) async fn checked(response: Response, what: &'static str) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body = response.text().await.unwrap_or_default();
    Err(status_error(status, what, &body))
}

/// The error for a failed Keycloak answer about `what`.
pub(crate) fn status_error(status: StatusCode, what: &'static str, body: &str) -> Error {
    if what == "token" && oauth_error(body).as_deref() == Some("invalid_grant") {
        return Error::Domain {
            status: StatusCode::UNAUTHORIZED,
            code: "invalid_credentials",
            message: keycloak_message(body).unwrap_or_else(|| "invalid credentials".to_owned()),
            hint: "Check the email and password.",
        };
    }
    match status {
        StatusCode::NOT_FOUND => Error::NotFound { what },
        StatusCode::CONFLICT => Error::Conflict {
            code: "already_exists",
            message: format!("this {what} already exists"),
        },
        StatusCode::BAD_REQUEST if what != "token" => Error::BadRequest {
            code: "rejected",
            message: keycloak_message(body).unwrap_or_else(|| format!("invalid {what}")),
        },
        StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT => {
            Error::Domain {
                status: StatusCode::SERVICE_UNAVAILABLE,
                code: "service_starting",
                message: format!(
                    "Keycloak is starting (it answered {status} for a {what} request)"
                ),
                hint: HINT_STARTING,
            }
        }
        _ => Error::Domain {
            status: StatusCode::BAD_GATEWAY,
            code: "keycloak_error",
            message: format!("Keycloak answered {status} for a {what} request"),
            hint: HINT_KEYCLOAK,
        },
    }
}

/// The OAuth `error` code of a token endpoint answer.
fn oauth_error(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    value.get("error")?.as_str().map(str::to_owned)
}

/// The human message of a Keycloak error body, if it has one.
fn keycloak_message(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    ["errorMessage", "error_description", "error"]
        .iter()
        .find_map(|key| value.get(key)?.as_str())
        .map(str::to_owned)
}

/// The id at the end of a `Location` header of a create answer.
fn id_from_location(location: Option<&str>) -> Result<Uuid> {
    location
        .and_then(|location| location.rsplit('/').next())
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or_else(|| Error::Domain {
            status: StatusCode::BAD_GATEWAY,
            code: "keycloak_error",
            message: "Keycloak did not return the id of the created record".to_owned(),
            hint: HINT_KEYCLOAK,
        })
}

fn role_name(role: &Value) -> Option<String> {
    role.get("name")?.as_str().map(str::to_owned)
}

fn apply_patch(rep: &mut Map<String, Value>, patch: &UserPatch) {
    let fields = [
        ("email", &patch.email),
        ("firstName", &patch.first_name),
        ("lastName", &patch.last_name),
    ];
    for (key, value) in fields {
        if let Some(value) = value {
            rep.insert(key.to_owned(), Value::String(value.clone()));
        }
    }
    // The realm uses the email as username, so the username follows a new email.
    if let Some(email) = &patch.email {
        rep.insert("username".to_owned(), Value::String(email.clone()));
    }
    let Some(changes) = &patch.attributes else {
        return;
    };
    let attributes = rep
        .entry("attributes")
        .or_insert_with(|| Value::Object(Map::new()));
    if !attributes.is_object() {
        *attributes = Value::Object(Map::new());
    }
    if let Some(attributes) = attributes.as_object_mut() {
        for (key, values) in changes {
            if values.is_empty() {
                attributes.remove(key);
            } else {
                attributes.insert(key.clone(), json!(values));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::extract::Path;
    use axum::http::StatusCode;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use omz_core::config::Service;
    use omz_core::{AppState, Config, Error};
    use reqwest::Url;
    use serde_json::{Map, Value, json};
    use uuid::Uuid;

    use super::{
        KcGroup, KcUser, Keycloak, UserPatch, apply_patch, id_from_location, join, status_error,
    };
    use crate::authenticator;
    use crate::testing::serve;

    const TEAMS: Uuid = Uuid::from_u128(1);
    const DEPARTMENTS: Uuid = Uuid::from_u128(2);
    const PLATFORM: Uuid = Uuid::from_u128(3);

    /// A Keycloak that issues `token` valid for `lifetime` seconds, counting token requests.
    async fn fake_keycloak(lifetime: u64, tokens: Arc<AtomicUsize>) -> AppState {
        let router = Router::new()
            .route(
                "/kc/realms/r/protocol/openid-connect/token",
                post(move || async move {
                    tokens.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"access_token": "tok-secret-123", "expires_in": lifetime}))
                }),
            )
            .route(
                "/kc/admin/realms/r/users/{id}",
                get(|| async { StatusCode::UNAUTHORIZED }).delete(|Path(id): Path<Uuid>| async move {
                    if id == PLATFORM {
                        StatusCode::NO_CONTENT
                    } else {
                        StatusCode::NOT_FOUND
                    }
                }),
            )
            .route(
                "/kc/admin/realms/r/{kind}/{id}/role-mappings/realm",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route(
                "/kc/admin/realms/r/groups",
                get(|| async {
                    Json(json!([
                        {"id": TEAMS, "name": "teams", "path": "/teams", "subGroupCount": 1},
                        {"id": DEPARTMENTS, "name": "departments", "path": "/departments", "subGroupCount": 0},
                    ]))
                }),
            )
            .route(
                "/kc/admin/realms/r/roles/{role}/users",
                get(|Path(role): Path<String>| async move {
                    if role == "connections:admin" {
                        Ok(Json(json!([
                            {"id": PLATFORM, "email": "mara@example.com", "firstName": "Mara", "enabled": true},
                        ])))
                    } else {
                        Err(StatusCode::NOT_FOUND)
                    }
                }),
            )
            .route(
                "/kc/admin/realms/r/groups/{id}/children",
                get(|Path(id): Path<Uuid>| async move {
                    if id == TEAMS {
                        Ok(Json(json!([
                            {"id": PLATFORM, "name": "platform", "path": "/teams/platform", "subGroupCount": 0},
                        ])))
                    } else {
                        Err(StatusCode::INTERNAL_SERVER_ERROR)
                    }
                }),
            );
        let config = Config {
            keycloak: Service {
                url: Some(format!("{}/kc", serve(router).await)),
                ..Service::default()
            },
            ..Config::default()
        };
        AppState::new(config, Vec::new(), authenticator()).unwrap()
    }

    #[tokio::test]
    async fn admin_tokens_are_reused_until_keycloak_refuses_them() {
        let tokens = Arc::new(AtomicUsize::new(0));
        let state = fake_keycloak(300, Arc::clone(&tokens)).await;
        let kc = Keycloak::service(&state, "r".into(), "s").await.unwrap();
        Keycloak::service(&state, "r".into(), "s").await.unwrap();
        assert_eq!(tokens.load(Ordering::SeqCst), 1);
        assert!(!format!("{kc:?}").contains("tok-secret"), "{kc:?}");
        assert!(format!("{kc:?}").contains("realm: \"r\""), "{kc:?}");
        assert!(matches!(
            kc.get_user(Uuid::nil()).await,
            Err(Error::Domain {
                status: StatusCode::BAD_GATEWAY,
                ..
            })
        ));
        Keycloak::service(&state, "r".into(), "s").await.unwrap();
        assert_eq!(
            tokens.load(Ordering::SeqCst),
            2,
            "a refused token is fetched again"
        );
    }

    #[tokio::test]
    async fn unknown_users_and_groups_are_named_in_not_found() {
        let state = fake_keycloak(300, Arc::new(AtomicUsize::new(0))).await;
        let kc = Keycloak::service(&state, "r".into(), "s").await.unwrap();
        assert!(matches!(
            kc.user_roles(Uuid::nil()).await,
            Err(Error::NotFound { what: "user" })
        ));
        assert!(matches!(
            kc.group_roles(Uuid::nil()).await,
            Err(Error::NotFound { what: "group" })
        ));
    }

    #[tokio::test]
    async fn deleting_a_user_names_a_missing_one() {
        let state = fake_keycloak(300, Arc::new(AtomicUsize::new(0))).await;
        let kc = Keycloak::service(&state, "r".into(), "s").await.unwrap();
        kc.delete_user(PLATFORM).await.unwrap();
        assert!(matches!(
            kc.delete_user(Uuid::nil()).await,
            Err(Error::NotFound { what: "user" })
        ));
    }

    #[tokio::test]
    async fn tokens_close_to_expiry_are_not_reused() {
        let tokens = Arc::new(AtomicUsize::new(0));
        let state = fake_keycloak(30, Arc::clone(&tokens)).await;
        Keycloak::service(&state, "r".into(), "s").await.unwrap();
        Keycloak::service(&state, "r".into(), "s").await.unwrap();
        assert_eq!(tokens.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn groups_are_listed_with_children_and_leaves_are_not_asked() {
        let state = fake_keycloak(300, Arc::new(AtomicUsize::new(0))).await;
        let kc = Keycloak::service(&state, "r".into(), "s").await.unwrap();
        let group = |id, name: &str, path: &str, parent_id| KcGroup {
            id,
            name: name.to_owned(),
            path: path.to_owned(),
            parent_id,
        };
        assert_eq!(
            kc.list_groups().await.unwrap(),
            [
                group(DEPARTMENTS, "departments", "/departments", None),
                group(TEAMS, "teams", "/teams", None),
                group(PLATFORM, "platform", "/teams/platform", Some(TEAMS)),
            ]
        );
    }

    #[tokio::test]
    async fn role_holders_are_listed_by_role_name() {
        let state = fake_keycloak(300, Arc::new(AtomicUsize::new(0))).await;
        let kc = Keycloak::service(&state, "r".into(), "s").await.unwrap();
        let holders = kc.role_users("connections:admin").await.unwrap();
        let found: Vec<(Uuid, &str)> = holders.iter().map(|u| (u.id, u.email.as_str())).collect();
        assert_eq!(found, [(PLATFORM, "mara@example.com")]);
        assert!(matches!(
            kc.role_users("nobody").await,
            Err(Error::NotFound { what: "role" })
        ));
    }

    #[test]
    fn location_gives_the_created_id() {
        let id = Uuid::now_v7();
        let location = format!("http://kc/admin/realms/omz/users/{id}");
        assert_eq!(id_from_location(Some(&location)).unwrap(), id);
        for bad in [None, Some("http://kc/admin/realms/omz/users/"), Some("x")] {
            assert!(matches!(
                id_from_location(bad),
                Err(Error::Domain {
                    code: "keycloak_error",
                    ..
                })
            ));
        }
    }

    #[test]
    fn urls_encode_each_part_as_one_segment() {
        let base = Url::parse("http://127.0.0.1:8180/kc/?x=1").unwrap();
        let url = join(
            &base,
            &["admin", "realms"],
            &["omz"],
            &["roles", "people:read", "a/b"],
        )
        .unwrap();
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:8180/kc/admin/realms/omz/roles/people:read/a%2Fb"
        );
        let root = Url::parse("http://127.0.0.1:8180").unwrap();
        assert_eq!(
            join(&root, &["realms"], &[], &[]).unwrap().as_str(),
            "http://127.0.0.1:8180/realms"
        );
        let opaque = Url::parse("mailto:a@example.com").unwrap();
        assert!(join(&opaque, &["x"], &[], &[]).is_err());
    }

    #[test]
    fn keycloak_statuses_map_to_api_errors() {
        assert!(matches!(
            status_error(StatusCode::NOT_FOUND, "user", ""),
            Error::NotFound { what: "user" }
        ));
        assert!(matches!(
            status_error(StatusCode::CONFLICT, "group", ""),
            Error::Conflict {
                code: "already_exists",
                ..
            }
        ));
        let rejected = status_error(
            StatusCode::BAD_REQUEST,
            "user",
            r#"{"errorMessage":"Password policy not met"}"#,
        );
        assert!(
            matches!(rejected, Error::BadRequest { ref message, .. } if message == "Password policy not met")
        );
        assert!(matches!(
            status_error(StatusCode::BAD_REQUEST, "user", "<html>"),
            Error::BadRequest { ref message, .. } if message == "invalid user"
        ));
    }

    #[test]
    fn failed_sign_ins_are_unauthorized_and_the_rest_bad_gateway() {
        let grant = r#"{"error":"invalid_grant","error_description":"Invalid user credentials"}"#;
        for status in [StatusCode::BAD_REQUEST, StatusCode::UNAUTHORIZED] {
            let login = status_error(status, "token", grant);
            assert!(
                matches!(login, Error::Domain { status: StatusCode::UNAUTHORIZED, code: "invalid_credentials", ref message, .. } if message == "Invalid user credentials")
            );
        }
        assert!(matches!(
            status_error(StatusCode::BAD_REQUEST, "user", grant),
            Error::BadRequest {
                code: "rejected",
                ..
            }
        ));
        for (status, what, body) in [
            (StatusCode::UNAUTHORIZED, "user", ""),
            (StatusCode::FORBIDDEN, "user", ""),
            (StatusCode::INTERNAL_SERVER_ERROR, "token", ""),
            (
                StatusCode::UNAUTHORIZED,
                "token",
                r#"{"error":"invalid_client"}"#,
            ),
            (
                StatusCode::BAD_REQUEST,
                "token",
                r#"{"error":"invalid_scope"}"#,
            ),
            (StatusCode::BAD_REQUEST, "token", r#"{"error":7}"#),
        ] {
            assert!(
                matches!(
                    status_error(status, what, body),
                    Error::Domain {
                        status: StatusCode::BAD_GATEWAY,
                        code: "keycloak_error",
                        ..
                    }
                ),
                "{status} {what} {body}"
            );
        }
        for status in [
            StatusCode::BAD_GATEWAY,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::GATEWAY_TIMEOUT,
        ] {
            assert!(
                matches!(
                    status_error(status, "user", ""),
                    Error::Domain {
                        status: StatusCode::SERVICE_UNAVAILABLE,
                        code: "service_starting",
                        ..
                    }
                ),
                "{status}"
            );
        }
    }

    #[test]
    fn patches_set_fields_and_merge_attributes() {
        let mut rep: Map<String, Value> = serde_json::from_value(json!({
            "email": "a@example.com",
            "firstName": "Ada",
            "attributes": {"title": ["Engineer"], "phone": ["1"], "keep": ["x"]},
        }))
        .unwrap();
        let patch = UserPatch {
            email: None,
            first_name: Some("Grace".into()),
            last_name: Some("Hopper".into()),
            attributes: Some(BTreeMap::from([
                ("title".to_owned(), vec!["Admiral".to_owned()]),
                ("phone".to_owned(), vec![]),
                ("new".to_owned(), vec!["y".to_owned()]),
            ])),
        };
        apply_patch(&mut rep, &patch);
        assert_eq!(
            Value::Object(rep),
            json!({
                "email": "a@example.com",
                "firstName": "Grace",
                "lastName": "Hopper",
                "attributes": {"title": ["Admiral"], "keep": ["x"], "new": ["y"]},
            })
        );
    }

    #[test]
    fn patches_create_missing_attributes() {
        for start in [json!({}), json!({"attributes": null})] {
            let mut rep: Map<String, Value> = serde_json::from_value(start).unwrap();
            let patch = UserPatch {
                email: Some("b@example.com".into()),
                attributes: Some(BTreeMap::from([("a".to_owned(), vec!["1".to_owned()])])),
                ..UserPatch::default()
            };
            apply_patch(&mut rep, &patch);
            assert_eq!(
                Value::Object(rep),
                json!({"email": "b@example.com", "username": "b@example.com", "attributes": {"a": ["1"]}})
            );
        }
    }

    #[test]
    fn display_name_falls_back_to_email() {
        let mut user: KcUser = serde_json::from_value(json!({
            "id": Uuid::now_v7(), "email": "a@example.com", "firstName": "Ada", "lastName": "",
        }))
        .unwrap();
        assert_eq!(user.display_name(), "Ada");
        user.last_name = "Lovelace".into();
        assert_eq!(user.display_name(), "Ada Lovelace");
        user.first_name.clear();
        user.last_name.clear();
        assert_eq!(user.display_name(), "a@example.com");
        assert!(!user.enabled, "a missing flag reads as disabled");
    }
}
