//! The `server.runtime.*` operations: where the bundled services run on K3s,
//! their health, images and logs, and rolling them out again.
//! Admins, agents over MCP and `omzero server runtime …` all use them.

use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use omz_core::{Actor, Config, Error, Mode};
use omz_runtime::{Backend, Health, Runtime, RuntimeError, ServiceSpec, Target};
use serde::{Deserialize, Serialize};
use tokio::time::sleep;
use tracing::{info, warn};
use utoipa::{OpenApi, ToSchema};

use crate::SetupError;
use crate::machine::Setup;
use crate::services::Bundled;
use crate::upgrade;

const READ: &str = "platform:read";
const ADMIN: &str = "platform:admin";
const DEFAULT_LOG_LINES: u32 = 200;
const MAX_LOG_LINES: u32 = 2000;
/// How often a waiting rollout checks whether its turn has come.
const TURN_POLL: Duration = Duration::from_secs(1);

/// The rollout running or last run in this process.
static ROLLOUT: Mutex<Rollout> = Mutex::new(Rollout {
    status: RolloutStatus::Idle,
    action: None,
    detail: String::new(),
    queued: Vec::new(),
});

#[derive(OpenApi)]
#[openapi(paths(show, logs, reconcile, restart))]
pub(crate) struct RuntimeApi;

pub(crate) fn router(setup: Setup) -> Router {
    Router::new()
        .route("/api/v1/server/runtime", get(show))
        .route("/api/v1/server/runtime/reconcile", post(reconcile))
        .route("/api/v1/server/runtime/services/{service}/logs", get(logs))
        .route(
            "/api/v1/server/runtime/services/{service}/restart",
            post(restart),
        )
        .with_state(setup)
}

/// Where the bundled services run and how they are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct RuntimeView {
    /// Always `k3s`.
    kind: String,
    /// The namespace the services run in.
    namespace: String,
    /// The cluster's credentials file.
    k3s_config: String,
    services: Vec<ServiceView>,
    rollout: Rollout,
}

/// One bundled service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct ServiceView {
    /// `keycloak`, `vaultwarden` or `zulip`.
    id: String,
    /// The K3s Deployment.
    name: String,
    health: HealthView,
    /// Why the health could not be read, when `health` is `unknown`.
    error: Option<String>,
    /// Where the server reaches it.
    url: String,
    /// What its health check asks.
    health_url: String,
    containers: Vec<ContainerView>,
}

/// A container of a service and its pinned image.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct ContainerView {
    name: String,
    image: String,
}

/// What the runtime says about a service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HealthView {
    /// Nothing runs under its name.
    Missing,
    /// It exists but does not run.
    Stopped,
    /// K3s: it runs but is not ready yet.
    Starting,
    Ready,
    /// The runtime could not be asked; see `error`.
    Unknown,
}

impl From<Health> for HealthView {
    fn from(health: Health) -> Self {
        match health {
            Health::Missing => Self::Missing,
            Health::Stopped => Self::Stopped,
            Health::Starting => Self::Starting,
            Health::Ready => Self::Ready,
        }
    }
}

/// A rollout: `server.runtime.reconcile`, `server.runtime.restart`, or the server start applying new settings
/// and images.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Rollout {
    status: RolloutStatus,
    /// `start`, `reconcile` or `restart <service>`.
    action: Option<String>,
    /// What it did or why it failed.
    detail: String,
    /// Rollouts asked for while this one runs, in the order they will run.
    queued: Vec<String>,
}

/// When a rollout asked for runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Turn {
    /// It started.
    Now,
    /// It waits for the rollouts before it.
    Queued,
    /// The same rollout already waits; this ask joins it.
    Joined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RolloutStatus {
    Idle,
    Running,
    Done,
    Failed,
}

/// The last lines a container wrote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Logs {
    service: String,
    container: String,
    text: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct LogQuery {
    lines: Option<u32>,
    container: Option<String>,
}

type Outcome = Result<(), SetupError>;
/// What the handlers answer.
type Answer<T> = Result<T, Error>;

