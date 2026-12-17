//! The signing engine: Documenso Community Edition (AGPL-3.0), run unmodified from its official image in one
//! K3s pod. It keeps its data in a database of its own on the server's PostgreSQL, `<server database>_sign`.
//! Only the server and recipients' browsers reach it.
//! The server goes through its K3s address, and recipients through the Sign host, which the [`crate::gate`] filters.

use std::sync::OnceLock;
use std::time::Duration;

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::config::Secret;
use std::net::{IpAddr, SocketAddr};

use omz_core::{AppState, Error, Mode, Result, settings};
use omz_identity::PUBLIC_URL_SETTING;
use omz_runtime::images::DOCUMENSO;
use omz_runtime::{
    Backend, Container, Health, Policy, Port, Probe, Runtime, RuntimeError, ServiceSpec, Target,
};
use omz_services::engines::{self, Engine as ServicesEngine, EngineFuture, EngineTls};
use omz_setup::Setup;
use omz_setup::hostnames::{self, Entry, Hostname};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::{Instant, sleep};
use tracing::{debug, info, warn};
use url::Url;
use utoipa::ToSchema;

use crate::hooks::PATH as HOOKS_PATH;
use crate::{ID, cert, gate, people};

/// The runtime's name for the engine.
pub(crate) const SERVICE: &str = "omz-sign";
const CONTAINER: &str = "sign";
/// The port the engine listens on in its pod.
pub(crate) const PORT: u16 = 8780;
/// The host registry's name for Sign, and its host prefix.
pub(crate) const HOST: &str = "sign";
const SETTING: &str = "sign.engine";
/// Where webhooks go instead of the daemon's own address, when an admin set it.
pub(crate) const HOOK_URL_SETTING: &str = "sign.hook_url";
/// Where recipients open signing links, when an admin set it instead of the Sign host's own address.
pub(crate) const PUBLIC_URL_SETTING_SIGN: &str = "sign.public_url";
/// The SMTP server the engine mails through, when an admin gave one.
pub(crate) const SMTP_SETTING: &str = "sign.smtp";
const SMTP_PASSWORD: &str = "SMTP_PASSWORD";
const NEXTAUTH_SECRET: &str = "NEXTAUTH_SECRET";
const ENCRYPTION_KEY: &str = "ENCRYPTION_KEY";
const ENCRYPTION_SECONDARY_KEY: &str = "ENCRYPTION_SECONDARY_KEY";
/// The secret the engine sends with every webhook.
pub(crate) const HOOK_SECRET: &str = "HOOK_SECRET";
const MEMORY_MIB: u32 = 2048;
const TICK: Duration = Duration::from_secs(60);
const READY_LIMIT: Duration = Duration::from_mins(10);
/// Where the engine keeps the database's root certificate, which it gets in `DATABASE_CA`.
const CA_FILE: &str = "/tmp/omz-sign-database-ca.pem";

/// The image's own command, after the database's root certificate is written where the URL names it.
const START: &str = r#"if [ -n "$DATABASE_CA" ]; then printf '%s' "$DATABASE_CA" > /tmp/omz-sign-database-ca.pem; fi; exec sh start.sh"#;

static SETUP: OnceLock<Setup> = OnceLock::new();
static BUSY: Mutex<()> = Mutex::const_new(());

/// Where an installation stands.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Phase {
    #[default]
    Absent,
    Installing,
    Installed,
    Failed,
}

/// The engine's state, kept in the `sign.engine` setting.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct State {
    pub(crate) phase: Phase,
    pub(crate) enabled: bool,
    pub(crate) step: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) image: Option<String>,
    /// `host:port` where the daemon reaches the engine.
    pub(crate) upstream: Option<String>,
    /// Where recipients open signing links.
    pub(crate) public_url: Option<String>,
    pub(crate) installed_at: Option<DateTime<Utc>>,
}

impl State {
    /// The engine's root URL for the daemon, once it runs.
    pub(crate) fn base(&self) -> Option<String> {
        self.upstream.as_ref().map(|addr| format!("http://{addr}"))
    }
}

pub(crate) async fn load(app: &AppState) -> Result<State> {
    Ok(settings::get(app.db()?.pool(), SETTING)
        .await?
        .unwrap_or_default())
}

async fn update(app: &AppState, change: impl FnOnce(&mut State)) -> Result<State> {
    let mut state = load(app).await?;
    change(&mut state);
    settings::set(app.db()?.pool(), SETTING, &state).await?;
    Ok(state)
}

