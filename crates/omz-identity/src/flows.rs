//! Browser round trips through Keycloak: passkey sign-in, passkey registration, and handoffs, where
//! the system browser signs in for a desktop, mobile or command-line app that polls for the result.

use axum::Json;
use axum::extract::{Path, Query as QueryParams, State};
use axum::http::header::{CONTENT_TYPE, HOST, SET_COOKIE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Error, Result, settings};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{Me, forget_user, me, user_info};
use crate::bootstrap::{CALLBACK_PATH, GOOGLE_SETTING, PASSKEY_SETTING, public_url};
use crate::kc::{CLIENT_ID, realm_name};
use crate::store::{
    Claim, Flow, LoginState, claim_handoff, create_handoff, create_session, finish_handoff,
    open_handoff, save_login_state,
};
use crate::token::{pkce_challenge, random_token, session_cookie};

/// Keycloak's application-initiated action that registers a passkey.
pub(crate) const REGISTER_ACTION: &str = "webauthn-register-passwordless";
const NO_DOMAIN: &str = "no_domain";

/// A new session: the token is also set as the `omz_session` cookie.
#[derive(Debug, Serialize, ToSchema)]
pub struct LoginAnswer {
    session: String,
    user: Me,
}

/// Starts a session for `user` and answers with it, as every sign-in does.
pub async fn sign_in(state: &AppState, user: Uuid) -> Result<Response> {
    let session = create_session(state, user).await?;
    forget_user(user);
    let info = user_info(state, user).await?;
    let actor = Actor::User {
        id: user,
        email: info.email,
        roles: info.roles,
    };
    let user = me(state, &actor).await?;
    let cookie = session_cookie(&session);
    Ok(([(SET_COOKIE, cookie)], Json(LoginAnswer { session, user })).into_response())
}

/// Why passkeys are off, or `None` when Keycloak has them on for the server's domain.
pub(crate) async fn passkeys_unavailable(pool: &PgPool) -> Result<Option<&'static str>> {
    let rp_id = settings::get::<Option<String>>(pool, PASSKEY_SETTING)
        .await?
        .flatten();
    Ok(match rp_id {
        Some(_) => None,
        None => Some(NO_DOMAIN),
    })
}

fn passkeys_off(reason: &str) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "passkeys_unavailable",
        message: format!("passkeys are not available on this server ({reason})"),
        hint: "Browsers allow passkeys only on a domain name. Give the server a domain, then try again.",
    }
}

/// `raw` when it is a path in this app, such as `/settings/security?tab=1`; never another site.
pub(crate) fn app_path(raw: &str) -> Result<String> {
    let path = raw.trim();
    let inside = path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && !path.chars().any(char::is_control);
    if inside {
        Ok(path.to_owned())
    } else {
        Err(Error::BadRequest {
            code: "invalid_return",
            message: "return must be a path in the app, starting with a single /".to_owned(),
        })
    }
}

/// The Keycloak authorization URL for the browser at `public`, with PKCE and `extra` parameters.
pub(crate) fn auth_url(
    public: &str,
    realm: &str,
    state: &str,
    login: &LoginState,
    extra: &[(&str, &str)],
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
        .append_pair("redirect_uri", &login.redirect_uri)
        .append_pair("state", state)
        .append_pair("code_challenge", &pkce_challenge(&login.verifier))
        .append_pair("code_challenge_method", "S256")
        .extend_pairs(extra);
    Ok(url)
}

/// The server's public URL, else `https://<host>` from the host the browser used.
pub(crate) async fn origin(state: &AppState, pool: &PgPool, headers: &HeaderMap) -> Result<String> {
    public_url(state, pool)
        .await?
        .or_else(|| request_origin(headers))
        .ok_or(Error::BadRequest {
            code: "no_public_url",
            message: "the server does not know its public URL".to_owned(),
        })
}

/// The URL people open the server at: its public URL, else `https://<host>` from this request.
pub async fn public_origin(state: &AppState, headers: &HeaderMap) -> Result<String> {
    origin(state, state.db()?.pool(), headers).await
}

fn request_origin(headers: &HeaderMap) -> Option<String> {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(HOST))?;
    Some(format!("https://{}", host.to_str().ok()?))
}

