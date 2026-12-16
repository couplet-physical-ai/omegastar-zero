//! The task engine: Kaneo's API server (MIT, `ghcr.io/usekaneo/kaneo`) in one container.
//! It runs on the loopback with podman, or in a pod on K3s.
//! The image holds only the API.
//! Only the server talks to it; people use the Tasks screens of the OMZ app and the `tasks.*` operations.
//! The engine keeps its data in a database of its own on the server's PostgreSQL, `<server database>_tasks`.

use std::time::Duration;

use axum::http::StatusCode;
use omz_core::config::{RuntimeKind, Secret};
use omz_core::{AppState, Error, Mode, Result, settings};
use omz_mentions::hooks as mentions;
use omz_runtime::images::KANEO;
use omz_runtime::{
    Backend, Container, Health, Policy, Port, Probe, Runtime, RuntimeError, ServiceSpec, Target,
};
use omz_services::engines::{self, Engine as ServicesEngine, EngineFuture};
use serde::{Deserialize, Serialize};
use tokio::time::sleep;
use tracing::{debug, warn};

use crate::{ID, MENTIONS, bridge, hooks, people};

/// The runtime's name for the engine.
pub(crate) const SERVICE: &str = "omz-tasks";
const CONTAINER: &str = "tasks";
/// The port the engine's API listens on.
pub(crate) const PORT: u16 = 8480;
/// The browser origin the engine trusts, which the server sends on every call. No browser uses it.
pub(crate) const ORIGIN: &str = "https://tasks.omz.invalid";
/// Where ops find the engine, an [`Endpoint`].
pub(crate) const ENDPOINT_SETTING: &str = "tasks.engine";
const AUTH_SECRET: &str = "AUTH_SECRET";
const NOTIFICATION_KEY: &str = "NOTIFICATION_KEY";
const TICK: Duration = Duration::from_secs(60);
const MEMORY_MIB: u32 = 1024;

/// Where the engine keeps the database's root certificate, which it gets in `DATABASE_CA`.
const CA_FILE: &str = "/tmp/omz-database-ca.pem";

/// Kaneo's API listens on port 1337 of every address.
/// This preload writes `DATABASE_CA` to [`CA_FILE`], the file `sslrootcert` in `DATABASE_URL` names.
/// Then it moves the port to `OMZ_TASKS_PORT` on `OMZ_TASKS_HOST` and runs the API's entry point,
/// which starts only as the main module.
const PRELOAD: &str = concat!(
    r#"const c=process.env.DATABASE_CA;"#,
    r#"if(c)require("node:fs").writeFileSync("/tmp/omz-database-ca.pem",c,{mode:0o600});"#,
    r#"const n=require("node:net"),l=n.Server.prototype.listen;"#,
    r#"n.Server.prototype.listen=function(...a){if(a[0]===1337){a[0]=Number(process.env.OMZ_TASKS_PORT);"#,
    r#"if(typeof a[1]!=="string")a.splice(1,a[1]===undefined?1:0,process.env.OMZ_TASKS_HOST)}"#,
    r#"return l.apply(this,a)};process.argv[1]="/app/apps/api/dist/index.js";import(process.argv[1])"#,
);

/// Where the module reaches the engine, and the origin the engine trusts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Endpoint {
    pub(crate) url: String,
    pub(crate) origin: String,
    /// The server runs it. An adopted engine (see [`crate::adopt`]) is run by someone else.
    pub(crate) managed: bool,
}

/// The secrets the engine container gets.
#[derive(Debug)]
pub(crate) struct Inputs {
    pub(crate) database_url: Secret,
    /// The root certificate `database_url` checks the server against, when it names one.
    pub(crate) database_ca: Option<Secret>,
    pub(crate) auth_secret: Secret,
    pub(crate) notification_key: Secret,
}

fn pair(key: &str, value: &str) -> (String, String) {
    (key.to_owned(), value.to_owned())
}

fn secret(key: &str, value: &Secret) -> (String, Secret) {
    (key.to_owned(), Secret::new(value.expose()))
}

/// The engine's service: one container, ready when `/api/health` answers.
pub(crate) fn service(kind: RuntimeKind, inputs: &Inputs) -> ServiceSpec {
    with_secrets(shape(kind), inputs)
}

/// The engine as the runtime runs it for the server, but as service `name` on `port`.
/// A second engine can then run beside the server's own, as the live tests' does.
pub fn side_engine(
    kind: RuntimeKind,
    name: &str,
    port: u16,
    database_url: &Secret,
    auth_secret: &Secret,
) -> ServiceSpec {
    let inputs = Inputs {
        database_url: Secret::new(database_url.expose()),
        database_ca: None,
        auth_secret: Secret::new(auth_secret.expose()),
        notification_key: Secret::new(auth_secret.expose()),
    };
    with_secrets(shape_at(kind, name, port), &inputs)
}