/// An SMTP server for the engine's mail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Smtp {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: Option<String>,
    /// Write-only: kept as a secret, never answered.
    #[serde(default, skip_serializing)]
    pub(crate) password: Option<String>,
    /// Implicit TLS (port 465); otherwise STARTTLS when the server offers it.
    #[serde(default)]
    pub(crate) secure: bool,
    pub(crate) from_address: String,
    pub(crate) from_name: Option<String>,
}

/// Everything the engine container gets.
#[derive(Debug)]
pub(crate) struct Inputs {
    pub(crate) database_url: Secret,
    pub(crate) database_ca: Option<Secret>,
    pub(crate) nextauth_secret: Secret,
    pub(crate) encryption_key: Secret,
    pub(crate) encryption_secondary_key: Secret,
    pub(crate) certificate: Secret,
    pub(crate) passphrase: Secret,
    pub(crate) public_url: String,
    /// Hosts the engine may send webhooks to although they are private addresses: the daemon's.
    pub(crate) hook_hosts: Vec<String>,
    pub(crate) smtp: Option<(Smtp, Option<Secret>)>,
}

fn pair(key: &str, value: &str) -> (String, String) {
    (key.to_owned(), value.to_owned())
}

fn secret(key: &str, value: &Secret) -> (String, Secret) {
    (key.to_owned(), Secret::new(value.expose()))
}

/// The service without its secrets: enough to stop it, read its health or find its address.
pub(crate) fn shape() -> ServiceSpec {
    let mut container = Container::new(CONTAINER, DOCUMENSO);
    container.args = vec!["sh".to_owned(), "-c".to_owned(), START.to_owned()];
    container.readiness = Some(Probe::Http {
        port: PORT,
        path: "/api/health".to_owned(),
    });
    container.memory_mib = Some(MEMORY_MIB);
    ServiceSpec {
        name: SERVICE.to_owned(),
        hostname: None,
        containers: vec![container],
        ports: vec![Port {
            name: "http".to_owned(),
            port: PORT,
        }],
        volumes: Vec::new(),
        host_aliases: Vec::new(),
    }
}

/// The engine's service: one container, ready when `/api/health` answers.
pub(crate) fn service(inputs: &Inputs) -> ServiceSpec {
    let mut spec = shape();
    if let Some(container) = spec.containers.first_mut() {
        container.env = vec![
            pair("PORT", &PORT.to_string()),
            pair("NEXT_PUBLIC_WEBAPP_URL", &inputs.public_url),
            pair(
                "NEXT_PRIVATE_INTERNAL_WEBAPP_URL",
                &format!("http://localhost:{PORT}"),
            ),
            pair("NEXT_PRIVATE_SIGNING_TRANSPORT", "local"),
            pair("NEXT_PUBLIC_UPLOAD_TRANSPORT", "database"),
            pair("NEXT_PUBLIC_DISABLE_SIGNIN", "true"),
            pair("DOCUMENSO_DISABLE_TELEMETRY", "true"),
            pair(
                "NEXT_PRIVATE_WEBHOOK_SSRF_BYPASS_HOSTS",
                &inputs.hook_hosts.join(","),
            ),
        ];
        container.secret_env = vec![
            secret("NEXT_PRIVATE_DATABASE_URL", &inputs.database_url),
            secret("NEXT_PRIVATE_DIRECT_DATABASE_URL", &inputs.database_url),
            secret("NEXTAUTH_SECRET", &inputs.nextauth_secret),
            secret("NEXT_PRIVATE_ENCRYPTION_KEY", &inputs.encryption_key),
            secret(
                "NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY",
                &inputs.encryption_secondary_key,
            ),
            secret(
                "NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS",
                &inputs.certificate,
            ),
            secret("NEXT_PRIVATE_SIGNING_PASSPHRASE", &inputs.passphrase),
        ];
        if let Some(ca) = &inputs.database_ca {
            container.secret_env.push(secret("DATABASE_CA", ca));
        }
        if let Some((smtp, password)) = &inputs.smtp {
            container.env.extend([
                pair("NEXT_PRIVATE_SMTP_TRANSPORT", "smtp-auth"),
                pair("NEXT_PRIVATE_SMTP_HOST", &smtp.host),
                pair("NEXT_PRIVATE_SMTP_PORT", &smtp.port.to_string()),
                pair(
                    "NEXT_PRIVATE_SMTP_SECURE",
                    if smtp.secure { "true" } else { "false" },
                ),
                pair("NEXT_PRIVATE_SMTP_FROM_ADDRESS", &smtp.from_address),
                pair(
                    "NEXT_PRIVATE_SMTP_FROM_NAME",
                    smtp.from_name.as_deref().unwrap_or("Sign"),
                ),
            ]);
            if let Some(user) = &smtp.username {
                container.env.push(pair("NEXT_PRIVATE_SMTP_USERNAME", user));
            }
            if let Some(password) = password {
                container
                    .secret_env
                    .push(secret("NEXT_PRIVATE_SMTP_PASSWORD", password));
            }
        }
    }
    spec
}

