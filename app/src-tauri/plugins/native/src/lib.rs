//! Phone features for the app.
//!
//! On iOS a Swift plugin in `ios/` does push notifications, keeps a secret in the keychain
//! behind Face ID or the passcode, and plays haptics.
//! The Rust side turns `omegastarzero://` links into app paths.
//! It holds them until the web app asks for them.

use std::mem;
use std::sync::{Mutex, MutexGuard, PoisonError};

#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri::RunEvent;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Url, generate_handler};

/// The URL scheme the app answers to.
pub const SCHEME: &str = "omegastarzero";

/// Sent to the web app when links arrive; it then calls `take_opened`.
pub const OPENED_EVENT: &str = "native://opened";

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_native);

/// The app path an `omegastarzero://` link points at, e.g. `omegastarzero://chat/dm/7` is `/chat/dm/7`.
/// Links with another scheme give `None`.
pub fn app_path(url: &Url) -> Option<String> {
    if url.scheme() != SCHEME {
        return None;
    }
    let mut path = String::new();
    if let Some(host) = url.host_str().filter(|host| !host.is_empty()) {
        path.push('/');
        path.push_str(host);
    }
    path.push_str(url.path());
    if path.is_empty() {
        path.push('/');
    }
    if let Some(query) = url.query() {
        path.push('?');
        path.push_str(query);
    }
    Some(path)
}

/// Links that arrived before the web app asked for them.
#[derive(Debug, Default)]
pub struct OpenedLinks(Mutex<Vec<String>>);

impl OpenedLinks {
    fn locked(&self) -> MutexGuard<'_, Vec<String>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Keeps the app paths of `urls` that use the app's scheme; returns how many it kept.
    pub fn remember(&self, urls: &[Url]) -> usize {
        let paths: Vec<String> = urls.iter().filter_map(app_path).collect();
        let kept = paths.len();
        self.locked().extend(paths);
        kept
    }

    /// Every kept path, oldest first, leaving none behind.
    pub fn take(&self) -> Vec<String> {
        mem::take(&mut *self.locked())
    }
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
fn take_opened(links: State<'_, OpenedLinks>) -> Vec<String> {
    links.take()
}

/// Keeps the links and tells the web app; it reads them with `take_opened`, also on a cold start.
#[cfg_attr(test, mutants::skip)]
pub fn opened<R: Runtime>(app: &AppHandle<R>, urls: &[Url]) {
    if app.state::<OpenedLinks>().remember(urls) > 0 {
        drop(app.emit(OPENED_EVENT, ()));
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
#[cfg_attr(test, mutants::skip)]
fn on_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    if let RunEvent::Opened { urls } = event {
        opened(app, urls);
    }
}

/// The plugin, named `native` in the app's capabilities and in `plugin:native|…` calls.
#[cfg_attr(test, mutants::skip)]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("native")
        .invoke_handler(generate_handler![take_opened])
        .setup(|app, api| {
            app.manage(OpenedLinks::default());
            #[cfg(target_os = "ios")]
            api.register_ios_plugin(init_plugin_native)?;
            #[cfg(not(target_os = "ios"))]
            drop(api);
            Ok(())
        });
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_event(on_event);
    builder.build()
}

#[cfg(test)]
mod tests {
    use tauri::Url;

    use super::{OpenedLinks, app_path};

    fn path(link: &str) -> Option<String> {
        app_path(&Url::parse(link).unwrap())
    }

    #[test]
    fn a_link_names_the_app_path() {
        assert_eq!(
            path("omegastarzero://chat/dm/7").as_deref(),
            Some("/chat/dm/7")
        );
        assert_eq!(
            path("omegastarzero://chat/channel/12/topic/Q1%20roadmap").as_deref(),
            Some("/chat/channel/12/topic/Q1%20roadmap")
        );
        assert_eq!(
            path("omegastarzero:///docs/pages/9").as_deref(),
            Some("/docs/pages/9")
        );
        assert_eq!(
            path("omegastarzero://notifications").as_deref(),
            Some("/notifications")
        );
    }

    #[test]
    fn a_bare_link_opens_home_and_keeps_its_query() {
        assert_eq!(path("omegastarzero://").as_deref(), Some("/"));
        assert_eq!(
            path("omegastarzero://connections?request=5").as_deref(),
            Some("/connections?request=5")
        );
    }

    #[test]
    fn other_schemes_are_not_app_links() {
        assert_eq!(path("https://example.com/chat"), None);
        assert_eq!(path("mailto:ada@example.com"), None);
    }

    #[test]
    fn links_wait_until_taken_once() {
        let links = OpenedLinks::default();
        let urls = [
            Url::parse("omegastarzero://chat/dm/7").unwrap(),
            Url::parse("https://example.com").unwrap(),
            Url::parse("omegastarzero://people").unwrap(),
        ];
        assert_eq!(links.remember(&urls), 2);
        assert_eq!(links.remember(&urls[1..2]), 0);
        assert_eq!(links.take(), ["/chat/dm/7", "/people"]);
        assert_eq!(links.take(), Vec::<String>::new());
    }
}
