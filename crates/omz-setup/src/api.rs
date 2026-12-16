//! `/api/setup/*`: progress for anyone during setup, inputs for the holder of the setup token.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::Stream;
use futures_util::stream::unfold;
use omz_core::{Actor, Db, Error, Mode};
use serde::{Deserialize, Serialize};
use utoipa::{OpenApi, ToSchema};

use crate::database::{self, Dsn};
use crate::machine::{Setup, Start};
use crate::serverfile::save_database_url;
use crate::state::{Need, SetupState, StepId};
use crate::{SetupError, peers};

#[derive(OpenApi)]
#[openapi(paths(state, events, database, domain, sso, admin, retry))]
pub(crate) struct SetupApi;

pub(crate) fn router(setup: Setup) -> Router {
    Router::new()
        .route("/api/setup/state", get(state))
        .route("/api/setup/events", get(events))
        .route("/api/setup/database", post(database))
        .route("/api/setup/domain", post(domain))
        .route("/api/setup/sso", post(sso))
        .route("/api/setup/admin", post(admin))
        .route("/api/setup/retry", post(retry))
        .with_state(setup)
}

fn authorize(setup: &Setup, actor: &Actor) -> Result<(), Error> {
    if setup.app().mode() == Mode::Ready {
        return Err(Error::Conflict {
            code: "setup_complete",
            message: "setup is already complete".to_owned(),
        });
    }
    match actor {
        Actor::Setup | Actor::LocalRoot => Ok(()),
        Actor::Anonymous => Err(Error::Unauthorized),
        Actor::User { .. } | Actor::ApiKey { .. } => Err(Error::Forbidden {
            permission: "setup".to_owned(),
        }),
    }
}

fn step_of(need: Need) -> StepId {
    match need {
        Need::Database => StepId::Database,
        Need::Domain => StepId::Domain,
        Need::Sso => StepId::Sso,
        Need::Admin => StepId::Admin,
    }
}

/// Fails unless the server waits for `need` now, then marks its step running.
fn start_input(setup: &Setup, need: Need) -> Result<(), SetupError> {
    let step = step_of(need);
    if setup.state().needs == Some(need) && setup.begin(step, Start::PendingOrFailed) {
        Ok(())
    } else {
        Err(SetupError::WrongStep { step })
    }
}

fn expect_need(setup: &Setup, need: Need) -> Result<(), SetupError> {
    if setup.state().needs == Some(need) {
        Ok(())
    } else {
        Err(SetupError::WrongStep {
            step: step_of(need),
        })
    }
}

/// Read the setup progress.
#[utoipa::path(get, path = "/api/setup/state", operation_id = "setup.state", tag = "setup",
    summary = "Read the setup progress; with the setup token it includes the pairing code",
    responses((status = 200, description = "Setup progress", body = SetupState)))]
async fn state(State(setup): State<Setup>, actor: Actor) -> Json<SetupState> {
    Json(if actor == Actor::Setup {
        setup.state_with_code()
    } else {
        setup.state()
    })
}

fn stream(setup: &Setup, actor: &Actor) -> impl Stream<Item = Result<Event, axum::Error>> + use<> {
    let code = (*actor == Actor::Setup).then(|| setup.pairing_code().to_owned());
    unfold((setup.subscribe(), true), move |(mut changes, first)| {
        let code = code.clone();
        async move {
            if !first && changes.changed().await.is_err() {
                return None;
            }
            let mut state = changes.borrow_and_update().clone();
            state.pairing_code = code;
            Some((Event::default().json_data(&state), (changes, false)))
        }
    })
}

/// Stream the setup progress as server-sent events.
#[utoipa::path(get, path = "/api/setup/events", operation_id = "setup.events", tag = "setup",
    summary = "Stream the setup progress as server-sent events, one per change",
    responses((status = 200, description = "Event stream of setup progress objects", content_type = "text/event-stream", body = SetupState)))]
