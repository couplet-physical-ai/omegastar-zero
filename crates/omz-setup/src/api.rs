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
        Actor::Setup => Ok(()),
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
    let dsn = Dsn::parse(&input.url)?;
    start_input(&setup, Need::Database)?;
    let outcome = connect(&setup, dsn).await;
    setup.settle(StepId::Database, outcome.as_deref()).await;
    outcome?;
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
}

/// A lowercase DNS name of at least two labels whose last label is not numeric.
fn valid_domain(text: &str) -> Result<String, SetupError> {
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
        Err(SetupError::Invalid {
            code: "invalid_domain",
            message: format!("{} is not a domain name", text.trim()),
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
        Some(text) => setup.choose_domain(valid_domain(&text)?).await,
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
    let invalid = |code, message: &str| SetupError::Invalid {
        code,
        message: message.to_owned(),
    };
    if input.name.trim().is_empty() {
        return Err(invalid("invalid_name", "the name is empty"));
    }
    let email = input.email.trim();
    if email
        .split_once('@')
        .is_none_or(|(user, host)| user.is_empty() || !host.contains('.'))
    {
        return Err(invalid("invalid_email", "the email address is not valid"));
    }
    if input.password.chars().count() < 8 {
        return Err(invalid(
            "weak_password",
            "the password needs at least 8 characters",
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