/// The connection string Prisma reads, as the engine's role, with the server's TLS in Prisma's words:
/// `sslaccept=accept_invalid_certs` encrypts without checking, `sslcert` names the root certificate.
pub(crate) fn prisma_url(mut url: Url, tls: &EngineTls) -> Url {
    url.set_query(None);
    let params: Vec<(&str, &str)> = match tls {
        EngineTls::Off => vec![("sslmode", "disable")],
        EngineTls::NoVerify => vec![
            ("sslmode", "require"),
            ("sslaccept", "accept_invalid_certs"),
        ],
        EngineTls::Verify { ca: None, .. } => vec![("sslmode", "require"), ("sslaccept", "strict")],
        EngineTls::Verify { ca: Some(_), .. } => vec![
            ("sslmode", "require"),
            ("sslcert", CA_FILE),
            ("sslaccept", "strict"),
        ],
    };
    url.query_pairs_mut().extend_pairs(params);
    url
}

fn not_set_up(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "engine_database_unavailable",
        message: message.to_owned(),
        hint: "Check [database] url in server.toml.",
    }
}

/// The engine database's connection string for the daemon itself.
pub(crate) async fn engine_database_url(app: &AppState) -> Result<Url> {
    let database = engines::engine_database(app, ID)
        .await?
        .ok_or_else(|| not_set_up("the signing engine has no database yet"))?;
    let server = engines::server_connection(app)?;
    database
        .url(&server)
        .ok_or_else(|| not_set_up("the server's database URL cannot be turned into the engine's"))
}

/// The hosts the engine may post webhooks to: the daemon's address and an admin's webhook host.
fn hook_hosts(app: &AppState, hook_url: Option<&str>) -> Vec<String> {
    let mut hosts: Vec<String> = app
        .config()
        .runtime
        .daemon_address
        .map(|ip| ip.to_string())
        .into_iter()
        .collect();
    if let Some(host) = hook_url
        .and_then(|url| Url::parse(url).ok())
        .and_then(|url| url.host_str().map(str::to_owned))
        && !hosts.contains(&host)
    {
        hosts.push(host);
    }
    hosts
}

/// Provisions the database and secrets and reads what the container needs.
pub(crate) async fn inputs(app: &AppState, public_url: &str) -> Result<Inputs> {
    let database = engines::provision_database(app, ID).await?;
    let server = engines::server_connection(app)?;
    let tls = engines::database_tls(app).await?;
    let url = database.url(&server).ok_or_else(|| {
        not_set_up("the server's database URL cannot be turned into the engine's")
    })?;
    let certificate = cert::ensure(app).await?;
    let hook_url = hook_url(app).await?;
    let smtp: Option<Smtp> = settings::get(app.db()?.pool(), SMTP_SETTING).await?;
    let smtp = match smtp {
        Some(smtp) => {
            let password = omz_services::secret(app, ID, SMTP_PASSWORD)
                .await?
                .filter(|p| !p.is_empty())
                .map(Secret::new);
            Some((smtp, password))
        }
        None => None,
    };
    Ok(Inputs {
        database_url: Secret::new(prisma_url(url, &tls).as_str()),
        database_ca: tls.ca().map(Secret::new),
        nextauth_secret: Secret::new(omz_services::ensure_secret(app, ID, NEXTAUTH_SECRET).await?),
        encryption_key: Secret::new(omz_services::ensure_secret(app, ID, ENCRYPTION_KEY).await?),
        encryption_secondary_key: Secret::new(
            omz_services::ensure_secret(app, ID, ENCRYPTION_SECONDARY_KEY).await?,
        ),
        certificate: Secret::new(certificate.p12_base64),
        passphrase: Secret::new(certificate.passphrase),
        public_url: public_url.to_owned(),
        hook_hosts: hook_hosts(app, hook_url.as_deref()),
        smtp,
    })
}

