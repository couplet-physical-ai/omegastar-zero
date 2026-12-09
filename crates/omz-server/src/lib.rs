//! The Omegastar Zero HTTP server.
//! It puts every module's routes behind one auth layer and adds health, the module registry API,
//! the web app and TLS.

mod api;
pub mod modules;
mod tls;

use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, patch};
use axum_server::Handle;
use axum_server::tls_rustls::RustlsConfig;
use omz_core::{AppState, Config, Db, Error};
use tokio::signal::unix::{Signal, SignalKind, signal};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use tracing::info;

pub use tls::TlsError;

const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

#[derive(Debug, thiserror::Error)]
pub enum ServeError {
    #[error(transparent)]
    Core(#[from] Error),
    #[error("TLS setup failed")]
    Tls(#[from] TlsError),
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
    app = app.route("/api/{*rest}", any(api::no_route));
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
        .layer(TraceLayer::new_for_http())
}

/// Serves HTTPS on `config.listen` until SIGINT or SIGTERM, then drains connections.
pub async fn serve(config: Config) -> Result<(), ServeError> {
    let listen = config.listen;
    let tls = tls::load_or_create(&config)?;
    let handle = drain_on_signal().map_err(ServeError::Signals)?;
    let state = boot(config).await?;
    info!(%listen, fingerprint = %tls.fingerprint, mode = ?state.mode(), "serving");
    axum_server::bind_rustls(listen, RustlsConfig::from_config(tls.config))
        .handle(handle)
        .serve(router(state).into_make_service())
        .await
        .map_err(|source| ServeError::Listen {
            addr: listen,
            source,
        })
}

fn drain_on_signal() -> io::Result<Handle<SocketAddr>> {
    let terminate = signal(SignalKind::terminate())?;
    let interrupt = signal(SignalKind::interrupt())?;
    let handle = Handle::new();
    tokio::spawn(drain_after(terminate, interrupt, handle.clone()));
    Ok(handle)
}

async fn drain_after(mut terminate: Signal, mut interrupt: Signal, handle: Handle<SocketAddr>) {
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
    }
    info!("shutting down");
    handle.graceful_shutdown(Some(SHUTDOWN_GRACE));
}

fn web_app(dir: &Path) -> ServeDir<ServeFile> {
    ServeDir::new(dir).fallback(ServeFile::new(dir.join("index.html")))
}

async fn authenticate(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    match (state.authenticator())(&state, request.headers()).await {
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
