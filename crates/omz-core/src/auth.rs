use std::future::{Future, ready};
use std::pin::Pin;

use axum::http::HeaderMap;
use axum::http::header::AUTHORIZATION;

use crate::{Actor, AppState, Error, Mode, Result};

pub type AuthFuture<'a> = Pin<Box<dyn Future<Output = Result<Actor>> + Send + 'a>>;

/// Resolves the request headers to the [`Actor`] making the request.
/// Missing credentials give `Ok(Actor::Anonymous)`.
/// Credentials that do not check out give `Err(Error::Unauthorized)`.
/// The server runs the one stored in [`AppState`] on every request.
pub type Authenticator = for<'a> fn(&'a AppState, &'a HeaderMap) -> AuthFuture<'a>;

/// Accepts only `Authorization: Setup <token>` while the server is in setup mode.
pub fn setup_authenticator<'a>(state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
    Box::pin(ready(setup_actor(state, headers)))
}

/// The [`Actor::Setup`] check on its own, for authenticators that handle other schemes first.
pub fn setup_actor(state: &AppState, headers: &HeaderMap) -> Result<Actor> {
    let Some(token) = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Setup "))
    else {
        return Ok(Actor::Anonymous);
    };
    match &state.config().setup_token {
        Some(expected) if state.mode() == Mode::Setup && expected.expose() == token => {
            Ok(Actor::Setup)
        }
        Some(_) | None => Err(Error::Unauthorized),
    }
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderMap;
    use axum::http::header::AUTHORIZATION;

    use super::setup_authenticator;
    use crate::config::Secret;
    use crate::{Actor, AppState, Config, Error, Mode};

    fn state(token: Option<&str>) -> AppState {
        let config = Config {
            setup_token: token.map(Secret::new),
            ..Config::default()
        };
        AppState::new(config, Vec::new(), setup_authenticator).unwrap()
    }

    fn headers(authorization: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, authorization.parse().unwrap());
        headers
    }

    #[tokio::test]
    async fn setup_token_makes_a_setup_actor_only_in_setup_mode() {
        let state = state(Some("s3cret"));
        let good = headers("Setup s3cret");
        assert_eq!(
            setup_authenticator(&state, &good).await.unwrap(),
            Actor::Setup
        );
        assert!(matches!(
            setup_authenticator(&state, &headers("Setup wrong")).await,
            Err(Error::Unauthorized)
        ));
        state.set_mode(Mode::Ready);
        assert!(matches!(
            setup_authenticator(&state, &good).await,
            Err(Error::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn other_credentials_are_anonymous_here() {
        let state = state(Some("s3cret"));
        for value in ["Bearer omz_abc", "Basic eA=="] {
            assert_eq!(
                setup_authenticator(&state, &headers(value)).await.unwrap(),
                Actor::Anonymous
            );
        }
        assert_eq!(
            setup_authenticator(&state, &HeaderMap::new())
                .await
                .unwrap(),
            Actor::Anonymous
        );
    }

    #[tokio::test]
    async fn no_configured_token_rejects_setup_credentials() {
        let state = state(None);
        assert!(matches!(
            setup_authenticator(&state, &headers("Setup anything")).await,
            Err(Error::Unauthorized)
        ));
    }
}