/// Keeps the SMTP server an admin gave; `None` forgets it.
pub(crate) async fn set_smtp(app: &AppState, smtp: Option<Smtp>) -> Result<()> {
    if let Some(smtp) = smtp {
        if let Some(password) = &smtp.password {
            omz_services::put_secret(app, ID, SMTP_PASSWORD, password).await?;
        }
        settings::set(app.db()?.pool(), SMTP_SETTING, &smtp).await
    } else {
        omz_services::put_secret(app, ID, SMTP_PASSWORD, "").await?;
        settings::set(app.db()?.pool(), SMTP_SETTING, &Option::<Smtp>::None).await
    }
}

/// Whether the engine can mail recipients.
pub(crate) async fn has_smtp(app: &AppState) -> Result<bool> {
    let smtp: Option<Smtp> = settings::get(app.db()?.pool(), SMTP_SETTING).await?;
    Ok(smtp.is_some())
}

/// Where the engine sends webhooks: the `sign.hook_url` setting,
/// else the daemon's internal listener at the daemon's address. Without either, no webhooks.
pub(crate) async fn hook_url(app: &AppState) -> Result<Option<String>> {
    if let Some(url) = settings::get::<String>(app.db()?.pool(), HOOK_URL_SETTING)
        .await?
        .filter(|url| !url.is_empty())
    {
        return Ok(Some(url));
    }
    Ok(omz_services::pod_url(app.config()).map(|root| format!("{root}{HOOKS_PATH}")))
}

/// Where people reach the server itself: its public URL, else its domain, else its address and port.
pub(crate) async fn server_url(app: &AppState) -> Result<String> {
    if let Some(url) = settings::get::<String>(app.db()?.pool(), PUBLIC_URL_SETTING).await? {
        return Ok(url);
    }
    if let Some(domain) = &app.config().domain {
        return Ok(format!("https://{domain}"));
    }
    let listen = app.config().listen;
    let address = SETUP
        .get()
        .map(Setup::address)
        .filter(|_| listen.ip().is_unspecified())
        .unwrap_or_else(|| listen.ip());
    Ok(format!(
        "https://{}",
        SocketAddr::new(address, listen.port())
    ))
}

/// Where people open `entry`: its host under `domain`, else the dedicated port at `address`.
pub(crate) fn view_url(entry: &Entry, domain: Option<&str>, address: IpAddr) -> String {
    match domain {
        Some(domain) => format!("https://{}.{domain}", entry.prefix),
        None => format!("https://{}", SocketAddr::new(address, entry.port)),
    }
}

/// Remembers the running setup, for the domain and address Sign's host follows.
pub(crate) fn remember(setup: &Setup) {
    if SETUP.set(setup.clone()).is_err() {
        warn!("Sign already knows the setup");
    }
}

fn runtime_error(error: &RuntimeError) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "sign_engine_runtime",
        message: format!("the signing engine cannot run: {}", error.chain()),
        hint: "services.logs sign shows what the engine wrote.",
    }
}

fn host_error(error: &omz_setup::SetupError) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "sign_host",
        message: format!("Sign cannot get a host: {error}"),
        hint: "omzero server hostnames list shows the hosts in use.",
    }
}

/// Gives Sign's host to the gate and answers where recipients open it.
#[cfg_attr(test, mutants::skip)]
async fn claim_host(app: &AppState) -> Result<String> {
    let gate = gate::start(app.clone()).await?;
    let entry = hostnames::register(
        app,
        Hostname {
            service: HOST.to_owned(),
            prefix: HOST.to_owned(),
            upstream: gate.to_string(),
            port: None,
        },
    )
    .await
    .map_err(|error| host_error(&error))?;
    if let Some(url) = settings::get::<String>(app.db()?.pool(), PUBLIC_URL_SETTING_SIGN)
        .await?
        .filter(|url| !url.is_empty())
    {
        return Ok(url.trim_end_matches('/').to_owned());
    }
    let setup = SETUP
        .get()
        .ok_or_else(|| not_set_up("the server's setup is not running"))?;
    Ok(view_url(
        &entry,
        setup.current_domain().as_deref(),
        setup.address(),
    ))
}

