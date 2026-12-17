//! The Omegastar Zero HTTP server.
//! It puts every module's routes behind one auth layer and adds health, the module registry API,
//! the web app and TLS.

mod api;
pub mod modules;
mod rejections;

use std::collections::HashMap;
use std::future::pending;
use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use axum::Router;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::middleware::{Next, from_fn, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, patch};
use axum_server::Handle;
use axum_server::tls_rustls::RustlsConfig;
use omz_core::{AppState, Config, Db, Error};
use omz_setup::hostnames::{self, Entry};
use omz_setup::{Setup, SetupError, local_admin};
use omz_update::{CURRENT, VERSION_HEADER};
use tokio::signal::unix::{Signal, SignalKind, signal};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use tracing::{info, warn};

const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

/// Turns true when the server drains, for the listeners that come and go.
type Stopping = watch::Receiver<bool>;
/// The dedicated port listener of each service host: its port and handle.
type Listeners = HashMap<String, (u16, Handle<SocketAddr>)>;

#[derive(Debug, thiserror::Error)]
pub enum ServeError {
    #[error(transparent)]
    Core(#[from] Error),
    #[error("setup failed")]
    Setup(#[from] SetupError),
    #[error("cannot listen for shutdown signals")]
    Signals(#[source] io::Error),
    #[error("cannot serve on {addr}")]
    Listen {
        addr: SocketAddr,
        #[source]
        source: io::Error,
    },
}

/// Builds the state for `config`.
/// With a `database_url` it connects, migrates and loads module states.
/// Without one, the server stays in setup mode until setup supplies the database.
pub async fn boot(config: Config) -> Result<AppState, ServeError> {
    let database_url = config.database_url.clone();
    let state = AppState::new(config, modules::all(), omz_identity::authenticator())?;
    state.set_membership(omz_identity::membership())?;
    if let Some(url) = database_url {
        state.attach_db(Db::connect(url.expose()).await?).await?;
    }
    Ok(state)
}

/// All routes: health, the module registry, the API description, each module behind its enabled
/// check, MCP, then the web app.
pub fn router(state: AppState) -> Router {
    let mut app = Router::new()
        .route("/healthz", get(api::healthz))
        .route("/api/modules", get(api::list_modules))
        .route("/api/modules/{id}", patch(api::set_module))
        .route("/api/openapi.json", get(api::openapi))
        .with_state(state.clone());
    for module in state.modules() {
        let routes = (module.spec().routes)(state.clone());
        if routes.has_routes() {
            let gate = from_fn_with_state((state.clone(), module.spec().id), enabled_gate);
            app = app.merge(routes.route_layer(gate));
        }
    }
    app = app.route(
        "/api/{*rest}",
        any(omz_services::proxy).with_state(state.clone()),
    );
    if state.module(omz_mcp::ID).is_some() {
        let inner = app
            .clone()
            .layer(from_fn_with_state(state.clone(), authenticate));
        let gate = from_fn_with_state((state.clone(), omz_mcp::ID), enabled_gate);
        app = app.merge(omz_mcp::routes(state.clone(), inner).route_layer(gate));
    }
    app = match &state.config().web_dir {
        Some(dir) => app.fallback_service(web_app(dir)),
        None => app.fallback(api::no_route),
    };
    app.layer(from_fn_with_state(state, authenticate))
        .layer(from_fn(rejections::json_rejections))
        .layer(from_fn(stamp))
        .layer(TraceLayer::new_for_http())
}

/// Every answer says the server's version, so open apps and the CLI notice an update.
/// Pages of the web app are revalidated on every load, so a reload after an update gets the new bundle.
/// Its assets have hashed names.
async fn stamp(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static(VERSION_HEADER),
        HeaderValue::from_static(CURRENT),
    );
    let html = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|kind| kind.starts_with("text/html"));
    if html && !headers.contains_key(CACHE_CONTROL) {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }
    response
}

/// Serves HTTPS on `config.listen` until SIGINT or SIGTERM, then drains connections.
/// Setup completes `config` and saves what it adds to `config_path`. While a domain is set, also serves
/// on 443; each service host has its own port too.
pub async fn serve(config: Config, config_path: &Path) -> Result<(), ServeError> {
    let listen = config.listen;
    let (config, prepared) = omz_setup::prepare(config, config_path).await?;
    local_admin::rotate(&config.data_dir)?;
    let tls = RustlsConfig::from_config(prepared.server_config()?);
    let fingerprint = prepared.fingerprint();
    let (handle, stopping) = drain_on_signal().map_err(ServeError::Signals)?;
    let state = boot(config).await?;
    let setup = omz_setup::start(&state, prepared).await?;
    tokio::spawn(omz_notify::serve_bouncer(state.clone()));
    info!(%listen, %fingerprint, mode = ?state.mode(), "serving");
    omz_services::start(&state);
    let internal = omz_services::internal_addrs(state.config());
    omz_tasks::start(&state);
    omz_proxmox::start(&state);
    omz_erp::start(&state, &setup);
    omz_sign::start(&state, &setup);
    let docs = omz_docs::start(&state);
    let app = router(state);
    for addr in internal {
        tokio::spawn(serve_internal(app.clone(), handle.clone(), addr));
    }
    let public = app.layer(from_fn_with_state(setup.clone(), hostnames::front));
    tokio::spawn(serve_domain(
        setup.domain(),
        public.clone(),
        tls.clone(),
        stopping.clone(),
    ));
    tokio::spawn(serve_hostnames(setup, tls.clone(), stopping));
    let served = axum_server::bind_rustls(listen, tls)
        .handle(handle)
        .serve(public.into_make_service_with_connect_info::<SocketAddr>())
        .await
        .map_err(|source| ServeError::Listen {
            addr: listen,
            source,
        });
    docs.stop().await;
    served
}

/// Serves on port 443 too while the server has a domain: browsers and the certificate authority connect there.
#[cfg_attr(test, mutants::skip)]
async fn serve_domain(
    mut domain: watch::Receiver<Option<String>>,
    app: Router,
    tls: RustlsConfig,
    mut stopping: Stopping,
) {
    let addr = SocketAddr::from(([0, 0, 0, 0], 443));
    while changes_to(&mut domain, Option::is_some, &mut stopping).await {
        info!(%addr, "serving the domain");
        let handle = Handle::new();
        let server = tokio::spawn(listen(addr, app.clone(), tls.clone(), handle.clone()));
        let removed = changes_to(&mut domain, Option::is_none, &mut stopping).await;
        handle.graceful_shutdown(Some(SHUTDOWN_GRACE));
        joined(server).await;
        if !removed {
            return;
        }
    }
}

async fn joined(server: JoinHandle<()>) {
    if let Err(error) = server.await {
        warn!(%error, "a listener failed");
    }
}

/// Waits until the domain is as `wanted`. False when the server drains first, or when the domain's sender is gone.
async fn changes_to(
    domain: &mut watch::Receiver<Option<String>>,
    wanted: fn(&Option<String>) -> bool,
    stopping: &mut Stopping,
) -> bool {
    tokio::select! {
        reached = until(domain, wanted) => reached,
        () = stopped(stopping) => false,
    }
}

/// Waits until the domain is as `wanted`; false when the domain's sender is gone.
async fn until(
    domain: &mut watch::Receiver<Option<String>>,
    wanted: fn(&Option<String>) -> bool,
) -> bool {
    domain.wait_for(wanted).await.is_ok()
}

/// Returns once the server drains.
async fn stopped(stopping: &mut Stopping) {
    if stopping.wait_for(|stop| *stop).await.is_err() {
        pending::<()>().await;
    }
}

/// Serves each service host on its dedicated port, following the registry.
#[cfg_attr(test, mutants::skip)]
async fn serve_hostnames(setup: Setup, tls: RustlsConfig, mut stopping: Stopping) {
    let mut entries = setup.hostnames().subscribe();
    let mut listening = Listeners::new();
    loop {
        let wanted = entries.borrow_and_update().clone();
        sync_ports(&setup, &tls, &wanted, &mut listening);
        tokio::select! {
            changed = entries.changed() => if changed.is_err() { break },
            () = stopped(&mut stopping) => break,
        }
    }
    for (port, handle) in listening.values() {
        info!(port, "closing a service host port");
        handle.graceful_shutdown(Some(SHUTDOWN_GRACE));
    }
}

/// Closes the ports of removed or moved service hosts and opens the ports of new ones.
#[cfg_attr(test, mutants::skip)]
fn sync_ports(setup: &Setup, tls: &RustlsConfig, wanted: &[Entry], listening: &mut Listeners) {
    listening.retain(|service, (port, handle)| {
        let keep = wanted
            .iter()
            .any(|entry| entry.service == *service && entry.port == *port);
        if !keep {
            handle.graceful_shutdown(Some(SHUTDOWN_GRACE));
        }
        keep
    });
    for entry in wanted {
        if !listening.contains_key(&entry.service) {
            let handle = Handle::new();
            let app = hostnames::port_app(setup.clone(), entry.service.clone());
            let addr = SocketAddr::from(([0, 0, 0, 0], entry.port));
            info!(service = %entry.service, %addr, "serving a service host port");
            tokio::spawn(listen(addr, app, tls.clone(), handle.clone()));
            listening.insert(entry.service.clone(), (entry.port, handle));
        }
    }
}

#[cfg_attr(test, mutants::skip)]
async fn listen(addr: SocketAddr, app: Router, tls: RustlsConfig, handle: Handle<SocketAddr>) {
    let served = axum_server::bind_rustls(addr, tls)
        .handle(handle)
        .serve(app.into_make_service_with_connect_info::<SocketAddr>())
        .await;
    if let Err(error) = served {
        warn!(%error, %addr, "cannot serve");
    }
}

/// Plain HTTP for the service modules this server runs: at `omz_services::internal_url` on the loopback,
/// and on K3s also where the pods reach the daemon (`omz_services::internal_addrs`).
#[cfg_attr(test, mutants::skip)]
async fn serve_internal(app: Router, handle: Handle<SocketAddr>, addr: SocketAddr) {
    let served = axum_server::bind(addr)
        .handle(handle)
        .serve(app.into_make_service_with_connect_info::<SocketAddr>())
        .await;
    if let Err(error) = served {
        warn!(%error, %addr, "cannot serve service modules");
    }
}

fn drain_on_signal() -> io::Result<(Handle<SocketAddr>, Stopping)> {
    let terminate = signal(SignalKind::terminate())?;
    let interrupt = signal(SignalKind::interrupt())?;
    let handle = Handle::new();
    let (stop, stopping) = watch::channel(false);
    tokio::spawn(drain_after(terminate, interrupt, handle.clone(), stop));
    Ok((handle, stopping))
}

async fn drain_after(
    mut terminate: Signal,
    mut interrupt: Signal,
    handle: Handle<SocketAddr>,
    stop: watch::Sender<bool>,
) {
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
    }
    info!("shutting down");
    stop.send_replace(true);
    handle.graceful_shutdown(Some(SHUTDOWN_GRACE));
}