fn with_secrets(mut spec: ServiceSpec, inputs: &Inputs) -> ServiceSpec {
    if let Some(container) = spec.containers.first_mut() {
        container.secret_env = vec![
            secret("DATABASE_URL", &inputs.database_url),
            secret("AUTH_SECRET", &inputs.auth_secret),
            secret(
                "NOTIFICATION_SECRET_ENCRYPTION_KEY",
                &inputs.notification_key,
            ),
        ];
        if let Some(ca) = &inputs.database_ca {
            container.secret_env.push(secret("DATABASE_CA", ca));
        }
    }
    spec
}

/// The service without its secrets: enough to stop it, read its health or find its address.
pub(crate) fn shape(kind: RuntimeKind) -> ServiceSpec {
    shape_at(kind, SERVICE, PORT)
}

fn shape_at(kind: RuntimeKind, name: &str, listen: u16) -> ServiceSpec {
    let bind = match kind {
        RuntimeKind::Podman => "127.0.0.1",
        RuntimeKind::K3s => "0.0.0.0",
    };
    let port = listen.to_string();
    let container_name = name.strip_prefix("omz-").unwrap_or(CONTAINER);
    let mut container = Container::new(container_name, KANEO);
    container.args = vec!["node".to_owned(), "-e".to_owned(), PRELOAD.to_owned()];
    container.env = vec![
        pair("OMZ_TASKS_PORT", &port),
        pair("OMZ_TASKS_HOST", bind),
        pair("KANEO_CLIENT_URL", ORIGIN),
        pair("KANEO_API_URL", &format!("{ORIGIN}/api")),
        pair(
            "KANEO_INTERNAL_API_URL",
            &format!("http://127.0.0.1:{listen}"),
        ),
        pair("DATABASE_POOL_MAX", "5"),
        pair("DISABLE_PASSWORD_REGISTRATION", "true"),
        pair("KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS", "true"),
    ];
    container.readiness = Some(Probe::Http {
        port: listen,
        path: "/api/health".to_owned(),
    });
    container.memory_mib = Some(MEMORY_MIB);
    ServiceSpec {
        name: name.to_owned(),
        hostname: None,
        host_network: kind == RuntimeKind::Podman,
        containers: vec![container],
        ports: vec![Port {
            name: "http".to_owned(),
            port: listen,
            host_port: None,
        }],
        volumes: Vec::new(),
        host_aliases: Vec::new(),
    }
}

/// Provisions the engine's database and secrets and reads what its container needs.
/// Kaneo connects with node-postgres, so its TLS comes from [`engines::EngineTls::node_postgres`].
pub(crate) async fn inputs(state: &AppState) -> Result<Inputs> {
    let database = engines::provision_database(state, ID).await?;
    let server = engines::server_connection(state)?;
    let tls = engines::database_tls(state).await?;
    let database_url = database
        .node_postgres_url(&server, &tls, CA_FILE)
        .ok_or_else(|| Error::Domain {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "engine_database_unavailable",
            message: "the server's database URL cannot be turned into the engine's".to_owned(),
            hint: "Check [database] url in server.toml.",
        })?;
    Ok(Inputs {
        database_url: Secret::new(database_url.as_str()),
        database_ca: tls.ca().map(Secret::new),
        auth_secret: Secret::new(omz_services::ensure_secret(state, ID, AUTH_SECRET).await?),
        notification_key: Secret::new(
            omz_services::ensure_secret(state, ID, NOTIFICATION_KEY).await?,
        ),
    })
}

fn runtime_error(error: &RuntimeError) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "tasks_engine_runtime",
        message: format!("the task engine cannot run: {}", error.chain()),
        hint: "services.logs tasks shows what the engine wrote.",
    }
}

/// Starts the managed engine, or keeps it when it runs as specified, and records where it answers.
/// Runs containers, so tests cover the spec it starts instead.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn ensure_managed(state: &AppState) -> Result<Endpoint> {
    let kind = state.config().runtime.kind;
    let spec = service(kind, &inputs(state).await?);
    let runtime = Runtime::from_config(state.config());
    let addr = engines::serve(&runtime, &spec, Policy::IfChanged)
        .await
        .map_err(|error| runtime_error(&error))?;
    let endpoint = Endpoint {
        url: format!("http://{addr}"),
        origin: ORIGIN.to_owned(),
        managed: true,
    };
    settings::set(state.db()?.pool(), ENDPOINT_SETTING, &endpoint).await?;
    Ok(endpoint)
}

