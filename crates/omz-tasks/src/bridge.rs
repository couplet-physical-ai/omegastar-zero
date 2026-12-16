//! The module's way into the engine.
//!
//! The engine has one system account, made by the module on its first sign-up, which the engine
//! makes its admin. Its session only administers: the workspace, people, API keys and webhooks.
//! Everything a person does goes through that person's own engine API key, so the engine records
//! them as the actor and checks their own rights. A key is minted by impersonating the person,
//! kept in the module secrets as `key:<person id>`, and minted again when the engine refuses it.

use std::future::Future;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result, settings};
use omz_services::engines;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{Instant, sleep};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::engine::{ENDPOINT_SETTING, Endpoint};
use crate::kaneo::{Call, Kaneo, engine_error, is_unauthorized};
use crate::model::{items, text};
use crate::{ID, people};

/// The system account's email; `.invalid` never delivers mail.
pub(crate) const SYSTEM_EMAIL: &str = "omz-system@tasks.omz.invalid";
const SYSTEM_NAME: &str = "Omegastar Zero";
/// The secret with the system account's password.
pub(crate) const SYSTEM_PASSWORD: &str = "SYSTEM_PASSWORD";
/// The secret with an adopted engine's database URL, used to lift the rate limit of minted keys.
pub(crate) const ENGINE_DATABASE: &str = "ENGINE_DATABASE_URL";
const WORKSPACE_SETTING: &str = "tasks.workspace";
pub(crate) const WORKSPACE_NAME: &str = "Omegastar Zero";
const WORKSPACE_SLUG: &str = "omz";
const KEY_NAME: &str = "omz-bridge";
const HEALTH_WAIT: Duration = Duration::from_secs(120);
const NOT_SET_UP_HINT: &str = "An admin turns Tasks on in Admin, Modules; the server then starts the task engine within a minute.";

/// The workspace every OMZ project lives in, on the engine it was made on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Workspace {
    engine: String,
    id: String,
}

/// The system account's session, per engine root URL.
static SESSION: Mutex<Option<(String, String)>> = Mutex::new(None);
/// Minting one key at a time keeps two first calls of a person from minting two.
static MINTING: AsyncMutex<()> = AsyncMutex::const_new(());
/// One sign-in of the system account at a time.
/// An engine takes only its first sign-up, so of two first calls that both found no account, the second was refused.
/// The password is read under the same lock, so the call that keeps it is the one that signs up with it.
static SIGNING_IN: AsyncMutex<()> = AsyncMutex::const_new(());

/// Drops the cached system session, after a restore or when the engine moved.
pub(crate) fn forget_session() {
    *SESSION.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

fn cached_session(engine: &str) -> Option<String> {
    SESSION
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .filter(|(root, _)| root == engine)
        .map(|(_, token)| token.clone())
}

fn keep_session(engine: &str, token: &str) {
    *SESSION.lock().unwrap_or_else(PoisonError::into_inner) =
        Some((engine.to_owned(), token.to_owned()));
}

/// The 503 answered while there is no engine to talk to.
pub(crate) fn not_set_up(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "tasks_not_set_up",
        message: message.to_owned(),
        hint: NOT_SET_UP_HINT,
    }
}

fn system_account(error: &Error) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "tasks_not_set_up",
        message: format!("the task engine's system account cannot sign in: {error}"),
        hint: "The engine was set up by someone else. Point Tasks at an empty engine, or adopt it with its system password.",
    }
}

/// The system account's session, one sign-in at a time ([`SIGNING_IN`]).
/// A session another call got while this one waited is used, unless it is `seen`: the one this call
/// had before, which the engine refused. Otherwise it signs in, or signs up on a new engine.
async fn system_session<P, F>(kaneo: &Kaneo, seen: Option<String>, password: P) -> Result<String>
where
    P: FnOnce() -> F,
    F: Future<Output = Result<String>>,
{
    let _one = SIGNING_IN.lock().await;
    let engine = kaneo.root();
    if let Some(token) = cached_session(&engine).filter(|token| Some(token) != seen.as_ref()) {
        return Ok(token);
    }
    let password = password().await?;
    let token = match kaneo.sign_in(SYSTEM_EMAIL, &password).await {
        Err(error) if is_unauthorized(&error) => kaneo
            .sign_up(SYSTEM_NAME, SYSTEM_EMAIL, &password)
            .await
            .map_err(|refusal| system_account(&refusal))?,
        other => other?,
    };
    keep_session(&engine, &token);
    Ok(token)
}

/// The name of the secret with a person's engine API key.
pub(crate) fn key_secret(person: Uuid) -> String {
    format!("key:{person}")
}