fn lock() -> MutexGuard<'static, Rollout> {
    ROLLOUT.lock().unwrap_or_else(PoisonError::into_inner)
}

fn rollout() -> Rollout {
    lock().clone()
}

/// Marks a rollout running; false when one already runs.
pub(crate) fn begin(action: String) -> bool {
    let mut rollout = lock();
    if rollout.status == RolloutStatus::Running {
        return false;
    }
    start(&mut rollout, action);
    true
}

fn start(rollout: &mut Rollout, action: String) {
    rollout.status = RolloutStatus::Running;
    rollout.action = Some(action);
    rollout.detail.clear();
}

/// Starts `action` when nothing runs or waits, else puts it at the end of the queue,
/// unless the same rollout already waits.
pub(crate) fn claim(action: &str) -> Turn {
    let mut rollout = lock();
    if rollout.status != RolloutStatus::Running && rollout.queued.is_empty() {
        start(&mut rollout, action.to_owned());
        return Turn::Now;
    }
    if rollout.queued.iter().any(|waiting| waiting == action) {
        return Turn::Joined;
    }
    rollout.queued.push(action.to_owned());
    Turn::Queued
}

/// Starts the queued `action` when it is first in the queue and nothing runs; false while it must wait.
pub(crate) fn take_turn(action: &str) -> bool {
    let mut rollout = lock();
    if rollout.status == RolloutStatus::Running
        || rollout.queued.first().map(String::as_str) != Some(action)
    {
        return false;
    }
    rollout.queued.remove(0);
    start(&mut rollout, action.to_owned());
    true
}

/// Says why the running rollout is still running, as before it tries again.
pub(crate) fn note(detail: String) {
    lock().detail = detail;
}

/// Records how the running rollout ended.
pub(crate) fn finish(outcome: &Outcome) {
    let mut rollout = lock();
    match outcome {
        Ok(()) => {
            rollout.status = RolloutStatus::Done;
            "every service is healthy".clone_into(&mut rollout.detail);
        }
        Err(error) => {
            rollout.status = RolloutStatus::Failed;
            rollout.detail = error.chain();
        }
    }
}

fn service_view(
    config: &Config,
    service: Bundled,
    shape: &ServiceSpec,
    health: Result<Health, RuntimeError>,
) -> ServiceView {
    let (health, error) = match health {
        Ok(health) => (health.into(), None),
        Err(error) => (HealthView::Unknown, Some(error.chain())),
    };
    ServiceView {
        id: service.id().to_owned(),
        name: shape.name.clone(),
        health,
        error,
        url: service.url(config).to_owned(),
        health_url: service.health_url(config),
        containers: shape
            .containers
            .iter()
            .map(|container| ContainerView {
                name: container.name.clone(),
                image: container.image.clone(),
            })
            .collect(),
    }
}

#[cfg_attr(test, mutants::skip)]
async fn view(config: &Config) -> RuntimeView {
    let runtime = Runtime::from_config(config);
    let mut services = Vec::new();
    for service in Bundled::ALL {
        let shape = service.shape();
        let health = runtime.health(&shape).await;
        services.push(service_view(config, service, &shape, health));
    }
    RuntimeView {
        kind: "k3s".to_owned(),
        namespace: config.runtime.namespace().to_owned(),
        k3s_config: config.runtime.k3s_config().display().to_string(),
        services,
        rollout: rollout(),
    }
}

fn bundled(id: &str) -> Answer<Bundled> {
    Bundled::from_id(id).ok_or(Error::NotFound {
        what: "bundled service",
    })
}

/// The container `asked` for of `shape`, else the service's main one.
fn container_of(service: Bundled, shape: &ServiceSpec, asked: Option<&str>) -> Answer<String> {
    let Some(asked) = asked else {
        return Ok(service.target().container.to_owned());
    };
    if shape
        .containers
        .iter()
        .any(|container| container.name == asked)
    {
        return Ok(asked.to_owned());
    }
    let names: Vec<&str> = shape.containers.iter().map(|c| c.name.as_str()).collect();
    Err(Error::BadRequest {
        code: "unknown_container",
        message: format!("{} has the containers {}", service.id(), names.join(", ")),
    })
}

