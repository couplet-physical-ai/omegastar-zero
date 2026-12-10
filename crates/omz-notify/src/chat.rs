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

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use omz_core::auth::setup_authenticator;
    use omz_core::module::{self, ModuleState};
    use omz_core::{AppState, Config};
    use tokio::time::sleep;
    use uuid::Uuid;

    use super::{follow, followed, token};
    use crate::spec;
    use crate::tests::Fixture;

    #[tokio::test]
    async fn nobody_is_followed_while_chat_is_off() {
        let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
        let person = Uuid::now_v7();
        follow(&state, person);
        assert!(!followed().contains(&person));
    }

    #[tokio::test]
    async fn a_failed_registration_is_tried_again_later() {
        let Some(fx) = Fixture::new().await else {
            return;
        };
        module::set_state(&fx.state, "chat", ModuleState::Enabled)
            .await
            .unwrap();
        let person = Uuid::now_v7();
        follow(&fx.state, person);
        assert!(followed().contains(&person), "marked before Zulip answers");
        for _ in 0..50 {
            if !followed().contains(&person) {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
        assert!(
            !followed().contains(&person),
            "without a chat account the next call tries again"
        );
        fx.drop().await;
    }

    #[test]
    fn the_stand_in_token_is_the_person_id_in_hex() {
        let person = Uuid::from_u128(0x0123_4567_89ab_cdef_0123_4567_89ab_cdef);
        assert_eq!(token(person), "0123456789abcdef0123456789abcdef");
    }
}