/// Starts the engine, or keeps it when it runs as specified, and records where it answers.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn ensure_running(app: &AppState) -> Result<State> {
    let public_url = claim_host(app).await?;
    let spec = service(&inputs(app, &public_url).await?);
    let runtime = Runtime::from_config(app.config());
    let addr = engines::serve(&runtime, &spec, Policy::IfChanged)
        .await
        .map_err(|error| runtime_error(&error))?;
    gate::point_at(addr, &public_url);
    let state = update(app, |state| {
        state.upstream = Some(addr.to_string());
        state.public_url = Some(public_url.clone());
        state.image = Some(DOCUMENSO.to_owned());
    })
    .await?;
    wait_ready(app, &state).await?;
    Ok(state)
}

/// Waits until the engine answers its health check.
#[cfg_attr(test, mutants::skip)]
async fn wait_ready(app: &AppState, state: &State) -> Result<()> {
    let base = state
        .base()
        .ok_or_else(|| not_set_up("the signing engine has no address yet"))?;
    let deadline = Instant::now() + READY_LIMIT;
    loop {
        let answer = app
            .http()
            .get(format!("{base}/api/health"))
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        match answer {
            Ok(response) if response.status().is_success() => return Ok(()),
            Ok(_) | Err(_) if Instant::now() < deadline => sleep(Duration::from_secs(3)).await,
            Ok(response) => {
                return Err(not_ready(&format!(
                    "the signing engine answers {} to its health check",
                    response.status()
                )));
            }
            Err(error) => {
                return Err(not_ready(&format!(
                    "the signing engine does not answer its health check: {error}"
                )));
            }
        }
    }
}

pub(crate) fn not_ready(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "sign_not_ready",
        message: message.to_owned(),
        hint: "sign.admin_status shows the engine; it may still be starting.",
    }
}

pub(crate) fn busy() -> Error {
    Error::Conflict {
        code: "sign_busy",
        message: "another Sign change is running".to_owned(),
    }
}

fn claim() -> Result<MutexGuard<'static, ()>> {
    match BUSY.try_lock() {
        Ok(guard) => Ok(guard),
        // The lock error says only that the lock is held, which `busy` says too.
        Err(_held) => Err(busy()),
    }
}

/// Starts installing; the work runs in the background and `sign.admin_status` follows it.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn install(app: &AppState) -> Result<State> {
    let guard = claim()?;
    let current = load(app).await?;
    if current.phase == Phase::Installed {
        return Ok(current);
    }
    let state = update(app, |state| {
        state.phase = Phase::Installing;
        state.enabled = true;
        state.step = Some("starting the signing engine".to_owned());
        state.error = None;
    })
    .await?;
    let app = app.clone();
    tokio::spawn(async move {
        let _guard = guard;
        let outcome = run_install(&app).await;
        let saved = match outcome {
            Ok(()) => {
                info!("Sign is installed");
                update(&app, |state| {
                    state.phase = Phase::Installed;
                    state.step = None;
                    state.error = None;
                    state.installed_at = Some(Utc::now());
                })
                .await
            }
            Err(error) => {
                warn!(%error, "the Sign installation failed");
                update(&app, |state| {
                    state.phase = Phase::Failed;
                    state.step = None;
                    state.error = Some(error.to_string());
                })
                .await
            }
        };
        if let Err(error) = saved {
            warn!(%error, "cannot record how the Sign installation ended");
        }
    });
    Ok(state)
}

#[cfg_attr(test, mutants::skip)]
async fn run_install(app: &AppState) -> Result<()> {
    ensure_running(app).await?;
    update(app, |state| state.step = Some("adding people".to_owned())).await?;
    people::sync(app).await.map(drop)
}

/// On or off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Switch {
    On,
    Off,
}

/// Turns the engine on or off; its data stays either way.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn set_enabled(app: &AppState, switch: Switch) -> Result<State> {
    let _guard = claim()?;
    let state = load(app).await?;
    if state.phase != Phase::Installed {
        return Err(not_installed());
    }
    if switch == Switch::On {
        update(app, |state| state.enabled = true).await?;
        ensure_running(app).await
    } else {
        Runtime::from_config(app.config())
            .stop(&shape())
            .await
            .map_err(|error| runtime_error(&error))?;
        update(app, |state| state.enabled = false).await
    }
}