async fn events(
    State(setup): State<Setup>,
    actor: Actor,
) -> Sse<impl Stream<Item = Result<Event, axum::Error>>> {
    Sse::new(stream(&setup, &actor)).keep_alive(KeepAlive::default())
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct DatabaseInput {
    /// `postgres://user:password@host:5432/database`
    url: String,
}

/// Connect the database.
#[utoipa::path(post, path = "/api/setup/database", operation_id = "setup.database", tag = "setup",
    summary = "Give the PostgreSQL connection string; the server checks it, creates its schemas and migrates",
    request_body = DatabaseInput,
    responses((status = 200, description = "Setup progress", body = SetupState)))]
async fn database(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<DatabaseInput>,
) -> Result<Json<SetupState>, Error> {
    authorize(&setup, &actor)?;
    expect_need(&setup, Need::Database)?;
    let dsn = Dsn::parse(&input.url).map_err(|error| error.on_field("url"))?;
    start_input(&setup, Need::Database)?;
    let outcome = connect(&setup, dsn).await;
    setup.settle(StepId::Database, outcome.as_deref()).await;
    outcome.map_err(|error| error.on_field("url"))?;
    Ok(Json(setup.state_with_code()))
}

async fn connect(setup: &Setup, dsn: Dsn) -> Result<String, SetupError> {
    let detail = database::prepare(&dsn).await?;
    if setup.app().db().is_err() {
        let db = Db::connect(&dsn.url).await?;
        setup.app().attach_db(db).await?;
    }
    save_database_url(setup.config_path(), &dsn.url)?;
    setup.set_dsn(dsn);
    Ok(detail)
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct DomainInput {
    /// A DNS name pointing at this server, or null to keep the address and pinned certificate.
    domain: Option<String>,
    /// Turn on Meetings at `meet.<domain>` when setup completes; default true. Ignored without a domain.
    meetings: Option<bool>,
}

/// A lowercase DNS name of at least two labels whose last label is not numeric.
pub(crate) fn valid_domain(text: &str) -> Result<String, SetupError> {
    let domain = text.trim().trim_end_matches('.').to_ascii_lowercase();
    let labels: Vec<&str> = domain.split('.').collect();
    let label_ok = |label: &&str| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    };
    let tld_ok = labels
        .last()
        .is_some_and(|tld| tld.chars().any(|c| c.is_ascii_alphabetic()));
    if labels.len() >= 2 && domain.len() <= 253 && labels.iter().all(label_ok) && tld_ok {
        Ok(domain)
    } else {
        Err(SetupError::Field {
            code: "invalid_domain",
            field: "domain",
            message: format!(
                "{} is not a domain name, such as work.example.com",
                text.trim()
            ),
        })
    }
}

/// Choose a domain, or keep the address.
#[utoipa::path(post, path = "/api/setup/domain", operation_id = "setup.domain", tag = "setup",
    summary = "Set the server's domain, which turns on Let's Encrypt certificates, or skip with null",
    request_body = DomainInput,
    responses((status = 200, description = "Setup progress", body = SetupState)))]
async fn domain(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<DomainInput>,
) -> Result<Json<SetupState>, Error> {
    authorize(&setup, &actor)?;
    expect_need(&setup, Need::Domain)?;
    match input.domain {
        None => {
            start_input(&setup, Need::Domain)?;
            setup.settle(StepId::Domain, Ok("skipped")).await;
        }
        Some(text) => {
            let domain = valid_domain(&text)?;
            setup.want_meetings(input.meetings);
            setup.choose_domain(domain).await;
        }
    }
    Ok(Json(setup.state_with_code()))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct SsoInput {
    google: Option<GoogleInput>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct GoogleInput {
    client_id: String,
    client_secret: String,
}

/// Turn on Google sign-in, or skip.
#[utoipa::path(post, path = "/api/setup/sso", operation_id = "setup.sso", tag = "setup",
    summary = "Turn on Google sign-in with an OAuth client, or skip with null; Google needs a domain",
    request_body = SsoInput,
    responses((status = 200, description = "Setup progress", body = SetupState)))]
