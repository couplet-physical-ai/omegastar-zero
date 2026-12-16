use axum::Json;
use axum::extract::{Path, Query as QueryParams, State};
use axum::http::header::{HOST, SET_COOKIE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use omz_core::{Actor, AppState, Error, Result, settings};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{Me, catalog, forget_user, me, user_info};
use crate::bootstrap::{BUILTIN_ROLES, CALLBACK_PATH, GOOGLE_SETTING, public_url};
use crate::kc::{CLIENT_ID, SECRET_SETTING, base_url, realm_name, token};
use crate::store::{
    self, KeyView, create_api_key, create_session, delete_session, key_owner, list_keys,
    save_login_state, take_login_state,
};
use crate::token::{
    Credential, claims, clear_session_cookie, credential, pkce_challenge, random_token,
    session_cookie,
};

const MAX_NAME: usize = 100;

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct Login {
    email: String,
    password: String,
}

/// A new session: the token is also set as the `omz_session` cookie.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct LoginAnswer {
    session: String,
    user: Me,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Providers {
    password: bool,
    google: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

/// One page of a list, `{"items":[…],"next_cursor":null}`.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Items<T> {
    items: Vec<T>,
    next_cursor: Option<String>,
}

impl<T> Items<T> {
    pub(crate) fn all(items: Vec<T>) -> Json<Self> {
        Json(Self {
            items,
            next_cursor: None,
        })
    }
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
struct TokenSet {
    access_token: String,
}

#[utoipa::path(
    post, path = "/api/auth/login", operation_id = "auth.login", tag = "auth",
    summary = "Sign in with email and password",
    request_body = Login,
    responses((status = 200, body = LoginAnswer), (status = 401, description = "Wrong email or password"))
)]
pub(crate) async fn login(
    State(state): State<AppState>,
    Json(body): Json<Login>,
) -> Result<Response> {
    let client = Oidc::load(&state).await?;
    let set: TokenSet = client
        .token(
            &state,
            &[
                ("grant_type", "password"),
                ("username", body.email.trim()),
                ("password", &body.password),
                ("scope", "openid"),
            ],
        )
        .await?;
    let user = claims(&set.access_token)?.sub;
    let session = create_session(&state, user).await?;
    forget_user(user);
    let info = user_info(&state, user).await?;
    let actor = Actor::User {
        id: user,
        email: info.email,
        roles: info.roles,
    };
    let user = me(&state, &actor).await?;
    let cookie = session_cookie(&session);
    Ok(([(SET_COOKIE, cookie)], Json(LoginAnswer { session, user })).into_response())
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
    let google = match state.db() {
        Ok(db) => settings::get::<bool>(db.pool(), GOOGLE_SETTING)
            .await?
            .unwrap_or(false),
        Err(_) => false,
    };
    Ok(Json(Providers {
        password: true,
        google,
    }))
}

#[utoipa::path(
    get, path = "/api/auth/google/start", operation_id = "auth.google_start", tag = "auth",
    summary = "Start signing in with Google (browser redirect)",
    responses((status = 303, description = "Redirect to Google through Keycloak"))
)]
pub(crate) async fn google_start(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response> {
    let pool = state.db()?.pool();
    let public = public_url(&state, pool)
        .await?
        .or_else(|| request_origin(&headers))
        .ok_or(Error::BadRequest {
            code: "no_public_url",
            message: "the server does not know its public URL".to_owned(),
        })?;
    let redirect_uri = format!("{public}{CALLBACK_PATH}");
    let verifier = random_token("")?;
    let login_state = random_token("")?;
    save_login_state(pool, &login_state, &verifier, &redirect_uri).await?;
    let realm = realm_name(pool).await?;
    let location = google_auth_url(&public, &realm, &redirect_uri, &login_state, &verifier)?;
    Ok(Redirect::to(location.as_str()).into_response())
}

/// The Keycloak authorization URL that sends the browser straight on to Google, with PKCE.
pub(crate) fn google_auth_url(
    public: &str,
    realm: &str,
    redirect_uri: &str,
    state: &str,
    verifier: &str,
) -> Result<Url> {
    let mut url = Url::parse(public).map_err(|source| Error::BadRequest {
        code: "invalid_url",
        message: format!("invalid public URL {public}: {source}"),
    })?;
    url.set_path(&format!("/kc/realms/{realm}/protocol/openid-connect/auth"));
    url.query_pairs_mut()
        .append_pair("client_id", CLIENT_ID)
        .append_pair("response_type", "code")
        .append_pair("scope", "openid")
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", state)
        .append_pair("code_challenge", &pkce_challenge(verifier))
        .append_pair("code_challenge_method", "S256")
        .append_pair("kc_idp_hint", "google");
    Ok(url)
}

/// `https://<host>` from the host the browser used, when no public URL is configured.
fn request_origin(headers: &HeaderMap) -> Option<String> {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(HOST))?;
    Some(format!("https://{}", host.to_str().ok()?))
}

