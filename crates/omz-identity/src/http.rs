use axum::Json;
use axum::extract::{Path, Query as QueryParams, State};
use axum::http::header::SET_COOKIE;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use omz_core::config::Secret;
use omz_core::{Actor, AppState, Error, Result, audit, settings};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::auth::{Me, catalog, me};
use crate::bootstrap::{BUILTIN_ROLES, GOOGLE_SETTING};
use crate::credentials::{check_new_password, only_password_change, policy_refusal};
use crate::flows::{self, Outcome, login_error_target, passkeys_unavailable, sign_in};
use crate::kc::{CLIENT_ID, Keycloak, PasswordKind, SECRET_SETTING, base_url, realm_name, token};
use crate::store::{
    self, Flow, KeyView, create_api_key, delete_session, key_owner, list_keys, take_login_state,
};
use crate::token::{Credential, claims, clear_session_cookie, credential};

const MAX_NAME: usize = 100;
const DEFAULT_PAGE: usize = 50;
const MAX_PAGE: usize = 200;
/// What Keycloak says when the password is right but the account must change it first.
const NOT_SET_UP: &str = "Account is not fully set up";

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct Login {
    email: String,
    password: String,
    /// A new password, when the password is temporary (403 `password_change_required`).
    new_password: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Providers {
    password: bool,
    google: bool,
    /// Whether passkeys work here: only on a server with a domain.
    passkey: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    kc_action_status: Option<String>,
}

/// One page of a list, `{"items":[…],"next_cursor":null}`.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Items<T> {
    items: Vec<T>,
    next_cursor: Option<String>,
}

impl<T> Items<T> {
    pub(crate) fn all(items: Vec<T>) -> Json<Self> {
        Self::page(items, None)
    }

    pub(crate) fn page(items: Vec<T>, next_cursor: Option<String>) -> Json<Self> {
        Json(Self { items, next_cursor })
    }
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct PageQuery {
    /// Items per page, 50 by default, 200 at most.
    limit: Option<usize>,
    /// `next_cursor` of the previous page.
    cursor: Option<String>,
}

/// The offset a cursor stands for; the server makes cursors from offsets.
pub(crate) fn offset(cursor: Option<&str>) -> Result<usize> {
    cursor.map_or(Ok(0), |cursor| {
        cursor.parse().map_err(|source| Error::BadRequest {
            code: "invalid_cursor",
            message: format!("the cursor was not made by the server: {source}"),
        })
    })
}

/// One page of `items` from `query`, with the cursor of the next page while there is one.
pub(crate) fn page<T>(items: Vec<T>, query: &PageQuery) -> Result<Json<Items<T>>> {
    let start = offset(query.cursor.as_deref())?;
    let limit = query.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let total = items.len();
    let end = start.saturating_add(limit);
    let next = (end < total).then(|| end.to_string());
    Ok(Items::page(
        items.into_iter().skip(start).take(limit).collect(),
        next,
    ))
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct CreateKey {
    name: String,
    /// Roles or permissions the key may use; the caller's own when absent.
    scopes: Option<Vec<String>>,
}

/// A new API key. The token is shown only here.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct CreatedKey {
    id: Uuid,
    token: String,
    name: String,
    scopes: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TokenSet {
    access_token: String,
}

#[utoipa::path(
    post, path = "/api/auth/login", operation_id = "auth.login", tag = "auth",
    summary = "Sign in with email and password",
    description = "With a temporary password, as after an admin reset, the answer is 403 `password_change_required`: \
                   send the same request again with `new_password` to choose a new one and sign in.",
    request_body = Login,
    responses(
        (status = 200, body = flows::LoginAnswer),
        (status = 401, description = "Wrong email or password"),
        (status = 403, description = "password_change_required or account_not_ready"),
    )
)]
pub(crate) async fn login(
    State(state): State<AppState>,
    Json(body): Json<Login>,
) -> Result<Response> {
    let oidc = Oidc::load(&state).await?;
    let (email, grant) = grant_any_email(&state, &oidc, body.email.trim(), &body.password).await?;
    let user = match grant {
        Grant::Tokens(set) => claims(&set.access_token)?.sub,
        Grant::NotSetUp => return change_temporary(&state, &email, body.new_password).await,
    };
    sign_in(&state, user).await
}

