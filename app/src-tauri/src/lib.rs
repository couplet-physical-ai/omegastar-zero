//! The Rust side of the app: pinned HTTPS to the paired server and access to the shared profile file.

mod profile;
mod server;

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use omz_profile::default_path;
use serde_json::Value;
use tauri::async_runtime::{JoinHandle, spawn};
use tauri::ipc::Channel;
use tauri::{AppHandle, Builder, Manager, State, generate_context, generate_handler};

use crate::profile::{ProfileView, load_current, save_current};
use crate::server::{AppError, RequestIn, ResponseOut, Server, StreamMessage, probe, pump};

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

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn omz_profile_load(state: State<'_, AppState>) -> Result<Option<ProfileView>, AppError> {
    let profile = load_current(&default_path()?)?;
    state.set_server(profile.as_ref().map(Server::new).transpose()?);
    Ok(profile.as_ref().map(ProfileView::from))
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn omz_profile_save(state: State<'_, AppState>, profile: ProfileView) -> Result<(), AppError> {
    let profile = profile.into();
    let server = Server::new(&profile)?;
    save_current(&default_path()?, profile)?;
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

/// Starts the app; returns when its last window closes.
#[cfg_attr(test, mutants::skip)]
pub fn run() -> Result<(), tauri::Error> {
    Builder::default()
        .manage(AppState::default())
        .invoke_handler(generate_handler![
            omz_profile_load,
            omz_profile_save,
            omz_probe,
            omz_request,
            omz_stream,
            omz_stream_cancel
        ])
        .run(generate_context!())
}

#[cfg(test)]
mod tests {
    use omz_profile::Profile;

    use super::AppState;
    use crate::server::{AppError, Server};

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