fn web_app(dir: &Path) -> ServeDir<ServeFile> {
    ServeDir::new(dir).fallback(ServeFile::new(dir.join("index.html")))
}

/// Resolves the caller: the local admin token from the loopback first, then the state's authenticator.
async fn authenticate(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    let local = local_admin::actor(&state.config().data_dir, request.headers(), peer);
    let resolved = match local {
        Some(local) => local,
        None => (state.authenticator())(&state, request.headers()).await,
    };
    match resolved {
        Ok(actor) => {
            request.extensions_mut().insert(actor);
            next.run(request).await
        }
        Err(error) => error.into_response(),
    }
}

async fn enabled_gate(
    State((state, id)): State<(AppState, &'static str)>,
    request: Request,
    next: Next,
) -> Response {
    if state.module(id).is_some_and(|m| m.state().is_enabled()) {
        next.run(request).await
    } else {
        Error::Domain {
            status: StatusCode::NOT_FOUND,
            code: "module_disabled",
            message: format!("the {id} module is disabled"),
            hint: "An admin can enable it under Settings, Modules.",
        }
        .into_response()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use axum::Router;
    use axum::body::Body;
    use axum::http::Request;
    use axum::middleware::from_fn;
    use axum::response::Html;
    use axum::routing::get;
    use tokio::sync::watch;
    use tokio::time::{sleep, timeout};
    use tower::ServiceExt;

    use super::{changes_to, joined, stamp, stopped, until};

    #[tokio::test]
    async fn every_answer_carries_the_version_and_pages_are_revalidated() {
        let app = Router::new()
            .route("/page", get(|| async { Html("<html></html>") }))
            .route("/data", get(|| async { "text" }))
            .layer(from_fn(stamp));
        let call = |path: &'static str| {
            let app = app.clone();
            async move {
                let request = Request::get(path).body(Body::empty()).unwrap();
                app.oneshot(request).await.unwrap()
            }
        };
        let page = call("/page").await;
        assert_eq!(page.headers()["x-omz-version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(page.headers()["cache-control"], "no-cache");
        let data = call("/data").await;
        assert_eq!(data.headers()["x-omz-version"], env!("CARGO_PKG_VERSION"));
        assert!(data.headers().get("cache-control").is_none());
    }

    const SOON: Duration = Duration::from_millis(50);

    #[tokio::test]
    async fn until_follows_the_domain_and_gives_up_when_its_sender_is_gone() {
        let (set, mut domain) = watch::channel(None);
        set.send_replace(Some("work.example.com".to_owned()));
        assert!(until(&mut domain, Option::is_some).await);
        drop(set);
        assert!(!until(&mut domain, Option::is_none).await);
    }

    #[tokio::test]
    async fn changes_to_gives_up_when_the_server_drains() {
        let (_set, mut domain) = watch::channel(None::<String>);
        let (_running, mut serving) = watch::channel(false);
        assert!(changes_to(&mut domain, Option::is_none, &mut serving).await);
        let (stop, mut stopping) = watch::channel(false);
        stop.send_replace(true);
        assert!(!changes_to(&mut domain, Option::is_some, &mut stopping).await);
    }

    #[tokio::test]
    async fn stopped_returns_once_the_server_drains_and_never_without_a_sender() {
        let (stop, mut stopping) = watch::channel(false);
        assert!(timeout(SOON, stopped(&mut stopping)).await.is_err());
        stop.send_replace(true);
        assert!(timeout(SOON, stopped(&mut stopping)).await.is_ok());
        let (gone, mut orphan) = watch::channel(false);
        drop(gone);
        assert!(timeout(SOON, stopped(&mut orphan)).await.is_err());
    }

    #[tokio::test]
    async fn joined_waits_for_the_listener_to_end() {
        let done = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&done);
        let server = tokio::spawn(async move {
            sleep(SOON).await;
            flag.store(true, Ordering::SeqCst);
        });
        joined(server).await;
        assert!(done.load(Ordering::SeqCst));
    }
}