/// Signs in with the primary email or any secondary one: when Keycloak does not know `typed`, the account
/// whose `secondary_emails` holds it signs in under its primary email. Answers the email that worked.
async fn grant_any_email(
    state: &AppState,
    oidc: &Oidc,
    typed: &str,
    password: &str,
) -> Result<(String, Grant)> {
    match oidc.password_grant(state, typed, password).await {
        Err(
            error @ Error::Domain {
                code: "invalid_credentials",
                ..
            },
        ) => match primary_of_alias(state, typed).await? {
            Some(primary) => {
                let grant = oidc.password_grant(state, &primary, password).await?;
                Ok((primary, grant))
            }
            None => Err(error),
        },
        result => Ok((typed.to_owned(), result?)),
    }
}

/// The primary email of the account that has `email` as a secondary one.
async fn primary_of_alias(state: &AppState, email: &str) -> Result<Option<String>> {
    let owner = Keycloak::new(state).await?.user_by_alias(email).await?;
    Ok(owner
        .map(|user| user.email)
        .filter(|primary| !primary.is_empty() && !primary.eq_ignore_ascii_case(email)))
}

/// Signs in with a right temporary password: saves `new_password`, which the person must choose first.
async fn change_temporary(
    state: &AppState,
    email: &str,
    new_password: Option<String>,
) -> Result<Response> {
    let kc = Keycloak::new(state).await?;
    let user = kc.user_by_email(email).await?.ok_or(Error::Unauthorized)?;
    if !only_password_change(&kc.required_actions(user).await?) {
        return Err(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "account_not_ready",
            message: "this account must finish a step in the browser first".to_owned(),
            hint: "Sign in from the web app's sign-in page.",
        });
    }
    let Some(new_password) = new_password else {
        return Err(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "password_change_required",
            message: "this password is temporary; choose a new one".to_owned(),
            hint: "Send the request again with new_password.",
        });
    };
    check_new_password("new_password", &new_password)?;
    kc.reset_password(user, &Secret::new(new_password), PasswordKind::Permanent)
        .await
        .map_err(|error| policy_refusal("new_password", error))?;
    let actor = Actor::User {
        id: user,
        email: email.to_owned(),
        roles: Vec::new(),
    };
    audit::record(
        state.db()?.pool(),
        &actor,
        "access.password.change",
        &format!("user:{user}"),
        &json!({"temporary": true}),
    )
    .await?;
    sign_in(state, user).await
}

#[utoipa::path(
    post, path = "/api/auth/logout", operation_id = "auth.logout", tag = "auth",
    summary = "End the current session",
    responses((status = 204, description = "Signed out"))
)]
pub(crate) async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<Response> {
    if let Credential::Session { token, .. } = credential(&headers) {
        delete_session(state.db()?.pool(), token).await?;
    }
    Ok((
        StatusCode::NO_CONTENT,
        [(SET_COOKIE, clear_session_cookie())],
    )
        .into_response())
}

#[utoipa::path(
    get, path = "/api/me", operation_id = "auth.me", tag = "auth",
    summary = "The signed-in user with roles and permissions",
    responses((status = 200, body = Me), (status = 401, description = "Not signed in"))
)]
pub(crate) async fn get_me(State(state): State<AppState>, actor: Actor) -> Result<Json<Me>> {
    Ok(Json(me(&state, &actor).await?))
}

#[utoipa::path(
    get, path = "/api/auth/providers", operation_id = "auth.providers", tag = "auth",
    summary = "Which sign-in methods are available",
    responses((status = 200, body = Providers))
)]
pub(crate) async fn providers(State(state): State<AppState>) -> Result<Json<Providers>> {
    let (google, passkey) = match state.db() {
        Ok(db) => (
            settings::get::<bool>(db.pool(), GOOGLE_SETTING)
                .await?
                .unwrap_or(false),
            passkeys_unavailable(db.pool()).await?.is_none(),
        ),
        Err(_) => (false, false),
    };
    Ok(Json(Providers {
        password: true,
        google,
        passkey,
    }))
}

#[utoipa::path(
    get, path = "/api/auth/google/start", operation_id = "auth.google_start", tag = "auth",
    summary = "Start signing in with Google (browser redirect)",
    params(("return" = Option<String>, Query, description = "App path to land on afterwards, `/` by default")),
    responses((status = 303, description = "Redirect to Google through Keycloak"))
)]
pub(crate) async fn google_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    QueryParams(query): QueryParams<flows::ReturnQuery>,
) -> Result<Response> {
    let flow = Flow::Login {
        return_to: query.app_path()?,
    };
    let url = flows::begin(&state, &headers, flow, &[("kc_idp_hint", "google")]).await?;
    Ok(Redirect::to(url.as_str()).into_response())
}

