//! Vaultwarden's admin API: invites, account states and the `Shared` organization.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use axum::http::StatusCode;
use axum::http::header::{COOKIE, SET_COOKIE};
use omz_core::config::Secret;
use omz_core::{AppState, Error, PersonRef, Result};
use reqwest::{Client, RequestBuilder, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::info;

/// Name of the organization every person shares items through.
pub(crate) const SHARED_ORG: &str = "Shared";
const COOKIE_NAME: &str = "VW_ADMIN";
const HINT_VAULT: &str =
    "Check that Vaultwarden runs and that the server's vault admin token matches its ADMIN_TOKEN.";

/// Admin sessions by Vaultwarden URL. Vaultwarden rate-limits admin sign-ins, so a session is reused until it expires.
static SESSIONS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

/// Where a person's vault account stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Account {
    /// No Vaultwarden account for this email.
    None,
    /// Invited; the person has not chosen a master password yet.
    Invited,
    Registered,
    Disabled,
}

/// An account counts as enabled when the list does not say.
const fn enabled() -> bool {
    true
}

/// A user as Vaultwarden's admin API lists it.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct VaultUser {
    pub(crate) id: String,
    pub(crate) email: String,
    #[serde(default)]
    pub(crate) name: String,
    /// 0 registered, 1 invited. Vaultwarden 1.37 never sends 2 here; a disabled account has `userEnabled` false.
    #[serde(rename = "_status")]
    status: i32,
    /// Whether the account may sign in: `userEnabled`, which only the admin API's user list carries.
    #[serde(rename = "userEnabled", default = "enabled")]
    enabled: bool,
    /// Organizations the user is a confirmed member of.
    #[serde(default)]
    pub(crate) organizations: Vec<VaultOrg>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct VaultOrg {
    pub(crate) id: String,
    pub(crate) name: String,
    /// The member's role: 0 owner, 1 admin, 2 user, 3 manager.
    #[serde(rename = "type", default)]
    pub(crate) role: Option<i64>,
}

/// Vaultwarden's membership type for an organization admin, who may invite and confirm members.
pub(crate) const ORG_ADMIN: i64 = 1;

impl VaultOrg {
    /// Whether the member may confirm others: an owner or an admin.
    pub(crate) fn manages(&self) -> bool {
        matches!(self.role, Some(0 | ORG_ADMIN))
    }
}

impl VaultUser {
    pub(crate) fn account(&self) -> Account {
        match (self.enabled, self.status) {
            (false, _) | (true, 2..) => Account::Disabled,
            (true, 1) => Account::Invited,
            (true, _) => Account::Registered,
        }
    }

    pub(crate) fn is(&self, email: &str) -> bool {
        self.email.trim().eq_ignore_ascii_case(email.trim())
    }

    pub(crate) fn shared_org(&self) -> Option<&VaultOrg> {
        self.organizations.iter().find(|org| org.name == SHARED_ORG)
    }
}