async fn sso(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<SsoInput>,
) -> Result<Json<SetupState>, Error> {
    authorize(&setup, &actor)?;
    expect_need(&setup, Need::Sso)?;
    if input.google.is_some() && setup.chosen_domain().is_none() {
        return Err(SetupError::Invalid {
            code: "domain_required",
            message: "Google sign-in needs a domain".to_owned(),
        }
        .into());
    }
    start_input(&setup, Need::Sso)?;
    let outcome = match input.google {
        None => Ok("skipped"),
        Some(google) => {
            peers::configure_google(setup.app(), google.client_id, google.client_secret)
                .await
                .map(|()| "Google sign-in on")
                .map_err(SetupError::from)
        }
    };
    setup.settle(StepId::Sso, outcome.as_ref().copied()).await;
    outcome?;
    Ok(Json(setup.state_with_code()))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct AdminInput {
    name: String,
    email: String,
    password: String,
}

/// The first admin's credentials, shown once.
#[derive(Debug, Serialize, ToSchema)]
struct AdminCreated {
    /// Personal API key for the CLI and agents.
    api_key: String,
    /// Session token, also usable as the `omz_session` cookie.
    session: String,
}

fn check_admin(input: &AdminInput) -> Result<(), SetupError> {
    let invalid = |code, field, message: &str| SetupError::Field {
        code,
        field,
        message: message.to_owned(),
    };
    if input.name.trim().is_empty() {
        return Err(invalid("invalid_name", "name", "A name is required"));
    }
    let email = input.email.trim();
    if email
        .split_once('@')
        .is_none_or(|(user, host)| user.is_empty() || !host.contains('.'))
    {
        return Err(invalid(
            "invalid_email",
            "email",
            "Enter an email address like name@example.org",
        ));
    }
    if input.password.chars().count() < 8 {
        return Err(invalid(
            "weak_password",
            "password",
            "Use at least 8 characters",
        ));
    }
    Ok(())
}

async fn create_admin(setup: &Setup, input: &AdminInput) -> Result<AdminCreated, SetupError> {
    let keys = peers::create_admin(
        setup.app(),
        input.name.trim(),
        &input.email.trim().to_ascii_lowercase(),
        &input.password,
    )
    .await?;
    setup.complete().await?;
    Ok(AdminCreated {
        api_key: keys.api_key,
        session: keys.session,
    })
}

/// Create the first admin and finish setup.
#[utoipa::path(post, path = "/api/setup/admin", operation_id = "setup.admin", tag = "setup",
    summary = "Create the first admin, finish setup and get an API key and a session",
    request_body = AdminInput,
    responses((status = 200, description = "The admin's API key and session", body = AdminCreated)))]
async fn admin(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<AdminInput>,
) -> Result<Json<AdminCreated>, Error> {
    authorize(&setup, &actor)?;
    expect_need(&setup, Need::Admin)?;
    check_admin(&input)?;
    start_input(&setup, Need::Admin)?;
    let outcome = create_admin(&setup, &input).await;
    let detail = format!("admin {}", input.email.trim());
    setup
        .settle(StepId::Admin, outcome.as_ref().map(|_| detail.as_str()))
        .await;
    Ok(Json(outcome?))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct RetryInput {
    step: StepId,
}

/// Run a failed step again.
#[utoipa::path(post, path = "/api/setup/retry", operation_id = "setup.retry", tag = "setup",
    summary = "Run a failed step again; input steps wait for their input again",
    request_body = RetryInput,
    responses((status = 200, description = "Setup progress", body = SetupState)))]
