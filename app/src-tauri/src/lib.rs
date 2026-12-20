//! The Rust side of the app: pinned HTTPS to the paired server and access to the shared profile file.

mod docs_ws;
mod profile;
mod server;
mod smoke;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

#[cfg(desktop)]
use omz_profile::default_path;
use serde_json::Value;
use tauri::async_runtime::{JoinHandle, block_on, spawn};
use tauri::http::{Method, Request, Response, StatusCode};
use tauri::ipc::Channel;
use tauri::{
    AppHandle, Builder, Manager, State, UriSchemeResponder, generate_context, generate_handler,
};

use crate::profile::{ProfileView, load_current, save_current};
use crate::server::{
    AppError, RequestIn, ResponseOut, Server, StreamMessage, asset_allowed, probe, pump,
};
pub use crate::smoke::Login;

#[derive(Debug, Default)]
struct AppState {
    server: Mutex<Option<Server>>,
    streams: Mutex<HashMap<u64, JoinHandle<()>>>,
    next_stream: AtomicU64,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl AppState {
    fn server(&self) -> Result<Server, AppError> {
        locked(&self.server).clone().ok_or(AppError::NoServer)
    }

    fn set_server(&self, server: Option<Server>) {
        *locked(&self.server) = server;
    }
}

/// The shared profile file on desktop; phones keep their own in the app's sandbox.
#[cfg(desktop)]
#[cfg_attr(test, mutants::skip)]
fn profile_path(_app: &AppHandle) -> Result<PathBuf, AppError> {
    Ok(default_path()?)
}

#[cfg(mobile)]
#[cfg_attr(test, mutants::skip)]
fn profile_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    Ok(app.path().app_config_dir()?.join("profiles.toml"))
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn omz_profile_load(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<ProfileView>, AppError> {
    let profile = load_current(&profile_path(&app)?)?;
    state.set_server(profile.as_ref().map(Server::new).transpose()?);
    Ok(profile.as_ref().map(ProfileView::from))
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn omz_profile_save(
    app: AppHandle,
    state: State<'_, AppState>,
    profile: ProfileView,
) -> Result<(), AppError> {
    let profile = profile.into();
    let server = Server::new(&profile)?;
    save_current(&profile_path(&app)?, profile)?;
    state.set_server(Some(server));
    Ok(())
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
async fn omz_probe(url: String, fingerprint: String) -> Result<Value, AppError> {
    probe(&url, &fingerprint).await
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
async fn omz_request(app: AppHandle, request: RequestIn) -> Result<ResponseOut, AppError> {
    let server = app.state::<AppState>().server()?;
    server.request(request).await
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn omz_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    headers: BTreeMap<String, String>,
    channel: Channel<StreamMessage>,
) -> Result<u64, AppError> {
    let server = state.server()?;
    let id = state.next_stream.fetch_add(1, Ordering::Relaxed);
    let task = spawn(async move {
        match server.stream(&path, &headers).await {
            Ok(response) => pump(response, |message| channel.send(message).is_ok()).await,
            Err(error) => {
                let end = StreamMessage::End {
                    error: Some(error.to_string()),
                };
                drop(channel.send(end));
            }
        }
        locked(&app.state::<AppState>().streams).remove(&id);
    });
    locked(&state.streams).insert(id, task);
    Ok(id)
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn omz_stream_cancel(state: State<'_, AppState>, id: u64) {
    if let Some(task) = locked(&state.streams).remove(&id) {
        task.abort();
    }
}

/// A bodiless answer of the `omzserver` scheme.
fn plain(status: StatusCode) -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = status;
    response
}

/// `omzserver://localhost/<path>`: plugin and module files from the paired server, so plugin remote entries
/// and their chunks load in the app's web view as they do on the server's own origin.
#[cfg_attr(test, mutants::skip)]
fn omzserver(app: &AppHandle, request: &Request<Vec<u8>>, responder: UriSchemeResponder) {
    let path = request
        .uri()
        .path_and_query()
        .map_or_else(|| request.uri().path().to_owned(), ToString::to_string);
    if request.method() != Method::GET || !asset_allowed(&path) {
        responder.respond(plain(StatusCode::NOT_FOUND));
        return;
    }
    let app = app.clone();
    spawn(async move {
        let asset = match app.state::<AppState>().server() {
            Ok(server) => server.asset(&path).await,
            Err(error) => Err(error),
        };
        let response = match asset {
            Ok(asset) => {
                let mut builder = Response::builder()
                    .status(asset.status)
                    .header("access-control-allow-origin", "*");
                for (name, value) in &asset.headers {
                    builder = builder.header(name.as_str(), value.as_str());
                }
                builder
                    .body(asset.body)
                    .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY))
            }
            Err(_) => plain(StatusCode::BAD_GATEWAY),
        };
        responder.respond(response);
    });
}

/// The `--smoke` check without a window: the lines to print, or the failure with its causes.
pub fn smoke(
    url: &str,
    fingerprint: &str,
    login: Option<Login<'_>>,
) -> Result<Vec<String>, String> {
    block_on(smoke::check(url, fingerprint, login)).map_err(|error| error.chain())
}

/// Starts the app; returns when its last window closes.
#[cfg_attr(test, mutants::skip)]
pub fn run() -> Result<(), tauri::Error> {
    let builder = Builder::default()
        .plugin(tauri_plugin_native::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    builder
        .register_asynchronous_uri_scheme_protocol("omzserver", |ctx, request, responder| {
            omzserver(ctx.app_handle(), &request, responder);
        })
        .manage(AppState::default())
        .manage(docs_ws::Sockets::default())
        .invoke_handler(generate_handler![
            omz_profile_load,
            omz_profile_save,
            omz_probe,
            omz_request,
            omz_stream,
            omz_stream_cancel,
            docs_ws::docs_ws_open,
            docs_ws::docs_ws_send,
            docs_ws::docs_ws_close
        ])
        .run(generate_context!())
}

/// The phone entry point; a failed start leaves nothing to show, so the app ends.
#[cfg(mobile)]
#[cfg_attr(test, mutants::skip)]
#[tauri::mobile_entry_point]
fn mobile_main() {
    if run().is_err() {
        std::process::abort();
    }
}

#[cfg(test)]
mod tests {
    use omz_profile::Profile;

    use super::AppState;
    use crate::server::{AppError, Server};

    #[test]
    fn a_plain_answer_has_its_status_and_no_body() {
        let answer = super::plain(super::StatusCode::NOT_FOUND);
        assert_eq!(answer.status(), super::StatusCode::NOT_FOUND);
        assert_eq!(answer.body().as_slice(), [0_u8; 0]);
        assert_eq!(answer.headers().len(), 0);
    }

    #[test]
    fn a_failed_smoke_check_reports_the_cause() {
        let error = super::smoke("http://127.0.0.1:1", "", None).unwrap_err();
        assert!(error.starts_with("the request failed: "), "{error}");
    }

    #[test]
    fn the_server_follows_the_last_profile_set() {
        let state = AppState::default();
        assert!(matches!(state.server(), Err(AppError::NoServer)));
        let profile = Profile {
            url: "https://203.0.113.7:7443".to_owned(),
            ..Profile::default()
        };
        state.set_server(Some(Server::new(&profile).unwrap()));
        assert!(state.server().is_ok());
        state.set_server(None);
        assert!(matches!(state.server(), Err(AppError::NoServer)));
    }
}