/// Saves a round trip for `flow` and returns the Keycloak URL that starts it.
pub(crate) async fn begin(
    state: &AppState,
    headers: &HeaderMap,
    flow: Flow,
    extra: &[(&str, &str)],
) -> Result<Url> {
    let pool = state.db()?.pool();
    let public = origin(state, pool, headers).await?;
    let redirect_uri = format!("{public}{CALLBACK_PATH}");
    let verifier = random_token("")?;
    let login_state = random_token("")?;
    let login = LoginState {
        verifier,
        redirect_uri,
        flow,
    };
    save_login_state(pool, &login_state, &login).await?;
    let realm = realm_name(pool).await?;
    auth_url(&public, &realm, &login_state, &login, extra)
}

#[derive(Debug, Deserialize)]
pub(crate) struct ReturnQuery {
    #[serde(rename = "return")]
    return_to: Option<String>,
}

impl ReturnQuery {
    pub(crate) fn app_path(&self) -> Result<Option<String>> {
        self.return_to.as_deref().map(app_path).transpose()
    }
}

#[utoipa::path(
    get, path = "/api/auth/passkey/start", operation_id = "auth.passkey_start", tag = "auth",
    summary = "Start signing in with a passkey (browser redirect)",
    description = "Redirects into Keycloak's sign-in page, where the browser offers the passkeys saved for this \
                   server. It finishes through auth.callback and lands on `return`. Without a domain the browser \
                   lands on `/?login_error=passkeys_unavailable`.",
    params(("return" = Option<String>, Query, description = "App path to land on afterwards, `/` by default")),
    responses((status = 303, description = "Redirect to Keycloak"), (status = 400, description = "return is not an app path"))
)]
pub(crate) async fn passkey_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    QueryParams(query): QueryParams<ReturnQuery>,
) -> Result<Response> {
    let return_to = query.app_path()?;
    if passkeys_unavailable(state.db()?.pool()).await?.is_some() {
        return Ok(Redirect::to(&login_error_target(Some("passkeys_unavailable"))).into_response());
    }
    let url = begin(&state, &headers, Flow::Login { return_to }, PASSKEY_PROMPT).await?;
    Ok(Redirect::to(url.as_str()).into_response())
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct RegisterPasskey {
    /// App path the browser lands on afterwards, with `?passkey=added|cancelled|error|wrong_account`.
    /// Without it the browser shows a page saying to return to the app.
    #[serde(rename = "return")]
    return_to: Option<String>,
}

/// Where to send the browser to add a passkey.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct RegisterUrl {
    url: String,
}

#[utoipa::path(
    post, path = "/api/me/passkeys/register", operation_id = "me.passkey_register", tag = "me",
    summary = "Get the browser URL that adds a passkey to your account",
    description = "Open the URL in a browser: Keycloak asks you to sign in if needed, then your device creates the \
                   passkey. Desktop and mobile apps open it in the system browser.",
    request_body = RegisterPasskey,
    responses(
        (status = 200, body = RegisterUrl),
        (status = 409, description = "passkeys_unavailable: the server has no domain"),
    )
)]
pub(crate) async fn passkey_register(
    State(state): State<AppState>,
    headers: HeaderMap,
    actor: Actor,
    Json(body): Json<RegisterPasskey>,
) -> Result<Json<RegisterUrl>> {
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let return_to = body.return_to.as_deref().map(app_path).transpose()?;
    if let Some(reason) = passkeys_unavailable(state.db()?.pool()).await? {
        return Err(passkeys_off(reason));
    }
    let email = user_info(&state, person).await?.email;
    let flow = Flow::Register { person, return_to };
    let extra = [
        ("kc_action", REGISTER_ACTION),
        ("login_hint", email.as_str()),
    ];
    let url = begin(&state, &headers, flow, &extra).await?;
    Ok(Json(RegisterUrl { url: url.into() }))
}

/// Asks Keycloak for the sign-in page even when the browser still has a Keycloak session.
const PASSKEY_PROMPT: &[(&str, &str)] = &[("prompt", "login")];

/// How the system browser signs in for a handoff.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Method {
    Passkey,
    Google,
}

impl Method {
    fn as_str(self) -> &'static str {
        match self {
            Self::Passkey => "passkey",
            Self::Google => "google",
        }
    }

    /// Extra sign-in parameters. A passkey sign-in always runs the ceremony, even when an earlier
    /// Keycloak session in the same browser outlived the app's.
    fn extra(method: &str) -> &'static [(&'static str, &'static str)] {
        if method == "google" {
            &[("kc_idp_hint", "google")]
        } else {
            PASSKEY_PROMPT
        }
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct CreateHandoff {
    method: Method,
}