/// Takes the engine and its host away. Its database, certificate and people stay, so installing again finds them.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn remove(app: &AppState) -> Result<State> {
    let _guard = claim()?;
    Runtime::from_config(app.config())
        .remove(&shape())
        .await
        .map_err(|error| runtime_error(&error))?;
    hostnames::unregister(app, HOST)
        .await
        .map_err(|error| host_error(&error))?;
    update(app, |state| {
        *state = State::default();
    })
    .await
}

pub(crate) fn not_installed() -> Error {
    Error::Domain {
        status: StatusCode::NOT_FOUND,
        code: "sign_not_installed",
        message: "Sign is not installed".to_owned(),
        hint: "An admin installs it with sign.admin_install (omzero sign admin-install).",
    }
}

/// The runtime's view of the engine.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn health(app: &AppState) -> Health {
    Runtime::from_config(app.config())
        .health(&shape())
        .await
        .unwrap_or(Health::Missing)
}

/// Applies the current address, certificate, SMTP server and webhook address again.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn reconfigure(app: &AppState) -> Result<State> {
    let _guard = claim()?;
    let state = load(app).await?;
    if state.phase != Phase::Installed {
        return Err(not_installed());
    }
    if !state.enabled {
        return Ok(state);
    }
    let state = ensure_running(app).await?;
    people::follow_hook_url(app).await?;
    Ok(state)
}

/// Starts Sign's background work: an installed engine runs, follows the domain and keeps people in step.
pub fn start(app: &AppState, setup: &Setup) {
    remember(setup);
    crate::register();
    tokio::spawn(watch(app.clone()));
}

/// Runs for as long as the server does.
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::cognitive_complexity,
    reason = "the tracing macros count as branches"
)]
async fn watch(app: AppState) {
    let mut failing = false;
    loop {
        let pass = tick(&app).await;
        engines::note_pass(ID, &pass);
        match pass {
            Ok(()) => failing = false,
            Err(error) if failing => debug!(%error, "Sign is still not in step"),
            Err(error) => {
                warn!(%error, "Sign is not in step");
                failing = true;
            }
        }
        sleep(TICK).await;
    }
}

/// One pass of [`watch`]: an installed, enabled engine runs as specified, with everyone's webhook.
#[cfg_attr(test, mutants::skip)]
async fn tick(app: &AppState) -> Result<()> {
    if app.mode() != Mode::Ready || app.db().is_err() {
        return Ok(());
    }
    let state = load(app).await?;
    if state.phase == Phase::Installing && BUSY.try_lock().is_ok() {
        update(app, |state| {
            state.phase = Phase::Failed;
            state.error =
                Some("the server stopped during the installation; install again".to_owned());
        })
        .await?;
        return Ok(());
    }
    if state.phase != Phase::Installed || !state.enabled {
        return Ok(());
    }
    let Ok(_guard) = BUSY.try_lock() else {
        return Ok(());
    };
    ensure_running(app).await?;
    people::follow_hook_url(app).await?;
    people::retire(app).await
}

/// The engine as the `services.*` admin operations see it: logs, and a stop and start around a restore.
/// Its data is its own database, which `services.backup` dumps.
#[derive(Debug)]
pub(crate) struct SignEngine;

pub(crate) static ENGINE: SignEngine = SignEngine;

impl ServicesEngine for SignEngine {
    fn id(&self) -> &'static str {
        ID
    }

    fn stop<'a>(&'a self, app: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(stop_engine(app))
    }

    fn start<'a>(&'a self, app: &'a AppState) -> EngineFuture<'a, ()> {
        Box::pin(start_engine(app))
    }

    fn logs<'a>(&'a self, app: &'a AppState, lines: u32) -> EngineFuture<'a, String> {
        Box::pin(engine_logs(app, lines))
    }
}

#[cfg_attr(test, mutants::skip)]
async fn stop_engine(app: &AppState) -> Result<()> {
    people::forget_pool().await;
    Runtime::from_config(app.config())
        .stop(&shape())
        .await
        .map_err(|error| runtime_error(&error))
}

#[cfg_attr(test, mutants::skip)]
async fn start_engine(app: &AppState) -> Result<()> {
    ensure_running(app).await.map(drop)
}