async fn retry(
    State(setup): State<Setup>,
    actor: Actor,
    Json(input): Json<RetryInput>,
) -> Result<Json<SetupState>, Error> {
    authorize(&setup, &actor)?;
    if !setup.reset(input.step) {
        return Err(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "step_not_failed",
            message: format!("the {:?} step has not failed", input.step),
            hint: "Only failed steps can be retried; read GET /api/setup/state.",
        });
    }
    setup.wake();
    Ok(Json(setup.state_with_code()))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode};
    use futures_util::StreamExt;
    use omz_core::{Actor, Config, Mode};
    use serde_json::{Value, json};
    use tokio::time::{Duration, Instant, sleep};
    use tower::ServiceExt;
    use uuid::Uuid;

    use super::{router, valid_domain};
    use crate::SetupError;
    use crate::machine::Setup;
    use crate::state::{Need, Status, StepId};
    use crate::testing::{CODE, database, fixture};

    const READY_FOR_DOMAIN: [StepId; 8] = [
        StepId::Images,
        StepId::Database,
        StepId::Keycloak,
        StepId::Vaultwarden,
        StepId::Zulip,
        StepId::Identity,
        StepId::Passwords,
        StepId::Chat,
    ];

    fn user() -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: vec!["admin".into()],
        }
    }

    async fn call(
        setup: &Setup,
        method: Method,
        path: &str,
        actor: Actor,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        request.extensions_mut().insert(actor);
        let response = router(setup.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn post(setup: &Setup, path: &str, body: Value) -> (StatusCode, Value) {
        call(setup, Method::POST, path, Actor::Setup, body).await
    }

    fn code(body: &Value) -> &str {
        body["error"]["code"].as_str().unwrap_or_default()
    }

    #[tokio::test]
    async fn only_the_token_holder_sees_the_pairing_code() {
        let fx = fixture(&[]);
        let (status, anonymous) = call(
            &fx.setup,
            Method::GET,
            "/api/setup/state",
            Actor::Anonymous,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(anonymous.get("pairing_code"), None);
        assert_eq!(anonymous["needs"], json!("database"));
        let (_, holder) = call(
            &fx.setup,
            Method::GET,
            "/api/setup/state",
            Actor::Setup,
            Value::Null,
        )
        .await;
        assert_eq!(holder["pairing_code"], json!(CODE));
    }

    #[tokio::test]
    async fn inputs_need_the_token_and_setup_mode() {
        let fx = fixture(&[]);
        let body = json!({"url": "postgres://u:p@h/db"});
        let (status, _) = call(
            &fx.setup,
            Method::POST,
            "/api/setup/database",
            Actor::Anonymous,
            body.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = call(
            &fx.setup,
            Method::POST,
            "/api/setup/database",
            user(),
            body.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        fx.setup.app().set_mode(Mode::Ready);
        let (status, answer) = post(&fx.setup, "/api/setup/database", body).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "setup_complete")
        );
    }

    #[tokio::test]
    async fn inputs_out_of_turn_are_refused() {
        let fx = fixture(&[]);
        for (path, body) in [
            ("/api/setup/domain", json!({"domain": null})),
            ("/api/setup/sso", json!({"google": null})),
            (
                "/api/setup/admin",
                json!({"name": "A", "email": "a@example.com", "password": "12345678"}),
            ),
        ] {
            let (status, answer) = post(&fx.setup, path, body).await;
            assert_eq!(
                (status, code(&answer)),
                (StatusCode::CONFLICT, "setup_step_not_expected"),
                "{path}"
            );
        }
        let done = fixture(&READY_FOR_DOMAIN);
        let (status, answer) = post(
            &done.setup,
            "/api/setup/database",
            json!({"url": "postgres://u:p@h/db"}),
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "setup_step_not_expected")
        );
    }

    #[tokio::test]
    async fn a_bad_database_is_reported_and_asked_again() {
        let fx = fixture(&[]);
        let (status, answer) = post(&fx.setup, "/api/setup/database", json!({"url": "nope"})).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::BAD_REQUEST, "invalid_database_url")
        );
        assert!(answer["error"]["fields"]["url"].is_string());
        assert_eq!(fx.setup.state().status(StepId::Database), Status::Pending);

        let unreachable = json!({"url": "postgres://u:p@127.0.0.1:1/omz"});
        let (status, answer) = post(&fx.setup, "/api/setup/database", unreachable).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::BAD_REQUEST, "database_unreachable")
        );
        let state = fx.setup.state();
        assert_eq!(state.status(StepId::Database), Status::Failed);
        assert_eq!(state.needs, Some(Need::Database));
        let saved = fs::read_to_string(fx.dir.path().join("setup.json")).unwrap();
        assert!(saved.contains("\"failed\""), "{saved}");
    }

    #[tokio::test]
    async fn turn_order_is_checked_before_the_input() {
        let done = fixture(&READY_FOR_DOMAIN);
        let (status, answer) =
            post(&done.setup, "/api/setup/database", json!({"url": "nope"})).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "setup_step_not_expected")
        );
        let early = fixture(&[]);
        let (status, answer) =
            post(&early.setup, "/api/setup/domain", json!({"domain": "-"})).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "setup_step_not_expected")
        );
    }

    #[tokio::test]
    async fn an_input_step_runs_once_at_a_time() {
        let fx = fixture(&[]);
        let setup = fx.setup.clone();
        // TEST-NET-1 drops the connection attempt, so the first request waits for its time limit.
        let slow = json!({"url": "postgres://u:p@192.0.2.1:5432/omz"});
        let first = tokio::spawn(async move { post(&setup, "/api/setup/database", slow).await });
        let deadline = Instant::now() + Duration::from_secs(5);
        while fx.setup.state().status(StepId::Database) != Status::Running {
            assert!(Instant::now() < deadline, "the database step never started");
            sleep(Duration::from_millis(10)).await;
        }
        let (status, answer) = post(
            &fx.setup,
            "/api/setup/database",
            json!({"url": "postgres://u:p@h/db"}),
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "setup_step_not_expected")
        );
        first.abort();
    }

    #[tokio::test]
    async fn a_good_database_is_attached_and_saved() {
        let Some(dsn) = database().await else {
            return;
        };
        let fx = fixture(&[StepId::Images]);
        let (status, state) = post(&fx.setup, "/api/setup/database", json!({"url": dsn.url})).await;
        assert_eq!(status, StatusCode::OK, "{state}");
        assert_eq!(state["steps"][1]["status"], json!("done"));
        assert!(
            state["steps"][1]["detail"]
                .as_str()
                .unwrap()
                .starts_with("PostgreSQL ")
        );
        assert!(fx.setup.app().db().is_ok());
        assert_eq!(fx.setup.service_env().unwrap().dsn.url, dsn.url);
        let saved = Config::load(&fx.dir.path().join("server.toml")).unwrap();
        assert_eq!(saved.database_url.unwrap().expose(), dsn.url);
    }

    #[tokio::test]
    async fn the_domain_is_checked_skipped_or_chosen() {
        let fx = fixture(&READY_FOR_DOMAIN);
        let (status, answer) = post(
            &fx.setup,
            "/api/setup/domain",
            json!({"domain": "not a domain"}),
        )
        .await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::BAD_REQUEST, "invalid_domain")
        );
        let (status, state) = post(&fx.setup, "/api/setup/domain", json!({"domain": null})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state["needs"], json!("sso"));
        assert_eq!(state["pairing_code"], json!(CODE));
        assert_eq!(
            fx.setup.state().step(StepId::Domain).unwrap().detail,
            "skipped"
        );
        assert_eq!(fx.setup.chosen_domain(), None);

        let chosen = fixture(&READY_FOR_DOMAIN);
        let (status, _) = post(
            &chosen.setup,
            "/api/setup/domain",
            json!({"domain": "Work.Example.com."}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            chosen.setup.chosen_domain().as_deref(),
            Some("work.example.com")
        );
        assert_eq!(chosen.setup.state().status(StepId::Domain), Status::Pending);
    }

    #[tokio::test]
    async fn google_needs_a_domain_and_can_be_skipped() {
        let fx = fixture(&[&READY_FOR_DOMAIN[..], &[StepId::Domain]].concat());
        let google = json!({"google": {"client_id": "id", "client_secret": "secret"}});
        let (status, answer) = post(&fx.setup, "/api/setup/sso", google).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::BAD_REQUEST, "domain_required")
        );
        let (status, state) = post(&fx.setup, "/api/setup/sso", json!({"google": null})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state["needs"], json!("admin"));
        assert_eq!(
            fx.setup.state().step(StepId::Sso).unwrap().detail,
            "skipped"
        );
    }

    #[tokio::test]
    async fn the_admin_is_checked_before_it_is_created() {
        let fx = fixture(&[&READY_FOR_DOMAIN[..], &[StepId::Domain, StepId::Sso]].concat());
        for (body, expected) in [
            (
                json!({"name": " ", "email": "a@example.com", "password": "12345678"}),
                "invalid_name",
            ),
            (
                json!({"name": "A", "email": "a.example.com", "password": "12345678"}),
                "invalid_email",
            ),
            (
                json!({"name": "A", "email": "@example.com", "password": "12345678"}),
                "invalid_email",
            ),
            (
                json!({"name": "A", "email": "a@localhost", "password": "12345678"}),
                "invalid_email",
            ),
            (
                json!({"name": "A", "email": "a@example.com", "password": "1234567"}),
                "weak_password",
            ),
        ] {
            let (status, answer) = post(&fx.setup, "/api/setup/admin", body).await;
            assert_eq!((status, code(&answer)), (StatusCode::BAD_REQUEST, expected));
            let field = match expected {
                "invalid_name" => "name",
                "invalid_email" => "email",
                _ => "password",
            };
            assert!(answer["error"]["fields"][field].is_string(), "{expected}");
        }
        assert_eq!(fx.setup.state().status(StepId::Admin), Status::Pending);
        let valid = json!({"name": "A", "email": "a@example.com", "password": "12345678"});
        let (status, answer) = post(&fx.setup, "/api/setup/admin", valid).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::SERVICE_UNAVAILABLE, "not_ready")
        );
        assert_eq!(fx.setup.state().status(StepId::Admin), Status::Failed);
        assert_eq!(fx.setup.state().needs, Some(Need::Admin));
    }

    #[tokio::test]
    async fn only_failed_steps_are_retried() {
        let fx = fixture(&[]);
        let (status, answer) = post(&fx.setup, "/api/setup/retry", json!({"step": "images"})).await;
        assert_eq!(
            (status, code(&answer)),
            (StatusCode::CONFLICT, "step_not_failed")
        );
        let (status, _) = call(
            &fx.setup,
            Method::POST,
            "/api/setup/retry",
            Actor::Anonymous,
            json!({"step": "images"}),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        fx.setup
            .settle(StepId::Images, Err(&SetupError::NotRoot))
            .await;
        assert_eq!(fx.setup.state().status(StepId::Images), Status::Failed);
        let (status, state) = post(&fx.setup, "/api/setup/retry", json!({"step": "images"})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state["steps"][0]["status"], json!("pending"));
    }

    #[tokio::test]
    async fn events_send_the_state_then_every_change() {
        let fx = fixture(&[]);
        let mut request = Request::get("/api/setup/events")
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(Actor::Setup);
        let response = router(fx.setup.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.headers()["content-type"], "text/event-stream");
        let mut body = response.into_body().into_data_stream();
        let first = String::from_utf8(body.next().await.unwrap().unwrap().to_vec()).unwrap();
        assert!(first.starts_with("data: {"), "{first}");
        assert!(first.contains(CODE), "{first}");
        fx.setup.progress(StepId::Images, 42, "redis 1 of 2 MB");
        let second = String::from_utf8(body.next().await.unwrap().unwrap().to_vec()).unwrap();
        assert!(second.contains("\"progress\":42"), "{second}");
        assert!(second.contains("redis 1 of 2 MB"), "{second}");

        let mut anonymous = Request::get("/api/setup/events")
            .body(Body::empty())
            .unwrap();
        anonymous.extensions_mut().insert(Actor::Anonymous);
        let response = router(fx.setup.clone()).oneshot(anonymous).await.unwrap();
        let mut body = response.into_body().into_data_stream();
        let first = String::from_utf8(body.next().await.unwrap().unwrap().to_vec()).unwrap();
        assert!(!first.contains("pairing_code"), "{first}");
    }

    #[test]
    fn domains_are_dns_names() {
        for (text, expected) in [
            ("work.example.com", Some("work.example.com")),
            (" Work.Example.COM. ", Some("work.example.com")),
            ("xn--bcher-kva.example", Some("xn--bcher-kva.example")),
            ("a-b.example.io", Some("a-b.example.io")),
        ] {
            assert_eq!(valid_domain(text).ok().as_deref(), expected, "{text}");
        }
        let long_label = format!("{}.example.com", "a".repeat(64));
        let long_name = format!("{}.com", ["abcdefghij"; 25].join("."));
        for text in [
            "localhost",
            "203.0.113.7",
            "-a.example.com",
            "a-.example.com",
            "a..example.com",
            "a_b.example.com",
            "work example.com",
            long_label.as_str(),
            long_name.as_str(),
        ] {
            assert!(valid_domain(text).is_err(), "{text}");
        }
        let max_label = format!("{}.example.com", "a".repeat(63));
        assert!(valid_domain(&max_label).is_ok());
    }
}