/// A sign-in for another app to finish in the system browser. The poll token is shown only here.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Handoff {
    id: Uuid,
    /// Open this in the system browser.
    url: String,
    /// Send it to `auth.handoff_claim`; keep it secret.
    poll_token: String,
    expires_at: DateTime<Utc>,
}

#[utoipa::path(
    post, path = "/api/auth/handoff", operation_id = "auth.handoff_create", tag = "auth",
    summary = "Start a sign-in that the system browser finishes for this app",
    description = "For desktop, mobile and command-line apps. Open `url` in the system browser, then call \
                   auth.handoff_claim with `poll_token` every two seconds until it answers with a session. \
                   It expires after ten minutes.",
    request_body = CreateHandoff,
    responses(
        (status = 201, body = Handoff),
        (status = 409, description = "passkeys_unavailable or google_unavailable"),
    )
)]
pub(crate) async fn handoff_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateHandoff>,
) -> Result<(StatusCode, Json<Handoff>)> {
    let pool = state.db()?.pool();
    match body.method {
        Method::Passkey => {
            if let Some(reason) = passkeys_unavailable(pool).await? {
                return Err(passkeys_off(reason));
            }
        }
        Method::Google => {
            let google = settings::get::<bool>(pool, GOOGLE_SETTING).await?;
            if google != Some(true) {
                return Err(Error::Domain {
                    status: StatusCode::CONFLICT,
                    code: "google_unavailable",
                    message: "Google sign-in is not set up on this server".to_owned(),
                    hint: "An admin can set it up under Settings.",
                });
            }
        }
    }
    let public = origin(&state, pool, &headers).await?;
    let handoff = create_handoff(pool, body.method.as_str()).await?;
    Ok((
        StatusCode::CREATED,
        Json(Handoff {
            id: handoff.id,
            url: format!("{public}/api/auth/handoff/{}/open", handoff.id),
            poll_token: handoff.poll_token,
            expires_at: handoff.expires_at,
        }),
    ))
}

#[utoipa::path(
    get, path = "/api/auth/handoff/{id}/open", operation_id = "auth.handoff_open", tag = "auth",
    summary = "Open a handoff sign-in in the browser (browser redirect)",
    params(("id" = Uuid, Path, description = "Handoff id")),
    responses(
        (status = 303, description = "Redirect to Keycloak"),
        (status = 410, description = "The handoff expired or was used; a page says to start again"),
    )
)]
pub(crate) async fn handoff_open(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Response> {
    let Some(method) = open_handoff(state.db()?.pool(), id).await? else {
        return Ok(page(
            StatusCode::GONE,
            "This sign-in link expired",
            "Start signing in again in the app.",
        ));
    };
    let url = begin(
        &state,
        &headers,
        Flow::Handoff { id },
        Method::extra(&method),
    )
    .await?;
    Ok(Redirect::to(url.as_str()).into_response())
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct ClaimHandoff {
    poll_token: String,
}

/// The browser has not finished signing in yet.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Pending {
    /// Always `pending`.
    status: &'static str,
}

#[utoipa::path(
    post, path = "/api/auth/handoff/{id}/claim", operation_id = "auth.handoff_claim", tag = "auth",
    summary = "Collect the session of a handoff sign-in",
    description = "202 while the browser has not finished, 200 with the session once (as auth.login answers), \
                   410 once the handoff expired.",
    params(("id" = Uuid, Path, description = "Handoff id")),
    request_body = ClaimHandoff,
    responses(
        (status = 200, body = LoginAnswer),
        (status = 202, body = Pending),
        (status = 404, description = "No handoff with this id and poll token"),
        (status = 410, description = "handoff_expired"),
    )
)]
pub(crate) async fn handoff_claim(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(body): Json<ClaimHandoff>,
) -> Result<Response> {
    match claim_handoff(state.db()?.pool(), id, &body.poll_token).await? {
        Claim::Unknown => Err(Error::NotFound { what: "handoff" }),
        Claim::Expired => Err(Error::Domain {
            status: StatusCode::GONE,
            code: "handoff_expired",
            message: "this sign-in expired".to_owned(),
            hint: "Start signing in again.",
        }),
        Claim::Pending => {
            Ok((StatusCode::ACCEPTED, Json(Pending { status: "pending" })).into_response())
        }
        Claim::Done(person) => sign_in(&state, person).await,
    }
}