/// Stops the managed engine while the module is turned off. Runs containers.
#[cfg_attr(test, mutants::skip)]
async fn stop_managed(state: &AppState) -> Result<()> {
    let endpoint: Option<Endpoint> = settings::get(state.db()?.pool(), ENDPOINT_SETTING).await?;
    if !endpoint.is_some_and(|endpoint| endpoint.managed) {
        return Ok(());
    }
    let spec = shape(state.config().runtime.kind);
    let runtime = Runtime::from_config(state.config());
    if runtime
        .health(&spec)
        .await
        .map_err(|error| runtime_error(&error))?
        == Health::Ready
    {
        runtime
            .stop(&spec)
            .await
            .map_err(|error| runtime_error(&error))?;
    }
    Ok(())
}

/// Keeps the container, its accounts, the people and the project webhooks in step while the module is on.
/// Also hands the engine to the `services.*` admin operations, for its logs, backups and restores,
/// and adds tasks to `mentions.search`.
pub fn start(state: &AppState) {
    engines::register(&ENGINE);
    mentions::register(&MENTIONS);
    tokio::spawn(watch(state.clone()));
}

/// Runs for as long as the server does.
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::cognitive_complexity,
    reason = "the tracing macros count as branches"
)]
async fn watch(state: AppState) {
    let mut failing = false;
    loop {
        let pass = tick(&state).await;
        engines::note_pass(ID, &pass);
        match pass {
            Ok(()) => failing = false,
            Err(error) if failing => debug!(%error, "the task engine is still not in step"),
            Err(error) => {
                warn!(%error, "the task engine is not in step");
                failing = true;
            }
        }
        sleep(TICK).await;
    }
}

/// One pass of [`watch`]. Runs containers.
#[cfg_attr(test, mutants::skip)]
async fn tick(state: &AppState) -> Result<()> {
    if state.mode() != Mode::Ready || state.db().is_err() {
        return Ok(());
    }
    if !state
        .module(ID)
        .is_some_and(|module| module.state().is_enabled())
    {
        return stop_managed(state).await;
    }
    let stored: Option<Endpoint> = settings::get(state.db()?.pool(), ENDPOINT_SETTING).await?;
    let endpoint = match stored {
        Some(endpoint) if !endpoint.managed => endpoint,
        _ => ensure_managed(state).await?,
    };
    let bridge = bridge::bootstrap(state, &endpoint).await?;
    people::sync(state, &bridge).await?;
    hooks::reconcile(state, &bridge).await
}

/// The engine as the `services.*` admin operations see it: logs, and a stop and start around a restore.
#[derive(Debug)]
pub(crate) struct TasksEngine;

pub(crate) static ENGINE: TasksEngine = TasksEngine;

impl ServicesEngine for TasksEngine {
    fn id(&self) -> &'static str {
        ID
    }

    fn stop<'a>(&'a self, state: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(stop_engine(state))
    }

    fn start<'a>(&'a self, state: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(start_engine(state))
    }

    fn logs<'a>(&'a self, state: &'a AppState, lines: u32) -> EngineFuture<'a, String> {
        Box::pin(engine_logs(state, lines))
    }
}

/// Stops the managed engine for a restore. Runs containers.
#[cfg_attr(test, mutants::skip)]
async fn stop_engine(state: &AppState) -> Result<()> {
    Runtime::from_config(state.config())
        .stop(&shape(state.config().runtime.kind))
        .await
        .map_err(|error| runtime_error(&error))
}

/// Starts the managed engine after a restore and waits for it. Runs containers.
#[cfg_attr(test, mutants::skip)]
async fn start_engine(state: &AppState) -> Result<()> {
    let endpoint = ensure_managed(state).await?;
    bridge::forget_session();
    bridge::wait_healthy(state, &endpoint).await
}

/// What the engine container wrote last. Runs containers.
#[cfg_attr(test, mutants::skip)]
async fn engine_logs(state: &AppState, lines: u32) -> Result<String> {
    Ok(Runtime::from_config(state.config())
        .logs(
            Target {
                service: SERVICE,
                container: CONTAINER,
            },
            lines,
        )
        .await)
}

#[cfg(test)]
mod tests {
    use std::env::var_os;
    use std::fs;
    use std::path::Path;

    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use omz_core::config::{Access, K3S_CONFIG, RuntimeKind, Secret};
    use omz_runtime::images::KANEO;
    use omz_runtime::{K3s, K3sSettings, Probe, ServiceSpec};
    use serde_json::{Map, Value};