/// Rollouts need a finished setup.
fn may_roll_out(setup: &Setup) -> Answer<()> {
    if setup.app().mode() != Mode::Ready {
        return Err(Error::Conflict {
            code: "setup_incomplete",
            message: "the services are still being set up".to_owned(),
        });
    }
    Ok(())
}

/// Runs `work` in the background as the rollout `action`.
/// While other rollouts run or wait, it waits for them and then runs.
/// Asking again for a rollout that already waits changes nothing.
#[cfg_attr(test, mutants::skip)]
fn launch<F, Fut>(setup: &Setup, action: String, work: F)
where
    F: FnOnce(Setup) -> Fut + Send + 'static,
    Fut: Future<Output = Outcome> + Send + 'static,
{
    let turn = claim(&action);
    if turn == Turn::Joined {
        return;
    }
    announce(&action, turn);
    let setup = setup.clone();
    tokio::spawn(async move {
        if turn == Turn::Queued {
            wait_turn(&action).await;
        }
        let outcome = work(setup).await;
        if let Err(error) = &outcome {
            warn!(action, error = %error.chain(), "rollout failed");
        }
        finish(&outcome);
    });
}

fn announce(action: &str, turn: Turn) {
    let what = if turn == Turn::Now {
        "rollout started"
    } else {
        "rollout waits for the one running"
    };
    info!(action, "{what}");
}

/// Returns once the queued `action` has started.
#[cfg_attr(test, mutants::skip)]
async fn wait_turn(action: &str) {
    while !take_turn(action) {
        sleep(TURN_POLL).await;
    }
    info!(action, "rollout started");
}

#[utoipa::path(get, path = "/api/v1/server/runtime", tag = "server", operation_id = "server.runtime.show",
    summary = "Show where the bundled services run on K3s, their health, images and the last rollout",
    responses((status = 200, body = RuntimeView)))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn show(State(setup): State<Setup>, actor: Actor) -> Answer<Json<RuntimeView>> {
    actor.require(READ)?;
    Ok(Json(view(setup.app().config()).await))
}

#[utoipa::path(get, path = "/api/v1/server/runtime/services/{service}/logs", tag = "server",
    operation_id = "server.runtime.logs", summary = "Read the last lines a bundled service wrote (admin)",
    params(("service" = String, Path, description = "keycloak, vaultwarden or zulip"),
        ("lines" = Option<u32>, Query, description = "How many lines, 200 by default and 2000 at most"),
        ("container" = Option<String>, Query, description = "Which container; the main one by default. The chat \
        pod has zulip, zulip-redis, zulip-memcached and zulip-rabbitmq")),
    responses((status = 200, body = Logs)))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn logs(
    State(setup): State<Setup>,
    actor: Actor,
    Path(id): Path<String>,
    Query(query): Query<LogQuery>,
) -> Answer<Json<Logs>> {
    actor.require(ADMIN)?;
    let service = bundled(&id)?;
    let shape = service.shape();
    let container = container_of(service, &shape, query.container.as_deref())?;
    let lines = query
        .lines
        .unwrap_or(DEFAULT_LOG_LINES)
        .clamp(1, MAX_LOG_LINES);
    let target = Target {
        service: &shape.name,
        container: &container,
    };
    let text = Runtime::from_config(setup.app().config())
        .logs(target, lines)
        .await;
    Ok(Json(Logs {
        service: service.id().to_owned(),
        container,
        text,
    }))
}