/// How a round trip came back from Keycloak.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// Signed in as this Keycloak user; `action` is `kc_action_status` for registrations.
    SignedIn { user: Uuid, action: Option<String> },
    /// Keycloak sent an OAuth error, such as `access_denied`, or no code.
    Failed(String),
}

/// Finishes the round trip saved for `flow`.
pub(crate) async fn finish(state: &AppState, flow: Flow, outcome: Outcome) -> Result<Response> {
    match (flow, outcome) {
        (Flow::Login { return_to }, Outcome::SignedIn { user, .. }) => {
            let session = create_session(state, user).await?;
            let target = return_to.unwrap_or_else(|| "/".to_owned());
            Ok((
                [(SET_COOKIE, session_cookie(&session))],
                Redirect::to(&target),
            )
                .into_response())
        }
        (Flow::Login { .. }, Outcome::Failed(error)) => {
            Ok(Redirect::to(&login_error_target(Some(&error))).into_response())
        }
        (Flow::Register { person, return_to }, outcome) => {
            let result = registration_result(person, &outcome);
            Ok(match return_to {
                Some(path) => Redirect::to(&with_query(&path, "passkey", result)).into_response(),
                None => registration_page(result),
            })
        }
        (Flow::Handoff { id }, Outcome::SignedIn { user, .. }) => {
            if finish_handoff(state.db()?.pool(), id, user).await? {
                Ok(page(
                    StatusCode::OK,
                    "You are signed in",
                    "Return to the app; it continues on its own. You can close this tab.",
                ))
            } else {
                Ok(page(
                    StatusCode::GONE,
                    "This sign-in link expired",
                    "Start signing in again in the app.",
                ))
            }
        }
        (Flow::Handoff { .. }, Outcome::Failed(_)) => Ok(page(
            StatusCode::OK,
            "Sign-in did not finish",
            "Return to the app and try again.",
        )),
    }
}

/// `added`, `cancelled`, `error` or `wrong_account`, from what Keycloak reported.
pub(crate) fn registration_result(person: Uuid, outcome: &Outcome) -> &'static str {
    match outcome {
        Outcome::SignedIn { user, .. } if *user != person => "wrong_account",
        Outcome::SignedIn { action, .. } => match action.as_deref() {
            Some("success") => "added",
            Some("cancelled") => "cancelled",
            Some(_) | None => "error",
        },
        Outcome::Failed(_) => "error",
    }
}

fn registration_page(result: &str) -> Response {
    let (title, text) = registration_words(result);
    page(StatusCode::OK, title, text)
}

/// The title and text of the page that ends a passkey registration with `result`.
fn registration_words(result: &str) -> (&'static str, &'static str) {
    match result {
        "added" => (
            "Passkey added",
            "Return to the app. You can close this tab.",
        ),
        "cancelled" => ("No passkey was added", "Return to the app to try again."),
        "wrong_account" => (
            "Signed in as someone else",
            "The passkey went to the account signed in on this browser. Sign out of it and try again.",
        ),
        _ => (
            "The passkey was not added",
            "Return to the app and try again.",
        ),
    }
}

/// `path` with `key=value` added to its query.
pub(crate) fn with_query(path: &str, key: &str, value: &str) -> String {
    let separator = if path.contains('?') { '&' } else { '?' };
    format!("{path}{separator}{key}={value}")
}

/// Where a failed browser sign-in lands: the app, told the OAuth error code.
pub(crate) fn login_error_target(error: Option<&str>) -> String {
    let code: String = error
        .unwrap_or("missing_code")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    format!("/?login_error={code}")
}