/// A connected engine.
#[derive(Debug, Clone)]
pub(crate) struct Bridge {
    pub(crate) kaneo: Kaneo,
    pub(crate) workspace: String,
    managed: bool,
}

/// The engine the module runs or adopted, ready for calls.
pub(crate) async fn connect(state: &AppState) -> Result<Bridge> {
    let endpoint: Option<Endpoint> = settings::get(state.db()?.pool(), ENDPOINT_SETTING).await?;
    let endpoint = endpoint.ok_or_else(|| not_set_up("the task engine has not started yet"))?;
    bootstrap(state, &endpoint).await
}

/// Signs in the system account (making it on a new engine), and finds or makes the workspace.
pub(crate) async fn bootstrap(state: &AppState, endpoint: &Endpoint) -> Result<Bridge> {
    let kaneo = Kaneo::new(state.http(), &endpoint.url, &endpoint.origin)?;
    let mut bridge = Bridge {
        kaneo,
        workspace: String::new(),
        managed: endpoint.managed,
    };
    bridge.workspace = bridge.ensure_workspace(state).await?;
    Ok(bridge)
}

/// The engine workspace last set up, if any.
pub(crate) async fn workspace(state: &AppState) -> Result<Option<String>> {
    let stored: Option<Workspace> = settings::get(state.db()?.pool(), WORKSPACE_SETTING).await?;
    Ok(stored.map(|workspace| workspace.id))
}

/// Waits until the engine answers its health check.
pub(crate) async fn wait_healthy(state: &AppState, endpoint: &Endpoint) -> Result<()> {
    let kaneo = Kaneo::new(state.http(), &endpoint.url, &endpoint.origin)?;
    let deadline = Instant::now() + HEALTH_WAIT;
    while !kaneo.healthy().await {
        if Instant::now() > deadline {
            return Err(not_set_up("the task engine did not become healthy"));
        }
        sleep(Duration::from_secs(1)).await;
    }
    Ok(())
}

impl Bridge {
    /// The system account's session, signing in when there is none.
    async fn session(&self, state: &AppState) -> Result<String> {
        if let Some(token) = cached_session(&self.kaneo.root()) {
            return Ok(token);
        }
        self.sign_in(state).await
    }

    /// A new session of the system account, which is made on an engine nobody signed up to yet.
    /// It reads the module secrets, so the live test covers it; [`system_session`] has the unit test.
    #[cfg_attr(test, mutants::skip)]
    async fn sign_in(&self, state: &AppState) -> Result<String> {
        let seen = cached_session(&self.kaneo.root());
        system_session(&self.kaneo, seen, || {
            omz_services::ensure_secret(state, ID, SYSTEM_PASSWORD)
        })
        .await
    }

    /// Runs `call` as the system account, signing in again once when its session ended.
    pub(crate) async fn admin(&self, state: &AppState, call: &Call) -> Result<Value> {
        let token = self.session(state).await?;
        match self.kaneo.run(call, &token).await {
            Err(error) if is_unauthorized(&error) => {
                let token = self.sign_in(state).await?;
                self.kaneo.run(call, &token).await
            }
            other => other,
        }
    }

    /// Runs `call` as `person` with their own key.
    /// The key is minted first when needed, and again once when the engine refuses it.
    pub(crate) async fn as_person(
        &self,
        state: &AppState,
        person: Uuid,
        call: &Call,
    ) -> Result<Value> {
        let key = self.key(state, person, None).await?;
        match self.kaneo.run(call, &key).await {
            Err(error) if is_unauthorized(&error) => {
                let key = self.key(state, person, Some(&key)).await?;
                self.kaneo.run(call, &key).await
            }
            other => other,
        }
    }

    /// The person's key; a new one when the kept one is `refused`.
    async fn key(&self, state: &AppState, person: Uuid, refused: Option<&str>) -> Result<String> {
        let name = key_secret(person);
        let usable = |key: Option<String>| key.filter(|key| Some(key.as_str()) != refused);
        if let Some(key) = usable(omz_services::secret(state, ID, &name).await?) {
            return Ok(key);
        }
        let _minting = MINTING.lock().await;
        if let Some(key) = usable(omz_services::secret(state, ID, &name).await?) {
            return Ok(key);
        }
        let user = people::ensure(state, self, person).await?;
        let key = self.mint(state, &user).await?;
        omz_services::put_secret(state, ID, &name, &key).await?;
        people::key_ready(state, person).await?;
        Ok(key)
    }

    /// A short session as engine user `user`.
    async fn impersonate(&self, state: &AppState, user: &str) -> Result<String> {
        let token = self.session(state).await?;
        match self.kaneo.impersonate(&token, user).await {
            Err(error) if is_unauthorized(&error) => {
                let token = self.sign_in(state).await?;
                self.kaneo.impersonate(&token, user).await
            }
            other => other,
        }
    }

