use std::convert::Infallible;
use std::future::{Future, ready};
use std::pin::Pin;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use serde::Serialize;
use uuid::Uuid;

use crate::{AppState, Error, Result};

/// The realm role that holds every permission.
pub const ADMIN: &str = "admin";

/// Who is making a request.
/// The auth middleware puts one in the request extensions, and handlers take it as an extractor.
/// The extractor yields [`Actor::Anonymous`] when the middleware found no credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Actor {
    Anonymous,
    User {
        id: Uuid,
        email: String,
        roles: Vec<String>,
    },
    ApiKey {
        key_id: Uuid,
        owner: Uuid,
        scopes: Vec<String>,
    },
    /// The holder of the setup token, before setup completes.
    Setup,
    /// Root on the server machine, with the local admin token over loopback; holds every permission.
    LocalRoot,
}

impl Actor {
    /// Stable name of the variant, as stored in the audit log.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Anonymous => "anonymous",
            Self::User { .. } => "user",
            Self::ApiKey { .. } => "api_key",
            Self::Setup => "setup",
            Self::LocalRoot => "local_root",
        }
    }

    /// The person behind the request: the user, or the owner of the API key.
    pub fn person(&self) -> Option<Uuid> {
        match self {
            Self::User { id, .. } => Some(*id),
            Self::ApiKey { owner, .. } => Some(*owner),
            Self::Anonymous | Self::Setup | Self::LocalRoot => None,
        }
    }

    /// Whether the actor holds `permission`, a realm role or a `<module>:<read|write|admin>` role.
    /// Admins hold every permission; an API key holds only its scopes.
    pub fn can(&self, permission: &str) -> bool {
        let granted = match self {
            Self::User { roles, .. } => roles,
            Self::ApiKey { scopes, .. } => scopes,
            Self::Anonymous | Self::Setup => return false,
            Self::LocalRoot => return true,
        };
        granted.iter().any(|g| g == ADMIN || g == permission)
    }

    /// `Ok` when [`Actor::can`] holds; `Unauthorized` for anonymous callers, `Forbidden` for the rest.
    pub fn require(&self, permission: &str) -> Result<()> {
        if self.can(permission) {
            Ok(())
        } else if *self == Self::Anonymous {
            Err(Error::Unauthorized)
        } else {
            Err(Error::Forbidden {
                permission: permission.to_owned(),
            })
        }
    }
}

/// A person's email and group paths, for audiences that name people or groups.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Membership {
    pub email: String,
    /// Full group paths such as `/teams/platform`.
    pub groups: Vec<String>,
}

pub type MembershipFuture<'a> = Pin<Box<dyn Future<Output = Result<Membership>> + Send + 'a>>;

/// Finds the [`Membership`] of a person by id. The server installs one with [`AppState::set_membership`].
pub type MembershipLookup = for<'a> fn(&'a AppState, Uuid) -> MembershipFuture<'a>;

impl<S: Send + Sync> FromRequestParts<S> for Actor {
    type Rejection = Infallible;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        let actor = parts.extensions.get::<Self>().cloned();
        ready(Ok(actor.unwrap_or(Self::Anonymous)))
    }
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use axum::routing::get;
    use tower::ServiceExt;
    use uuid::Uuid;

    use super::Actor;
    use crate::Error;

    fn user(roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: roles.iter().map(|r| (*r).to_owned()).collect(),
        }
    }

    fn key(scopes: &[&str]) -> Actor {
        Actor::ApiKey {
            key_id: Uuid::nil(),
            owner: Uuid::max(),
            scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn permissions_come_from_roles_scopes_or_admin() {
        let cases = [
            (user(&["people:read"]), "people:read", true),
            (user(&["people:read"]), "people:write", false),
            (user(&["admin"]), "chat:admin", true),
            (key(&["chat:read"]), "chat:read", true),
            (key(&["chat:read"]), "chat:write", false),
            (key(&["admin"]), "docs:write", true),
            (Actor::Anonymous, "people:read", false),
            (Actor::Setup, "people:read", false),
            (Actor::LocalRoot, "people:read", true),
            (Actor::LocalRoot, "admin", true),
        ];
        for (actor, permission, expected) in cases {
            assert_eq!(actor.can(permission), expected, "{actor:?} {permission}");
        }
    }

    #[test]
    fn require_tells_anonymous_from_forbidden() {
        assert!(user(&["people:read"]).require("people:read").is_ok());
        assert!(matches!(
            Actor::Anonymous.require("people:read"),
            Err(Error::Unauthorized)
        ));
        assert!(matches!(
            key(&[]).require("people:read"),
            Err(Error::Forbidden { permission }) if permission == "people:read"
        ));
        assert!(matches!(
            Actor::Setup.require("people:read"),
            Err(Error::Forbidden { .. })
        ));
    }

    #[test]
    fn person_is_the_user_or_the_key_owner() {
        assert_eq!(user(&[]).person(), Some(Uuid::nil()));
        assert_eq!(key(&[]).person(), Some(Uuid::max()));
        assert_eq!(Actor::Setup.person(), None);
        assert_eq!(Actor::Anonymous.person(), None);
        assert_eq!(Actor::LocalRoot.person(), None);
    }

    #[test]
    fn kinds_are_distinct_snake_case_names() {
        let kinds = [
            Actor::Anonymous.kind(),
            user(&[]).kind(),
            key(&[]).kind(),
            Actor::Setup.kind(),
            Actor::LocalRoot.kind(),
        ];
        assert_eq!(
            kinds,
            ["anonymous", "user", "api_key", "setup", "local_root"]
        );
    }

    async fn whoami(actor: Option<Actor>) -> String {
        let app = Router::new().route("/", get(|actor: Actor| async move { actor.kind() }));
        let mut request = Request::new(Body::empty());
        if let Some(actor) = actor {
            request.extensions_mut().insert(actor);
        }
        let response = app.oneshot(request).await.unwrap();
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        String::from_utf8(body.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn extractor_reads_the_actor_from_extensions() {
        assert_eq!(whoami(Some(key(&[]))).await, "api_key");
        assert_eq!(whoami(None).await, "anonymous");
    }
}