#[utoipa::path(
    get, path = "/api/auth/callback", operation_id = "auth.callback", tag = "auth",
    summary = "Finish a browser sign-in or passkey registration (Keycloak redirects here)",
    params(
        ("code" = Option<String>, Query, description = "Authorization code"),
        ("state" = Option<String>, Query, description = "The state the server sent to Keycloak"),
        ("error" = Option<String>, Query, description = "OAuth error code when sign-in failed"),
        ("kc_action_status" = Option<String>, Query, description = "How a passkey registration ended"),
    ),
    responses((status = 303, description = "Signed in, redirect to the app"))
)]
pub(crate) async fn callback(
    State(state): State<AppState>,
    QueryParams(query): QueryParams<CallbackQuery>,
) -> Result<Response> {
    let Some(login_state) = query.state else {
        return Ok(Redirect::to(&login_error_target(query.error.as_deref())).into_response());
    };
    let pool = state.db()?.pool();
    let login = take_login_state(pool, &login_state)
        .await?
        .ok_or(Error::BadRequest {
            code: "invalid_login_state",
            message: "this sign-in expired or was already used".to_owned(),
        })?;
    let outcome = match query.code {
        Some(code) => {
            let set: TokenSet = Oidc::load(&state)
                .await?
                .token(
                    &state,
                    &[
                        ("grant_type", "authorization_code"),
                        ("code", &code),
                        ("redirect_uri", &login.redirect_uri),
                        ("code_verifier", &login.verifier),
                    ],
                )
                .await?;
            Outcome::SignedIn {
                user: claims(&set.access_token)?.sub,
                action: query.kc_action_status,
            }
        }
        None => Outcome::Failed(query.error.unwrap_or_else(|| "missing_code".to_owned())),
    };
    flows::finish(&state, login.flow, outcome).await
}

/// What Keycloak answered to an email and password.
#[derive(Debug)]
pub(crate) enum Grant {
    Tokens(TokenSet),
    /// The password is right, but the account must finish a required action first.
    NotSetUp,
}

/// Whether a password is the account's current one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PasswordCheck {
    Right,
    Wrong,
}

/// The `omz-server` client as seen from the token endpoint.
pub(crate) struct Oidc {
    base: reqwest::Url,
    realm: String,
    secret: String,
}

impl Oidc {
    pub(crate) async fn load(state: &AppState) -> Result<Self> {
        let pool = state.db()?.pool();
        let secret = settings::get::<String>(pool, SECRET_SETTING)
            .await?
            .ok_or(Error::NotReady)?;
        Ok(Self {
            base: base_url(state)?,
            realm: realm_name(pool).await?,
            secret,
        })
    }

    async fn token(&self, state: &AppState, grant: &[(&str, &str)]) -> Result<TokenSet> {
        let mut form = vec![
            ("client_id", CLIENT_ID),
            ("client_secret", self.secret.as_str()),
        ];
        form.extend_from_slice(grant);
        token(state.http(), &self.base, &self.realm, &form).await
    }

    /// Signs in with `email` and `password`; wrong ones are 401 `invalid_credentials`.
    pub(crate) async fn password_grant(
        &self,
        state: &AppState,
        email: &str,
        password: &str,
    ) -> Result<Grant> {
        let grant = [
            ("grant_type", "password"),
            ("username", email),
            ("password", password),
            ("scope", "openid"),
        ];
        match self.token(state, &grant).await {
            Ok(set) => Ok(Grant::Tokens(set)),
            Err(Error::Domain {
                code: "invalid_credentials",
                message,
                ..
            }) if message == NOT_SET_UP => Ok(Grant::NotSetUp),
            Err(error) => Err(error),
        }
    }

    /// Whether `password` is the current password of the account `email`, temporary or not.
    pub(crate) async fn check_password(
        &self,
        state: &AppState,
        email: &str,
        password: &str,
    ) -> Result<PasswordCheck> {
        match self.password_grant(state, email, password).await {
            Ok(_) => Ok(PasswordCheck::Right),
            Err(Error::Domain {
                code: "invalid_credentials",
                ..
            }) => Ok(PasswordCheck::Wrong),
            Err(error) => Err(error),
        }
    }
}