    /// A new API key of engine user `user`, made in a short session as them.
    async fn mint(&self, state: &AppState, user: &str) -> Result<String> {
        let session = self.impersonate(state, user).await?;
        let made = self
            .kaneo
            .run(
                &Call::post(&["auth", "api-key", "create"], json!({"name": KEY_NAME})),
                &session,
            )
            .await;
        self.sign_out(&session).await;
        let made = made?;
        let key = text(&made, "key");
        if key.is_empty() {
            return Err(engine_error("the task engine made no API key".to_owned()));
        }
        if let Err(error) = self.unlimit(state, &text(&made, "id")).await {
            warn!(%error, "a minted task engine key keeps the engine's rate limit");
        }
        Ok(key)
    }

    async fn sign_out(&self, session: &str) {
        let signed_out = self
            .kaneo
            .run(&Call::post(&["auth", "sign-out"], json!({})), session)
            .await;
        if let Err(error) = signed_out {
            debug!(%error, "the minting session did not sign out; it ends within the hour");
        }
    }

    /// Lifts the engine's per-key rate limit off key `id`, which the engine's API does not allow.
    async fn unlimit(&self, state: &AppState, id: &str) -> Result<()> {
        let url = if self.managed {
            let server = engines::server_connection(state)?;
            engines::engine_database(state, ID)
                .await?
                .and_then(|database| database.url(&server))
                .map(String::from)
        } else {
            omz_services::secret(state, ID, ENGINE_DATABASE).await?
        };
        let Some(url) = url else {
            debug!("no engine database to lift the key rate limit in");
            return Ok(());
        };
        let mut connection = PgConnection::connect(&url).await?;
        sqlx::query("UPDATE apikey SET rate_limit_enabled = false WHERE id = $1")
            .bind(id)
            .execute(&mut connection)
            .await?;
        connection.close().await?;
        Ok(())
    }

    async fn ensure_workspace(&self, state: &AppState) -> Result<String> {
        let pool = state.db()?.pool();
        let engine = self.kaneo.root();
        let stored: Option<Workspace> = settings::get(pool, WORKSPACE_SETTING).await?;
        if let Some(workspace) = stored.filter(|workspace| workspace.engine == engine) {
            return Ok(workspace.id);
        }
        let id = if let Some(id) = self.find_workspace(state).await? {
            id
        } else {
            self.make_workspace(state).await?
        };
        self.admin(
            state,
            &Call::post(
                &["auth", "organization", "update-role"],
                json!({"roleName": "member", "organizationId": id, "data": {"permission": member_permissions()}}),
            ),
        )
        .await?;
        settings::set(
            pool,
            WORKSPACE_SETTING,
            &Workspace {
                engine,
                id: id.clone(),
            },
        )
        .await?;
        Ok(id)
    }

    async fn make_workspace(&self, state: &AppState) -> Result<String> {
        self.admin(
            state,
            &Call::post(
                &["auth", "organization", "create"],
                json!({"name": WORKSPACE_NAME, "slug": WORKSPACE_SLUG}),
            ),
        )
        .await?;
        self.find_workspace(state)
            .await?
            .ok_or_else(|| engine_error("the task engine made no workspace".to_owned()))
    }

    async fn find_workspace(&self, state: &AppState) -> Result<Option<String>> {
        let list = self
            .admin(state, &Call::get(&["workspace"]).what("workspace"))
            .await?;
        Ok(items(&list)
            .iter()
            .find(|workspace| text(workspace, "slug") == WORKSPACE_SLUG)
            .map(|workspace| text(workspace, "id"))
            .filter(|id| !id.is_empty()))
    }
}

/// What a workspace member may do: everything on projects, tasks and labels but delete projects.
/// The engine's default member may not assign or delete tasks.
fn member_permissions() -> Value {
    json!({
        "organization": [],
        "member": [],
        "invitation": [],
        "team": [],
        "ac": ["read"],
        "project": ["create", "read", "update"],
        "task": ["create", "read", "update", "delete", "assign"],
        "label": ["create", "read", "update", "delete"],
        "workspace": ["read"],
    })
}

#[cfg(test)]
mod tests {
    use std::future::ready;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use axum::{Json, Router, serve};
    use omz_core::crypto::install_crypto_provider;
    use reqwest::Client;
    use serde_json::{Value, json};
    use tokio::net::TcpListener;
    use tokio::time::sleep;
    use uuid::Uuid;