#[cfg_attr(test, mutants::skip)]
async fn engine_logs(app: &AppState, lines: u32) -> Result<String> {
    Ok(Runtime::from_config(app.config())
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
    use omz_core::config::{Access, K3S_CONFIG, Secret};
    use omz_runtime::images::DOCUMENSO;
    use omz_runtime::{K3s, K3sSettings, Probe, ServiceSpec};
    use omz_services::engines::EngineTls;
    use omz_setup::hostnames::Entry;
    use serde_json::{Map, Value};
    use url::Url;

    use super::{Inputs, PORT, START, Smtp, State, prisma_url, service, shape, view_url};

    fn inputs() -> Inputs {
        Inputs {
            database_url: Secret::new("postgres://r:pw@db:5432/omz_sign?sslmode=disable"),
            database_ca: None,
            nextauth_secret: Secret::new("auth"),
            encryption_key: Secret::new("key1"),
            encryption_secondary_key: Secret::new("key2"),
            certificate: Secret::new("<p12>"),
            passphrase: Secret::new("<passphrase>"),
            public_url: "https://sign.example.com".to_owned(),
            hook_hosts: vec!["10.0.0.4".to_owned()],
            smtp: None,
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
    fn the_engine_runs_its_own_image_unmodified_with_its_secrets_kept_apart() {
        let spec = service(&inputs());
        assert_eq!(spec.name, "omz-sign");
        let container = spec.containers.first().unwrap();
        assert_eq!(
            (container.name.as_str(), container.image.as_str()),
            ("sign", DOCUMENSO)
        );
        assert_eq!(container.args, ["sh", "-c", START]);
        assert!(START.ends_with("exec sh start.sh"));
        assert_eq!(
            container.readiness,
            Some(Probe::Http {
                port: PORT,
                path: "/api/health".to_owned()
            })
        );
        for (key, value) in [
            ("PORT", "8780"),
            ("NEXT_PUBLIC_WEBAPP_URL", "https://sign.example.com"),
            ("NEXT_PRIVATE_INTERNAL_WEBAPP_URL", "http://localhost:8780"),
            ("NEXT_PRIVATE_SIGNING_TRANSPORT", "local"),
            ("NEXT_PUBLIC_DISABLE_SIGNIN", "true"),
            ("DOCUMENSO_DISABLE_TELEMETRY", "true"),
            ("NEXT_PRIVATE_WEBHOOK_SSRF_BYPASS_HOSTS", "10.0.0.4"),
            (
                "NEXT_PRIVATE_DATABASE_URL",
                "postgres://r:pw@db:5432/omz_sign?sslmode=disable",
            ),
            ("NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS", "<p12>"),
            ("NEXT_PRIVATE_SIGNING_PASSPHRASE", "<passphrase>"),
        ] {
            assert_eq!(env(&spec, key), Some(value), "{key}");
        }
        for secret in [
            "NEXT_PRIVATE_DATABASE_URL",
            "NEXTAUTH_SECRET",
            "NEXT_PRIVATE_SIGNING_PASSPHRASE",
        ] {
            assert!(
                container.env.iter().all(|(key, _)| key != secret),
                "{secret}"
            );
        }
        assert_eq!(env(&spec, "NEXT_PRIVATE_SMTP_HOST"), None);
        assert_eq!(env(&spec, "DATABASE_CA"), None);
        assert_eq!(
            spec.volumes,
            [],
            "the engine keeps everything in its database"
        );
        let bare = shape();
        assert_eq!(bare.containers[0].secret_env.len(), 0);
        assert_eq!(bare.name, spec.name);
    }

    #[test]
    fn smtp_reaches_the_engine_when_an_admin_gave_one() {
        let spec = service(&Inputs {
            smtp: Some((
                Smtp {
                    host: "smtp.example.com".to_owned(),
                    port: 587,
                    username: Some("mailer".to_owned()),
                    password: None,
                    secure: false,
                    from_address: "sign@example.com".to_owned(),
                    from_name: None,
                },
                Some(Secret::new("pw")),
            )),
            database_ca: Some(Secret::new("PEM")),
            ..inputs()
        });
        assert_eq!(
            env(&spec, "NEXT_PRIVATE_SMTP_HOST"),
            Some("smtp.example.com")
        );
        assert_eq!(env(&spec, "NEXT_PRIVATE_SMTP_PORT"), Some("587"));
        assert_eq!(env(&spec, "NEXT_PRIVATE_SMTP_USERNAME"), Some("mailer"));
        assert_eq!(env(&spec, "NEXT_PRIVATE_SMTP_PASSWORD"), Some("pw"));
        assert_eq!(env(&spec, "NEXT_PRIVATE_SMTP_FROM_NAME"), Some("Sign"));
        assert_eq!(env(&spec, "DATABASE_CA"), Some("PEM"));
        assert!(START.contains("/tmp/omz-sign-database-ca.pem"));
    }

    #[test]
    fn prisma_gets_the_servers_tls_in_its_own_words() {
        let url = || Url::parse("postgres://r:pw@db:5432/omz_sign?sslmode=prefer").unwrap();
        let query = |tls: &EngineTls| {
            prisma_url(url(), tls)
                .query()
                .unwrap_or_default()
                .to_owned()
        };
        assert_eq!(query(&EngineTls::Off), "sslmode=disable");
        assert_eq!(
            query(&EngineTls::NoVerify),
            "sslmode=require&sslaccept=accept_invalid_certs"
        );
        assert_eq!(
            query(&EngineTls::Verify {
                ca: None,
                host: true
            }),
            "sslmode=require&sslaccept=strict"
        );
        assert_eq!(
            query(&EngineTls::Verify {
                ca: Some("PEM".to_owned()),
                host: false
            }),
            "sslmode=require&sslcert=%2Ftmp%2Fomz-sign-database-ca.pem&sslaccept=strict"
        );
    }

    #[test]
    fn recipients_open_the_host_or_the_dedicated_port() {
        let entry = Entry {
            service: "sign".to_owned(),
            prefix: "sign".to_owned(),
            upstream: "127.0.0.1:40001".to_owned(),
            port: 7448,
        };
        let address = "192.0.2.4".parse().unwrap();
        assert_eq!(
            view_url(&entry, Some("example.com"), address),
            "https://sign.example.com"
        );
        assert_eq!(view_url(&entry, None, address), "https://192.0.2.4:7448");
        let state = State {
            upstream: Some("10.43.0.9:8780".to_owned()),
            ..State::default()
        };
        assert_eq!(state.base().as_deref(), Some("http://10.43.0.9:8780"));
        assert_eq!(State::default().base(), None);
    }

    const MANIFEST_HEADER: &str = "\
# What the server applies on K3s for Sign, in the namespace omz, rendered from the engine's service spec.
# The server applies it itself when an admin installs Sign; K3s pulls the image then. See docs/modules/sign.md.
# Values in angle brackets stand for the secrets the server makes, which it sends base64-encoded under `data`.
# After changing the spec or the image: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-sign manifests_in_deploy
";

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
        let spec = service(&Inputs {
            database_url: Secret::new(
                "postgres://omz_svc_sign:<database-password>@db.example.com:5432/omz_sign?sslmode=require&sslaccept=accept_invalid_certs",
            ),
            database_ca: None,
            nextauth_secret: Secret::new("<sign-auth-secret>"),
            encryption_key: Secret::new("<sign-encryption-key>"),
            encryption_secondary_key: Secret::new("<sign-encryption-secondary-key>"),
            certificate: Secret::new("<signing-certificate-p12-base64>"),
            passphrase: Secret::new("<signing-certificate-passphrase>"),
            public_url: "https://sign.example.com".to_owned(),
            hook_hosts: vec!["<daemon-address>".to_owned()],
            smtp: None,
        });
        let mut text = MANIFEST_HEADER.to_owned();
        for item in cluster.manifests(&spec, &spec.fingerprint()) {
            text.push_str("---\n");
            text.push_str(&serde_json::to_string_pretty(&readable(item)).unwrap());
            text.push('\n');
        }
        text
    }

    /// `deploy/k3s/sign/sign.yaml` is what the server applies; JSON documents are YAML too.
    #[test]
    fn the_manifests_in_deploy_are_what_the_server_applies() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/k3s/sign/sign.yaml");
        let rendered = rendered_manifests();
        if var_os("OMZ_WRITE_MANIFESTS").is_some() {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &rendered).unwrap();
        }
        let checked_in = fs::read_to_string(&path).unwrap_or_default();
        assert!(
            checked_in == rendered,
            "{} is out of date: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-sign manifests_in_deploy",
            path.display()
        );
        assert!(rendered.contains(DOCUMENSO), "the pinned image");
        assert!(rendered.contains("\"Recreate\""), "one engine at a time");
    }
}