/// A small page for the browser at the end of a round trip that has no app page to return to.
pub(crate) fn page(status: StatusCode, title: &str, text: &str) -> Response {
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
         <title>{title}</title><style>body{{font:16px/1.5 system-ui,sans-serif;margin:0;\
         display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1c}}\
         main{{max-width:28rem;padding:2rem}}h1{{font-size:1.4rem;margin:0 0 .5rem}}\
         @media (prefers-color-scheme:dark){{body{{background:#151515;color:#ececec}}}}</style></head>\
         <body><main><h1>{title}</h1><p>{text}</p></main></body></html>"
    );
    (status, [(CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

#[cfg(test)]
mod tests {
    use axum::http::{HeaderMap, HeaderValue};
    use uuid::Uuid;

    use super::{
        Method, Outcome, app_path, auth_url, login_error_target, registration_result,
        registration_words, request_origin, with_query,
    };
    use crate::store::{Flow, LoginState};

    #[test]
    fn registration_pages_say_what_happened() {
        let titles = ["added", "cancelled", "wrong_account", "error", "other"]
            .map(|result| registration_words(result).0);
        assert_eq!(
            titles,
            [
                "Passkey added",
                "No passkey was added",
                "Signed in as someone else",
                "The passkey was not added",
                "The passkey was not added",
            ]
        );
    }

    #[test]
    fn failed_browser_sign_ins_return_to_the_app() {
        assert_eq!(
            login_error_target(Some("access_denied")),
            "/?login_error=access_denied"
        );
        assert_eq!(login_error_target(Some("a&b=<c>")), "/?login_error=abc");
        assert_eq!(login_error_target(None), "/?login_error=missing_code");
    }

    #[test]
    fn sign_ins_go_through_keycloak_with_pkce() {
        let login = LoginState {
            verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".to_owned(),
            redirect_uri: "https://work.example.com/api/auth/callback".to_owned(),
            flow: Flow::Login { return_to: None },
        };
        let url = auth_url(
            "https://work.example.com",
            "omz",
            "st",
            &login,
            &[("kc_idp_hint", "google")],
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
        let plain = auth_url("https://w.example.com", "omz", "s", &login, &[]).unwrap();
        assert!(plain.as_str().ends_with("code_challenge_method=S256"));
        assert!(auth_url("not a url", "omz", "s", &login, &[]).is_err());
    }

    #[test]
    fn return_paths_stay_in_the_app() {
        for good in ["/", "/settings/security", "/x?tab=1&y=2"] {
            assert_eq!(app_path(good).unwrap(), good);
        }
        assert_eq!(app_path("  /a ").unwrap(), "/a");
        for bad in [
            "",
            "x",
            "//evil.example.com",
            "https://evil.example.com",
            "/\\evil.example.com",
            "/a\nb",
        ] {
            assert!(app_path(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn registrations_report_how_they_ended() {
        let person = Uuid::now_v7();
        let signed_in = |user, action: Option<&str>| Outcome::SignedIn {
            user,
            action: action.map(str::to_owned),
        };
        let cases = [
            (signed_in(person, Some("success")), "added"),
            (signed_in(person, Some("cancelled")), "cancelled"),
            (signed_in(person, Some("error")), "error"),
            (signed_in(person, None), "error"),
            (signed_in(Uuid::now_v7(), Some("success")), "wrong_account"),
            (Outcome::Failed("access_denied".to_owned()), "error"),
        ];
        for (outcome, want) in cases {
            assert_eq!(registration_result(person, &outcome), want, "{outcome:?}");
        }
    }

    #[test]
    fn queries_are_appended() {
        assert_eq!(with_query("/s", "passkey", "added"), "/s?passkey=added");
        assert_eq!(
            with_query("/s?a=1", "passkey", "added"),
            "/s?a=1&passkey=added"
        );
    }

    #[test]
    fn handoffs_pick_the_identity_provider() {
        assert_eq!(Method::extra("google"), &[("kc_idp_hint", "google")]);
        assert_eq!(Method::extra("passkey"), &[("prompt", "login")]);
        assert_eq!(Method::Google.as_str(), "google");
        assert_eq!(Method::Passkey.as_str(), "passkey");
    }

    #[test]
    fn the_origin_comes_from_the_forwarded_host_first() {
        let mut headers = HeaderMap::new();
        assert_eq!(request_origin(&headers), None);
        headers.insert("host", HeaderValue::from_static("203.0.113.7:7443"));
        assert_eq!(
            request_origin(&headers).as_deref(),
            Some("https://203.0.113.7:7443")
        );
        headers.insert(
            "x-forwarded-host",
            HeaderValue::from_static("work.example.com"),
        );
        assert_eq!(
            request_origin(&headers).as_deref(),
            Some("https://work.example.com")
        );
    }
}