    use super::{
        cached_session, forget_session, keep_session, key_secret, member_permissions, not_set_up,
        system_session,
    };
    use crate::kaneo::{Kaneo, engine_error};

    type Answer = (StatusCode, HeaderMap, Json<Value>);

    /// An engine like Kaneo with password registration off: only its first account signs up.
    #[derive(Default)]
    struct Engine {
        password: Mutex<Option<String>>,
        sign_ups: AtomicUsize,
        sessions: AtomicUsize,
    }

    fn refusal(status: StatusCode, message: &str) -> Answer {
        (status, HeaderMap::new(), Json(json!({"message": message})))
    }

    fn new_session(engine: &Engine) -> Answer {
        let n = engine.sessions.fetch_add(1, Ordering::SeqCst);
        let mut headers = HeaderMap::new();
        headers.insert("set-auth-token", format!("session-{n}").parse().unwrap());
        (StatusCode::OK, headers, Json(json!({})))
    }

    async fn engine_sign_in(State(engine): State<Arc<Engine>>, Json(body): Json<Value>) -> Answer {
        // Slow enough that two first calls both get here before either signs up.
        sleep(Duration::from_millis(50)).await;
        if body["password"] == "down" {
            return refusal(StatusCode::INTERNAL_SERVER_ERROR, "down");
        }
        let known = engine.password.lock().unwrap().clone();
        if known.is_some() && known.as_deref() == body["password"].as_str() {
            new_session(&engine)
        } else {
            refusal(StatusCode::UNAUTHORIZED, "Invalid email or password")
        }
    }

    async fn engine_sign_up(State(engine): State<Arc<Engine>>, Json(body): Json<Value>) -> Answer {
        engine.sign_ups.fetch_add(1, Ordering::SeqCst);
        let mut password = engine.password.lock().unwrap();
        if password.is_some() {
            return refusal(
                StatusCode::BAD_REQUEST,
                "Password registration is currently disabled",
            );
        }
        *password = body["password"].as_str().map(str::to_owned);
        drop(password);
        new_session(&engine)
    }

    async fn listen(engine: Arc<Engine>) -> String {
        let app = Router::new()
            .route("/api/auth/sign-in/email", post(engine_sign_in))
            .route("/api/auth/sign-up/email", post(engine_sign_up))
            .with_state(engine);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { serve(listener, app).await.unwrap() });
        url
    }

    /// One test, since the system session is the process's.
    #[tokio::test]
    async fn the_system_account_signs_up_once_and_sessions_are_kept_per_engine() {
        install_crypto_provider();
        let engine = Arc::new(Engine::default());
        let url = listen(Arc::clone(&engine)).await;
        let kaneo = Kaneo::new(&Client::new(), &url, &url).unwrap();
        let pw = || ready(Ok("pw".to_owned()));
        let (one, two) = tokio::join!(
            system_session(&kaneo, None, pw),
            system_session(&kaneo, None, pw)
        );
        let (one, two) = (one.unwrap(), two.unwrap());
        assert_eq!(
            one, two,
            "the second first call takes the first one's session"
        );
        assert_eq!(engine.sign_ups.load(Ordering::SeqCst), 1);
        let again = system_session(&kaneo, Some(one.clone()), pw).await.unwrap();
        assert_ne!(again, one, "a refused session is not used again");
        let unread = || ready(Err(engine_error("the password was read".to_owned())));
        let kept = system_session(&kaneo, Some("older".to_owned()), unread).await;
        assert_eq!(kept.unwrap(), again);
        let down = system_session(&kaneo, Some(again), || ready(Ok("down".to_owned()))).await;
        assert!(down.unwrap_err().to_string().contains("500"));
        assert_eq!(engine.sign_ups.load(Ordering::SeqCst), 1);
        forget_session();
        sessions_are_kept_per_engine_and_forgotten();
    }

    fn sessions_are_kept_per_engine_and_forgotten() {
        keep_session("http://a", "t1");
        assert_eq!(cached_session("http://a").as_deref(), Some("t1"));
        assert_eq!(cached_session("http://b"), None);
        forget_session();
        assert_eq!(cached_session("http://a"), None);
    }

    #[test]
    fn names_and_refusals() {
        assert_eq!(
            key_secret(Uuid::from_u128(1)),
            "key:00000000-0000-0000-0000-000000000001"
        );
        let error = not_set_up("x");
        assert_eq!(error.status().as_u16(), 503);
        assert_eq!(error.body().error.code, "tasks_not_set_up");
        let task = &member_permissions()["task"];
        assert!(task.as_array().unwrap().iter().any(|p| p == "assign"));
        assert!(
            !member_permissions()["project"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p == "delete")
        );
    }
}