#[utoipa::path(post, path = "/api/v1/server/runtime/reconcile", tag = "server",
    operation_id = "server.runtime.reconcile",
    summary = "Apply the current settings and pinned images to every bundled service (admin)",
    description = "Replaces only the services whose settings or images differ, pulling images first, and waits until \
    each is healthy; data is kept. Runs in the background: follow `rollout` in server.runtime.show. While another \
    rollout runs, this one waits for it and then runs; `rollout.queued` lists the waiting ones.",
    responses((status = 202, body = RuntimeView),
        (status = 409, description = "setup_incomplete while the services are still being set up")))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn reconcile(
    State(setup): State<Setup>,
    actor: Actor,
) -> Answer<(StatusCode, Json<RuntimeView>)> {
    actor.require(ADMIN)?;
    may_roll_out(&setup)?;
    launch(&setup, "reconcile".to_owned(), |setup| async move {
        upgrade::reconcile(&setup).await
    });
    Ok((StatusCode::ACCEPTED, Json(view(setup.app().config()).await)))
}

#[utoipa::path(post, path = "/api/v1/server/runtime/services/{service}/restart", tag = "server",
    operation_id = "server.runtime.restart",
    summary = "Replace one bundled service with a fresh container or pod, keeping its data (admin)",
    description = "Runs in the background: follow `rollout` in server.runtime.show. While another rollout runs, \
    this one waits for it and then runs, so restarts asked for one after another run in that order; \
    `rollout.queued` lists the waiting ones.",
    params(("service" = String, Path, description = "keycloak, vaultwarden or zulip")),
    responses((status = 202, body = RuntimeView),
        (status = 409, description = "setup_incomplete while the services are still being set up")))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn restart(
    State(setup): State<Setup>,
    actor: Actor,
    Path(id): Path<String>,
) -> Answer<(StatusCode, Json<RuntimeView>)> {
    actor.require(ADMIN)?;
    let service = bundled(&id)?;
    may_roll_out(&setup)?;
    let action = format!("restart {}", service.id());
    launch(&setup, action, move |setup| async move {
        upgrade::restart(&setup, service).await
    });
    Ok((StatusCode::ACCEPTED, Json(view(setup.app().config()).await)))
}