    use omz_core::AppState;
    use omz_core::auth::setup_authenticator;
    use omz_mentions::hooks as mentions;
    use omz_services::engines;

    use super::{CA_FILE, Inputs, ORIGIN, PORT, PRELOAD, service, shape, side_engine, start};
    use crate::ID;

    fn inputs() -> Inputs {
        Inputs {
            database_url: Secret::new("postgres://r:pw@db:5432/omz_tasks"),
            database_ca: None,
            auth_secret: Secret::new("auth"),
            notification_key: Secret::new("notify"),
        }
    }

    fn env<'a>(spec: &'a ServiceSpec, key: &str) -> Option<&'a str> {
        let container = spec.containers.first()?;
        container
            .env
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_str())
            .or_else(|| {
                container
                    .secret_env
                    .iter()
                    .find(|(name, _)| name == key)
                    .map(|(_, value)| value.expose())
            })
    }

    #[test]
    fn podman_runs_the_api_alone_on_the_loopback() {
        let spec = service(RuntimeKind::Podman, &inputs());
        assert_eq!(spec.name, "omz-tasks");
        assert!(spec.host_network);
        let container = spec.containers.first().unwrap();
        assert_eq!(
            (container.name.as_str(), container.image.as_str()),
            ("tasks", KANEO)
        );
        assert_eq!(container.args, ["node", "-e", PRELOAD]);
        assert_eq!(container.memory_mib, Some(1024));
        assert_eq!(
            container.readiness,
            Some(Probe::Http {
                port: PORT,
                path: "/api/health".to_owned()
            })
        );
        for (key, value) in [
            ("OMZ_TASKS_PORT", "8480"),
            ("OMZ_TASKS_HOST", "127.0.0.1"),
            ("KANEO_CLIENT_URL", ORIGIN),
            ("KANEO_API_URL", "https://tasks.omz.invalid/api"),
            ("KANEO_INTERNAL_API_URL", "http://127.0.0.1:8480"),
            ("DISABLE_PASSWORD_REGISTRATION", "true"),
            ("KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS", "true"),
            ("DATABASE_POOL_MAX", "5"),
            ("DATABASE_URL", "postgres://r:pw@db:5432/omz_tasks"),
            ("AUTH_SECRET", "auth"),
            ("NOTIFICATION_SECRET_ENCRYPTION_KEY", "notify"),
        ] {
            assert_eq!(env(&spec, key), Some(value), "{key}");
        }
        assert!(container.env.iter().all(|(key, _)| key != "DATABASE_URL"));
        assert_eq!(env(&spec, "DISABLE_LOGIN_FORM"), None);
        assert_eq!(env(&spec, "DATABASE_CA"), None);
        let port = spec.ports.first().unwrap();
        assert_eq!(
            (port.name.as_str(), port.port, port.host_port),
            ("http", PORT, None)
        );
        assert!(PRELOAD.contains("OMZ_TASKS_PORT") && PRELOAD.contains("process.argv[1]="));
        let (path, tag) = KANEO.rsplit_once(':').unwrap();
        assert!(
            path.contains('/') && tag.starts_with(|c: char| c.is_ascii_digit()),
            "{KANEO}"
        );
    }

    #[tokio::test]
    async fn start_hands_the_engine_to_services_and_tasks_to_mentions() {
        let state =
            AppState::new(omz_core::Config::default(), vec![], setup_authenticator).unwrap();
        start(&state);
        assert_eq!(engines::find(ID).map(engines::Engine::id), Some(ID));
        assert_eq!(
            mentions::find("task").map(mentions::SearchHook::module),
            Some(ID)
        );
    }

    #[test]
    fn the_database_root_certificate_reaches_the_file_the_url_names() {
        let pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
        let spec = service(
            RuntimeKind::Podman,
            &Inputs {
                database_ca: Some(Secret::new(pem)),
                ..inputs()
            },
        );
        assert_eq!(env(&spec, "DATABASE_CA"), Some(pem));
        assert!(PRELOAD.starts_with(&format!(
            r#"const c=process.env.DATABASE_CA;if(c)require("node:fs").writeFileSync("{CA_FILE}","#
        )));
    }

    #[test]
    fn a_side_engine_is_the_same_engine_under_its_own_name_and_port() {
        let ours = service(RuntimeKind::Podman, &inputs());
        let side = side_engine(
            RuntimeKind::Podman,
            "omz-w-tasks-kaneo",
            17645,
            &Secret::new("postgres://r:pw@db:5432/side"),
            &Secret::new("side-auth"),
        );
        assert_eq!(side.name, "omz-w-tasks-kaneo");
        let container = side.containers.first().unwrap();
        assert_eq!(container.name, "w-tasks-kaneo");
        assert_eq!(
            container.readiness,
            Some(Probe::Http {
                port: 17645,
                path: "/api/health".to_owned()
            })
        );
        assert_eq!(side.ports.first().unwrap().port, 17645);
        for (key, value) in [
            ("OMZ_TASKS_PORT", "17645"),
            ("KANEO_INTERNAL_API_URL", "http://127.0.0.1:17645"),
            ("DATABASE_URL", "postgres://r:pw@db:5432/side"),
            ("AUTH_SECRET", "side-auth"),
            ("NOTIFICATION_SECRET_ENCRYPTION_KEY", "side-auth"),
        ] {
            assert_eq!(env(&side, key), Some(value), "{key}");
        }
        assert_eq!(
            env(&side, "KANEO_CLIENT_URL"),
            env(&ours, "KANEO_CLIENT_URL")
        );
        assert_eq!(container.args, ours.containers.first().unwrap().args);
        let plain = side_engine(
            RuntimeKind::K3s,
            "kaneo",
            9,
            &Secret::new("db"),
            &Secret::new("a"),
        );
        assert_eq!(plain.containers.first().unwrap().name, "tasks");
        assert_eq!(env(&plain, "OMZ_TASKS_HOST"), Some("0.0.0.0"));
    }

    #[test]
    fn k3s_binds_every_address_and_the_shape_has_no_secrets() {
        let spec = service(RuntimeKind::K3s, &inputs());
        assert!(!spec.host_network);
        assert_eq!(env(&spec, "OMZ_TASKS_HOST"), Some("0.0.0.0"));
        let bare = shape(RuntimeKind::K3s);
        assert_eq!(bare.name, spec.name);
        assert_eq!(bare.containers.first().unwrap().secret_env.len(), 0);
        assert_eq!(
            bare.containers.first().unwrap().env,
            spec.containers.first().unwrap().env
        );
    }

    const MANIFEST_HEADER: &str = "\
# What the server applies on K3s for Tasks, in the namespace omz, rendered from the engine's service spec.
# The server applies it itself when an admin turns Tasks on; K3s pulls the image then. See docs/modules/tasks.md.
# Values in angle brackets stand for the secrets the server makes, which it sends base64-encoded under `data`.
# After changing the spec or the image: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-tasks manifests_in_deploy
";

    /// Secrets as `stringData`, so the placeholders read as themselves.
    fn readable(mut item: Value) -> Value {
        if let Some(Value::Object(data)) = item.as_object_mut().and_then(|map| map.remove("data")) {
            let plain: Map<String, Value> = data
                .into_iter()
                .map(|(key, value)| {
                    let bytes = STANDARD.decode(value.as_str().unwrap()).unwrap();
                    (key, Value::String(String::from_utf8(bytes).unwrap()))
                })
                .collect();
            item["stringData"] = Value::Object(plain);
        }
        item
    }

    fn rendered_manifests() -> String {
        let cluster = K3s::new(K3sSettings {
            program: "k3s".into(),
            config: K3S_CONFIG.into(),
            namespace: "omz".into(),
            access: Access::ClusterIp,
            node_address: [127, 0, 0, 1].into(),
            storage_class: None,
        });
        let spec = service(
            RuntimeKind::K3s,
            &Inputs {
                database_url: Secret::new(
                    "postgres://omz_svc_tasks:<database-password>@db.example.com:5432/omz_tasks",
                ),
                database_ca: None,
                auth_secret: Secret::new("<tasks-auth-secret>"),
                notification_key: Secret::new("<tasks-notification-key>"),
            },
        );
        let mut text = MANIFEST_HEADER.to_owned();
        for item in cluster.manifests(&spec, &spec.fingerprint()) {
            text.push_str("---\n");
            text.push_str(&serde_json::to_string_pretty(&readable(item)).unwrap());
            text.push('\n');
        }
        text
    }

    /// `deploy/k3s/tasks/tasks.yaml` is what the server applies; JSON documents are YAML too.
    #[test]
    fn the_manifests_in_deploy_are_what_the_server_applies() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/k3s/tasks/tasks.yaml");
        let rendered = rendered_manifests();
        if var_os("OMZ_WRITE_MANIFESTS").is_some() {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &rendered).unwrap();
        }
        let checked_in = fs::read_to_string(&path).unwrap_or_default();
        assert!(
            checked_in == rendered,
            "{} is out of date: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-tasks manifests_in_deploy",
            path.display()
        );
        assert!(rendered.contains(KANEO), "the pinned image");
        assert!(!rendered.contains("\"hostNetwork\": true"));
    }
}
