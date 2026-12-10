use std::collections::HashSet;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use omz_core::AppState;
use tracing::{debug, info};
use uuid::Uuid;

/// The app id Zulip stores with the stand-in push token of every person.
pub(crate) const APP_ID: &str = "org.omegastarzero.inbox";

static FOLLOWED: LazyLock<Mutex<HashSet<Uuid>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

fn followed() -> MutexGuard<'static, HashSet<Uuid>> {
    FOLLOWED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The stand-in token Zulip keeps for `person`: their id in hex, which Zulip accepts as an APNs token.
pub(crate) fn token(person: Uuid) -> String {
    person.simple().to_string()
}

/// Makes sure Zulip offers `person`'s chat notifications to the bouncer, once per server run.
/// Zulip only does so for people with a push token, so it gets a stand-in token per person;
/// the bouncer then fans out to that person's real devices and inbox.
pub(crate) fn follow(state: &AppState, person: Uuid) {
    let chat_on = state.module("chat").is_some_and(|m| m.state().is_enabled());
    if !chat_on || !followed().insert(person) {
        return;
    }
    let state = state.clone();
    tokio::spawn(async move {
        match omz_chat::register_push_token(&state, person, &token(person), APP_ID).await {
            Ok(()) => info!(%person, "chat notifications follow this person"),
            Err(error) => {
                debug!(%error, %person, "cannot register the chat push token yet");
                followed().remove(&person);
            }
        }
    });
}