/// The id of the `Shared` organization, if any member of it exists.
pub(crate) fn shared_org_id(users: &[VaultUser]) -> Option<String> {
    users
        .iter()
        .find_map(|user| user.shared_org().map(|org| org.id.clone()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Switch {
    Enable,
    Disable,
}

/// Client for the admin API of the Vaultwarden behind `config.vault`.
#[derive(Debug)]
pub(crate) struct VaultAdmin<'a> {
    http: &'a Client,
    base: &'a str,
    token: &'a Secret,
}

impl<'a> VaultAdmin<'a> {
    pub(crate) fn new(state: &'a AppState) -> Result<Self> {
        let vault = &state.config().vault;
        match (vault.url.as_deref(), vault.admin_password.as_ref()) {
            (Some(base), Some(token)) => Ok(Self {
                http: state.http(),
                base: base.trim_end_matches('/'),
                token,
            }),
            (None, _) | (_, None) => Err(Error::Domain {
                status: StatusCode::SERVICE_UNAVAILABLE,
                code: "vault_not_configured",
                message: "the password vault is not configured".to_owned(),
                hint: "Finish setup, or set vault.url and vault.admin_password in server.toml.",
            }),
        }
    }

    async fn login(&self) -> Result<String> {
        let response = self
            .http
            .post(format!("{}/admin", self.base))
            .form(&[("token", self.token.expose())])
            .send()
            .await
            .map_err(upstream)?;
        let cookie = response
            .headers()
            .get_all(SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find_map(session_cookie);
        match cookie {
            Some(cookie) => {
                lock().insert(self.base.to_owned(), cookie.clone());
                Ok(cookie)
            }
            None => Err(vault_error(response).await),
        }
    }

    async fn send(&self, request: impl Fn(&Client) -> RequestBuilder) -> Result<Response> {
        let cached = lock().get(self.base).cloned();
        let cookie = match cached {
            Some(cookie) => cookie,
            None => self.login().await?,
        };
        let response = self.send_with(&request, &cookie).await?;
        if response.status() != StatusCode::UNAUTHORIZED {
            return checked(response).await;
        }
        let cookie = self.login().await?;
        checked(self.send_with(&request, &cookie).await?).await
    }

    async fn send_with(
        &self,
        request: &impl Fn(&Client) -> RequestBuilder,
        cookie: &str,
    ) -> Result<Response> {
        request(self.http)
            .header(COOKIE, format!("{COOKIE_NAME}={cookie}"))
            .send()
            .await
            .map_err(upstream)
    }

    /// Signs in with the admin token, without reusing a stored session.
    pub(crate) async fn verify(&self) -> Result<()> {
        self.login().await.map(drop)
    }

    pub(crate) async fn users(&self) -> Result<Vec<VaultUser>> {
        let url = format!("{}/admin/users", self.base);
        let response = self.send(|http| http.get(&url)).await?;
        response.json().await.map_err(upstream)
    }

    pub(crate) async fn invite(&self, email: &str) -> Result<()> {
        let url = format!("{}/admin/invite", self.base);
        let body = json!({ "email": email.trim().to_lowercase() });
        self.send(|http| http.post(&url).json(&body))
            .await
            .map(drop)
    }

    /// Sets `user`'s role in organization `org`, as the admin page's role menu does.
    pub(crate) async fn set_org_role(&self, user: &str, org: &str, role: i64) -> Result<()> {
        let url = format!("{}/admin/users/org_type", self.base);
        let body = json!({ "user_type": role.to_string(), "user_uuid": user, "org_uuid": org });
        self.send(|http| http.post(&url).json(&body))
            .await
            .map(drop)
    }

    /// Deletes the account with every item in its personal vault and its memberships.
    pub(crate) async fn delete_user(&self, user: &str) -> Result<()> {
        let url = format!("{}/admin/users/{user}/delete", self.base);
        self.send(|http| http.post(&url).json(&json!({})))
            .await
            .map(drop)
    }

    async fn switch(&self, user: &VaultUser, to: Switch) -> Result<()> {
        let action = match to {
            Switch::Enable => "enable",
            Switch::Disable => "disable",
        };
        let url = format!("{}/admin/users/{}/{action}", self.base, user.id);
        self.send(|http| http.post(&url).json(&json!({})))
            .await
            .map(drop)
    }

    // Vaultwarden routes these posts only with `Content-Type: application/json` (`format =
    // "application/json"`); without a JSON body it answers 404 and the account stays as it was.
    async fn delete(&self, user: &VaultUser) -> Result<()> {
        let url = format!("{}/admin/users/{}/delete", self.base, user.id);
        self.send(|http| http.post(&url).json(&json!({})))
            .await
            .map(drop)
    }

    async fn find(&self, email: &str) -> Result<Option<VaultUser>> {
        Ok(self.users().await?.into_iter().find(|user| user.is(email)))
    }

    /// Invites `email`, or re-enables a disabled account. An invited or registered account stays as it is.
    pub(crate) async fn ensure_account(&self, email: &str) -> Result<()> {
        match self.find(email).await? {
            None => self.invite(email).await,
            Some(user) if user.account() == Account::Disabled => {
                self.switch(&user, Switch::Enable).await
            }
            Some(_) => Ok(()),
        }
    }
}

fn lock() -> MutexGuard<'static, BTreeMap<String, String>> {
    SESSIONS.lock().unwrap_or_else(PoisonError::into_inner)
}

fn session_cookie(header: &str) -> Option<String> {
    let pair = header.split(';').next()?.trim();
    let value = pair.strip_prefix(COOKIE_NAME)?.strip_prefix('=')?;
    (!value.is_empty()).then(|| value.to_owned())
}

fn upstream(source: reqwest::Error) -> Error {
    Error::Upstream {
        service: "vault",
        source,
    }
}

async fn checked(response: Response) -> Result<Response> {
    if response.status().is_success() {
        Ok(response)
    } else {
        Err(vault_error(response).await)
    }
}

async fn vault_error(response: Response) -> Error {
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|body| body.get("message")?.as_str().map(str::to_owned))
        .unwrap_or_else(|| text.chars().take(200).collect());
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "vault_error",
        message: format!("Vaultwarden answered {status}: {}", detail.trim()),
        hint: HINT_VAULT,
    }
}