#[cfg(test)]
mod tests {
    use std::io;

    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode};
    use omz_core::{Actor, Config, Error};
    use omz_runtime::{Health, RuntimeError};
    use serde_json::Value;
    use tower::ServiceExt;
    use uuid::Uuid;

    use super::{
        HealthView, RolloutStatus, Turn, begin, bundled, claim, container_of, finish, note,
        rollout, router, service_view, take_turn,
    };
    use crate::SetupError;
    use crate::machine::{Saved, Setup};
    use crate::services::Bundled;
    use crate::testing::{config, fixture_with, steps};

    fn reader() -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: vec!["platform:read".into()],
        }
    }

    fn admin() -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: vec!["admin".into()],
        }
    }

    /// A setup on K3s whose `k3s` executable is missing, so every runtime call fails with `cannot run`.
    fn k3s_setup() -> (tempfile::TempDir, Setup) {
        let dir = tempfile::tempdir().unwrap();
        let mut config = config(&dir);
        config.runtime.k3s = Some(dir.path().join("missing").join("k3s"));
        config.runtime.namespace = Some("team".into());
        let saved = Saved {
            steps: steps(&[]),
            domain: None,
        };
        let fixture = fixture_with(saved, config, dir);
        (fixture.dir, fixture.setup)
    }

    async fn call(setup: &Setup, method: Method, path: &str, actor: Actor) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .body(Body::empty())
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

    #[test]
    fn health_and_kind_read_as_their_api_names() {
        let pairs = [
            (Health::Missing, HealthView::Missing),
            (Health::Stopped, HealthView::Stopped),
            (Health::Starting, HealthView::Starting),
            (Health::Ready, HealthView::Ready),
        ];
        for (health, view) in pairs {
            assert_eq!(HealthView::from(health), view);
        }
        assert_eq!(
            serde_json::to_value(HealthView::Unknown).unwrap(),
            "unknown"
        );
        assert_eq!(
            serde_json::to_value(RolloutStatus::Running).unwrap(),
            "running"
        );
    }

    #[test]
    fn a_rollout_runs_one_at_a_time_and_records_how_it_ended() {
        assert_eq!(rollout().status, RolloutStatus::Idle);
        assert!(begin("reconcile".into()));
        assert!(!begin("restart zulip".into()));
        assert_eq!(rollout().action.as_deref(), Some("reconcile"));
        finish(&Ok(()));
        assert_eq!(rollout().status, RolloutStatus::Done);
        assert_eq!(rollout().detail, "every service is healthy");
        assert!(begin("restart zulip".into()));
        assert_eq!(rollout().detail, "");
        note("attempt 1 failed".into());
        assert_eq!(rollout().detail, "attempt 1 failed");
        assert_eq!(rollout().status, RolloutStatus::Running);
        finish(&Err(SetupError::NotRoot));
        let failed = rollout();
        assert_eq!(failed.status, RolloutStatus::Failed);
        assert_eq!(failed.action.as_deref(), Some("restart zulip"));
        assert_eq!(failed.detail, SetupError::NotRoot.chain());
    }

    #[test]
    fn a_rollout_asked_for_while_one_runs_is_queued_once() {
        assert_eq!(claim("restart vaultwarden"), Turn::Now);
        assert_eq!(rollout().action.as_deref(), Some("restart vaultwarden"));
        assert_eq!(claim("restart zulip"), Turn::Queued);
        assert_eq!(claim("reconcile"), Turn::Queued);
        assert_eq!(claim("restart zulip"), Turn::Joined);
        assert_eq!(rollout().queued, ["restart zulip", "reconcile"]);
        assert!(!take_turn("restart zulip"), "waits while one runs");
        assert!(!begin("start".into()));
    }

    #[test]
    fn the_first_queued_rollout_runs_next_and_nobody_cuts_in() {
        assert_eq!(claim("restart vaultwarden"), Turn::Now);
        assert_eq!(claim("restart zulip"), Turn::Queued);
        assert_eq!(claim("reconcile"), Turn::Queued);
        finish(&Ok(()));
        assert!(!take_turn("reconcile"), "waits for its turn");
        assert_eq!(claim("restart keycloak"), Turn::Queued, "no cutting in");
        assert!(take_turn("restart zulip"));
        let running = rollout();
        assert_eq!(running.status, RolloutStatus::Running);
        assert_eq!(running.action.as_deref(), Some("restart zulip"));
        assert_eq!(running.detail, "");
        assert_eq!(running.queued, ["reconcile", "restart keycloak"]);
    }

    #[test]
    fn queued_rollouts_drain_in_order() {
        assert_eq!(claim("restart vaultwarden"), Turn::Now);
        assert_eq!(claim("restart zulip"), Turn::Queued);
        assert_eq!(claim("reconcile"), Turn::Queued);
        for next in ["restart zulip", "reconcile"] {
            finish(&Ok(()));
            assert!(take_turn(next), "{next}");
        }
        finish(&Ok(()));
        let none: [String; 0] = [];
        assert_eq!(rollout().queued, none);
        assert_eq!(claim("restart keycloak"), Turn::Now);
    }

    #[test]
    fn logs_name_a_bundled_service_and_one_of_its_containers() {
        assert_eq!(bundled("zulip").unwrap(), Bundled::Zulip);
        assert!(matches!(
            bundled("odoo"),
            Err(Error::NotFound {
                what: "bundled service"
            })
        ));
        let chat = Bundled::Zulip.shape();
        assert_eq!(container_of(Bundled::Zulip, &chat, None).unwrap(), "zulip");
        assert_eq!(
            container_of(Bundled::Zulip, &chat, Some("zulip-redis")).unwrap(),
            "zulip-redis"
        );
        let Err(Error::BadRequest { code, message }) =
            container_of(Bundled::Zulip, &chat, Some("keycloak"))
        else {
            panic!("an unknown container is a bad request");
        };
        assert_eq!(code, "unknown_container");
        assert_eq!(
            message,
            "zulip has the containers zulip-redis, zulip-memcached, zulip-rabbitmq, zulip"
        );
        let keycloak = Bundled::Keycloak.shape();
        assert_eq!(
            container_of(Bundled::Keycloak, &keycloak, None).unwrap(),
            "keycloak"
        );
    }

    #[test]
    fn a_service_shows_its_health_urls_and_images() {
        let config = Config::default();
        let shape = Bundled::Vaultwarden.shape();
        let ready = service_view(&config, Bundled::Vaultwarden, &shape, Ok(Health::Ready));
        assert_eq!(ready.id, "vaultwarden");
        assert_eq!(ready.name, "omz-vaultwarden");
        assert_eq!(ready.health, HealthView::Ready);
        assert_eq!(ready.error, None);
        assert_eq!(ready.url, "http://127.0.0.1:8280/vault");
        assert_eq!(ready.health_url, "http://127.0.0.1:8280/vault/alive");
        assert_eq!(ready.containers.len(), 1);
        assert_eq!(ready.containers[0].name, "vaultwarden");
        assert_eq!(
            ready.containers[0].image,
            "docker.io/vaultwarden/server:1.37.5"
        );
        let failed = Err(RuntimeError::Spawn {
            command: "k3s kubectl".into(),
            source: io::Error::other("no k3s"),
        });
        let unknown = service_view(&config, Bundled::Vaultwarden, &shape, failed);
        assert_eq!(unknown.health, HealthView::Unknown);
        assert_eq!(
            unknown.error.as_deref(),
            Some("cannot run `k3s kubectl`: no k3s")
        );
    }

    #[tokio::test]
    async fn the_runtime_shows_to_readers_and_rollouts_wait_for_setup() {
        let (_dir, setup) = k3s_setup();
        let (status, _) = call(
            &setup,
            Method::GET,
            "/api/v1/server/runtime",
            Actor::Anonymous,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, body) = call(&setup, Method::GET, "/api/v1/server/runtime", reader()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["kind"], "k3s");
        assert_eq!(body["namespace"], "team");
        assert_eq!(body["k3s_config"], "/etc/rancher/k3s/k3s.yaml");
        assert_eq!(body["services"].as_array().unwrap().len(), 3);
        assert_eq!(body["services"][2]["id"], "zulip");
        assert_eq!(body["services"][2]["name"], "omz-chat");
        assert_eq!(body["services"][2]["health"], "unknown");
        assert!(
            body["services"][2]["error"]
                .as_str()
                .unwrap()
                .starts_with("cannot run `k3s kubectl")
        );
        assert!(body["rollout"]["status"].is_string());
        assert!(body["rollout"]["detail"].is_string());
        let reconcile = "/api/v1/server/runtime/reconcile";
        let (status, _) = call(&setup, Method::POST, reconcile, reader()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = call(&setup, Method::POST, reconcile, admin()).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["error"]["code"], "setup_incomplete");
        let restart = "/api/v1/server/runtime/services/zulip/restart";
        let (status, body) = call(&setup, Method::POST, restart, admin()).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["error"]["code"], "setup_incomplete");
        let unknown = "/api/v1/server/runtime/services/odoo/restart";
        let (status, _) = call(&setup, Method::POST, unknown, admin()).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn logs_are_for_admins_and_name_their_container() {
        let (_dir, setup) = k3s_setup();
        let path = "/api/v1/server/runtime/services/zulip/logs?container=zulip-rabbitmq&lines=5";
        let (status, _) = call(&setup, Method::GET, path, reader()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = call(&setup, Method::GET, path, admin()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["service"], "zulip");
        assert_eq!(body["container"], "zulip-rabbitmq");
        assert!(
            body["text"]
                .as_str()
                .unwrap()
                .starts_with("cannot run `k3s kubectl logs`")
        );
        let wrong = "/api/v1/server/runtime/services/zulip/logs?container=nope";
        let (status, body) = call(&setup, Method::GET, wrong, admin()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], "unknown_container");
        let (status, _) = call(
            &setup,
            Method::GET,
            "/api/v1/server/runtime/services/x/logs",
            admin(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}