#[utoipa::path(
    get, path = "/api/auth/callback", operation_id = "auth.callback", tag = "auth",
    summary = "Finish a browser sign-in (Keycloak redirects here)",
    params(
        ("code" = Option<String>, Query, description = "Authorization code"),
        ("state" = Option<String>, Query, description = "The state sent by auth.google_start"),
        ("error" = Option<String>, Query, description = "OAuth error code when sign-in failed"),
    ),
    responses((status = 303, description = "Signed in, redirect to the app"))
)]
pub(crate) async fn callback(
    State(state): State<AppState>,
    QueryParams(query): QueryParams<CallbackQuery>,
) -> Result<Response> {
    let (Some(code), Some(login_state)) = (query.code, query.state) else {
        return Ok(Redirect::to(&login_error_target(query.error.as_deref())).into_response());
    };
    let pool = state.db()?.pool();
    let (verifier, redirect_uri) =
        take_login_state(pool, &login_state)
            .await?
            .ok_or(Error::BadRequest {
                code: "invalid_login_state",
                message: "this sign-in expired or was already used".to_owned(),
            })?;
    let client = Oidc::load(&state).await?;
    let set: TokenSet = client
        .token(
            &state,
            &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", &redirect_uri),
                ("code_verifier", &verifier),
            ],
        )
        .await?;
    let session = create_session(&state, claims(&set.access_token)?.sub).await?;
    Ok(([(SET_COOKIE, session_cookie(&session))], Redirect::to("/")).into_response())
}

/// Where a failed browser sign-in lands: the app, told the OAuth error code.
fn login_error_target(error: Option<&str>) -> String {
    let code: String = error
        .unwrap_or("missing_code")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    format!("/?login_error={code}")
}

/// The `omz-server` client as seen from the token endpoint.
struct Oidc {
    base: Url,
    realm: String,
    secret: String,
}

impl Oidc {
    async fn load(state: &AppState) -> Result<Self> {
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
        return Err(Error::BadRequest {
            code: "invalid_name",
            message: format!("a key name has 1 to {MAX_NAME} characters"),
        });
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
        return Err(Error::BadRequest {
            code: "invalid_scopes",
            message: "a key needs at least one scope".to_owned(),
        });
    }
    for scope in scopes {
        if !BUILTIN_ROLES.contains(&scope.as_str()) && !catalog.contains(scope) {
            return Err(Error::BadRequest {
                code: "invalid_scopes",
                message: format!("unknown scope {scope}"),
            });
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

    use super::{check_scopes, google_auth_url, login_error_target};

    #[test]
    fn failed_browser_sign_ins_return_to_the_app() {
        assert_eq!(
            login_error_target(Some("access_denied")),
            "/?login_error=access_denied"
        );
        assert_eq!(login_error_target(Some("a&b=<c>")), "/?login_error=abc");
        assert_eq!(login_error_target(None), "/?login_error=missing_code");
    }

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
                Err(Error::BadRequest {
                    code: "invalid_scopes",
                    ..
                })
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

    #[test]
    fn google_sign_in_goes_through_keycloak_with_pkce() {
        let url = google_auth_url(
            "https://work.example.com",
            "omz",
            "https://work.example.com/api/auth/callback",
            "st",
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        )
        .unwrap();
        assert_eq!(
            url.as_str(),
            "https://work.example.com/kc/realms/omz/protocol/openid-connect/auth?client_id=omz-server\
             &response_type=code&scope=openid\
             &redirect_uri=https%3A%2F%2Fwork.example.com%2Fapi%2Fauth%2Fcallback&state=st\
             &code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256\
             &kc_idp_hint=google"
        );
        assert!(google_auth_url("not a url", "omz", "x", "s", "v").is_err());
    }
}