/// Checks that the server reaches Vaultwarden and that its admin token works.
pub async fn bootstrap(state: &AppState) -> Result<()> {
    let admin = VaultAdmin::new(state)?;
    admin.verify().await?;
    let users = admin.users().await?;
    info!(accounts = users.len(), "vault admin access works");
    Ok(())
}

/// Invites the person to Vaultwarden, so they can choose a master password in the app.
/// An existing account is kept; a disabled one is enabled again.
pub async fn provision(state: &AppState, person: &PersonRef) -> Result<()> {
    VaultAdmin::new(state)?.ensure_account(&person.email).await
}

/// Disables the person's Vaultwarden account, which also ends their vault sessions.
pub async fn deactivate(state: &AppState, person: &PersonRef) -> Result<()> {
    let admin = VaultAdmin::new(state)?;
    match admin.find(&person.email).await? {
        Some(user) if user.account() != Account::Disabled => {
            admin.switch(&user, Switch::Disable).await
        }
        Some(_) | None => Ok(()),
    }
}

/// Deletes the person's Vaultwarden account and their personal vault. Items in shared organizations stay.
pub async fn delete(state: &AppState, person: &PersonRef) -> Result<()> {
    let admin = VaultAdmin::new(state)?;
    match admin.find(&person.email).await? {
        Some(user) => admin.delete(&user).await,
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::{Account, VaultOrg, VaultUser};
    use serde_json::json;

    #[test]
    fn a_disabled_account_is_the_one_vaultwarden_lists_as_not_enabled() {
        let listed = |status: i32, enabled: Option<bool>| {
            let mut user = json!({ "id": "u", "email": "u@example.com", "_status": status });
            if let Some(enabled) = enabled {
                user["userEnabled"] = json!(enabled);
            }
            serde_json::from_value::<VaultUser>(user).unwrap().account()
        };
        assert_eq!(listed(0, Some(true)), Account::Registered);
        assert_eq!(listed(1, Some(true)), Account::Invited);
        assert_eq!(listed(0, Some(false)), Account::Disabled);
        assert_eq!(listed(1, Some(false)), Account::Disabled);
        assert_eq!(listed(0, None), Account::Registered);
        assert_eq!(listed(2, None), Account::Disabled);
    }

    #[test]
    fn owners_and_admins_manage_an_organization() {
        let org = |role| VaultOrg {
            id: "o".into(),
            name: "Shared".into(),
            role,
        };
        for (role, manages) in [
            (Some(0), true),
            (Some(1), true),
            (Some(2), false),
            (Some(3), false),
            (None, false),
        ] {
            assert_eq!(org(role).manages(), manages, "{role:?}");
        }
    }
}