#[utoipa::path(
    get, path = "/api/keys", operation_id = "keys.list", tag = "keys",
    summary = "List your API keys",
    responses((status = 200, body = Items<KeyView>))
)]
pub(crate) async fn keys(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Items<KeyView>>> {
    let owner = actor.person().ok_or(Error::Unauthorized)?;
    Ok(Items::all(list_keys(state.db()?.pool(), owner).await?))
}

#[utoipa::path(
    post, path = "/api/keys", operation_id = "keys.create", tag = "keys",
    summary = "Create a personal API key",
    request_body = CreateKey,
    responses((status = 201, body = CreatedKey))
)]
pub(crate) async fn create_key(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<CreateKey>,
) -> Result<(StatusCode, Json<CreatedKey>)> {
    let owner = actor.person().ok_or(Error::Unauthorized)?;
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(Error::field(
            "invalid_name",
            "name",
            format!("Use 1 to {MAX_NAME} characters"),
        ));
    }
    let scopes = body.scopes.unwrap_or_else(|| held(&actor));
    check_scopes(&actor, &scopes, &catalog(&state))?;
    let key = create_api_key(&state, owner, name, &scopes).await?;
    Ok((
        StatusCode::CREATED,
        Json(CreatedKey {
            id: key.id,
            token: key.token,
            name: name.to_owned(),
            scopes,
        }),
    ))
}

fn held(actor: &Actor) -> Vec<String> {
    match actor {
        Actor::User { roles, .. } => roles.clone(),
        Actor::ApiKey { scopes, .. } => scopes.clone(),
        Actor::Anonymous | Actor::Setup | Actor::LocalRoot => Vec::new(),
    }
}

/// Scopes must be built-in roles or catalog permissions the actor holds itself.
pub(crate) fn check_scopes(actor: &Actor, scopes: &[String], catalog: &[String]) -> Result<()> {
    if scopes.is_empty() {
        return Err(Error::field(
            "invalid_scopes",
            "scopes",
            "Choose at least one scope",
        ));
    }
    for scope in scopes {
        if !BUILTIN_ROLES.contains(&scope.as_str()) && !catalog.contains(scope) {
            return Err(Error::field(
                "invalid_scopes",
                "scopes",
                format!("{scope} is not a scope"),
            ));
        }
        actor.require(scope)?;
    }
    Ok(())
}

#[utoipa::path(
    delete, path = "/api/keys/{id}", operation_id = "keys.delete", tag = "keys",
    summary = "Revoke an API key",
    params(("id" = Uuid, Path, description = "Key id")),
    responses((status = 204, description = "Revoked"), (status = 404, description = "No such key"))
)]
pub(crate) async fn delete_key(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    let pool = state.db()?.pool();
    let owner = key_owner(pool, id).await?;
    if actor.person() != Some(owner) && !actor.can("access:admin") {
        return Err(Error::NotFound { what: "api key" });
    }
    store::delete_key(pool, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use omz_core::{Actor, Error};
    use uuid::Uuid;

    use super::check_scopes;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn key_scopes_are_known_and_held() {
        let catalog = strings(&["people:read", "people:write"]);
        let member = Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: strings(&["member", "people:read"]),
        };
        assert!(check_scopes(&member, &strings(&["people:read", "member"]), &catalog).is_ok());
        assert!(matches!(
            check_scopes(&member, &strings(&["people:write"]), &catalog),
            Err(Error::Forbidden { permission }) if permission == "people:write"
        ));
        assert!(matches!(
            check_scopes(&member, &strings(&["admin"]), &catalog),
            Err(Error::Forbidden { .. })
        ));
        for bad in [strings(&[]), strings(&["people:read", "nope:read"])] {
            assert!(matches!(
                check_scopes(&member, &bad, &catalog),
                Err(Error::Invalid {
                    code: "invalid_scopes",
                    fields,
                    ..
                }) if fields.contains_key("scopes")
            ));
        }
        let admin = Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: strings(&["admin"]),
        };
        assert!(
            check_scopes(
                &admin,
                &strings(&["admin", "guest", "people:write"]),
                &catalog
            )
            .is_ok()
        );
    }
}
