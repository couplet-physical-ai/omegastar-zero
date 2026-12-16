use omz_core::actor::Membership;
use omz_core::{Actor, AppState};
use serde::{Deserialize, Serialize};
use tracing::warn;
use utoipa::ToSchema;

/// Who something reaches: everyone signed in, listed people (emails), realm roles or groups.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Audience {
    #[serde(default)]
    pub everyone: bool,
    /// Emails, compared ignoring case. An API key matches as its owner.
    #[serde(default)]
    pub people: Vec<String>,
    /// Realm roles or API key scopes, compared ignoring case.
    #[serde(default)]
    pub roles: Vec<String>,
    /// Group names or full paths such as `/teams/platform`, compared ignoring case.
    /// An API key matches as its owner.
    #[serde(default)]
    pub groups: Vec<String>,
}

/// What audiences compare a signed-in caller against.
#[derive(Debug, Default)]
pub(crate) struct Viewer {
    email: Option<String>,
    roles: Vec<String>,
    groups: Vec<String>,
}

fn listed(list: &[String], name: &str) -> bool {
    list.iter()
        .any(|item| item.trim().eq_ignore_ascii_case(name.trim()))
}

/// Whether `path`, such as `/teams/platform`, is named by `entry` as a path or by its last part.
fn names_group(entry: &str, path: &str) -> bool {
    let entry = entry.trim().trim_start_matches('/');
    let path = path.trim_start_matches('/');
    let name = path.rsplit('/').next().unwrap_or(path);
    entry.eq_ignore_ascii_case(path) || entry.eq_ignore_ascii_case(name)
}

impl Viewer {
    /// The caller as `audiences` see it, or `None` for anonymous and setup callers.
    /// The email of an API key's owner and anyone's groups are looked up only when an audience
    /// names people or groups that the request alone cannot answer.
    pub(crate) async fn of<'a>(
        state: &AppState,
        actor: &Actor,
        audiences: impl IntoIterator<Item = &'a Audience>,
    ) -> Option<Self> {
        let (email, roles) = match actor {
            Actor::User { email, roles, .. } => (Some(email.clone()), roles.clone()),
            Actor::ApiKey { scopes, .. } => (None, scopes.clone()),
            Actor::Anonymous | Actor::Setup | Actor::LocalRoot => return None,
        };
        let person = actor.person()?;
        let needed = audiences.into_iter().any(|a| {
            !a.everyone && (!a.groups.is_empty() || (email.is_none() && !a.people.is_empty()))
        });
        let found = if needed {
            state.membership(person).await.unwrap_or_else(|error| {
                warn!(%person, %error, "audience membership lookup failed");
                Membership::default()
            })
        } else {
            Membership::default()
        };
        let email = email.or(Some(found.email).filter(|e| !e.is_empty()));
        Some(Self {
            email,
            roles,
            groups: found.groups,
        })
    }
}

impl Audience {
    /// Whether the audience reaches `viewer`. Admins get no special case here.
    pub(crate) fn reaches(&self, viewer: Option<&Viewer>) -> bool {
        let Some(viewer) = viewer else {
            return false;
        };
        self.everyone
            || viewer
                .email
                .as_deref()
                .is_some_and(|email| listed(&self.people, email))
            || viewer.roles.iter().any(|role| listed(&self.roles, role))
            || viewer
                .groups
                .iter()
                .any(|path| self.groups.iter().any(|entry| names_group(entry, path)))
    }
}

#[cfg(test)]
mod tests {
    use std::future::ready;

    use omz_core::actor::{Membership, MembershipFuture};
    use omz_core::auth::setup_authenticator;
    use omz_core::{Actor, AppState, Config, Error};
    use uuid::Uuid;

    use super::{Audience, Viewer};

    const OWNER: Uuid = Uuid::from_u128(9);

    fn user(email: &str, roles: &[&str]) -> Actor {
        Actor::User {
            id: OWNER,
            email: email.into(),
            roles: roles.iter().map(|r| (*r).to_owned()).collect(),
        }
    }

    fn key(scopes: &[&str]) -> Actor {
        Actor::ApiKey {
            key_id: Uuid::nil(),
            owner: OWNER,
            scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    /// [`OWNER`] is ann@example.com in Platform and Engineering; nobody else is found.
    fn directory(_state: &AppState, person: Uuid) -> MembershipFuture<'_> {
        Box::pin(ready(if person == OWNER {
            Ok(Membership {
                email: "ann@example.com".into(),
                groups: vec!["/teams/Platform".into(), "/departments/Engineering".into()],
            })
        } else {
            Err(Error::NotFound { what: "user" })
        }))
    }

    fn state() -> AppState {
        let state = AppState::new(Config::default(), Vec::new(), setup_authenticator).unwrap();
        state.set_membership(directory).unwrap();
        state
    }

    async fn reaches(state: &AppState, audience: &Audience, actor: &Actor) -> bool {
        let viewer = Viewer::of(state, actor, [audience]).await;
        audience.reaches(viewer.as_ref())
    }

    fn people(emails: &[&str]) -> Audience {
        Audience {
            people: emails.iter().map(|e| (*e).to_owned()).collect(),
            ..Audience::default()
        }
    }

    fn groups(names: &[&str]) -> Audience {
        Audience {
            groups: names.iter().map(|g| (*g).to_owned()).collect(),
            ..Audience::default()
        }
    }

    #[tokio::test]
    async fn audiences_reach_people_roles_or_everyone() {
        let state = state();
        let listed = Audience {
            people: vec![" Bob@Example.com ".into()],
            roles: vec!["Builders".into()],
            groups: vec!["ops".into()],
            ..Audience::default()
        };
        let everyone = Audience {
            everyone: true,
            ..Audience::default()
        };
        let cases = [
            (&listed, user("bob@example.com", &[]), true),
            (&listed, user("cy@example.com", &["builders"]), true),
            (&listed, user("cy@example.com", &["admin"]), false),
            (&listed, key(&["builders"]), true),
            (&listed, key(&["ops"]), false),
            (&everyone, user("cy@example.com", &[]), true),
            (&everyone, key(&[]), true),
            (&everyone, Actor::Anonymous, false),
            (&everyone, Actor::Setup, false),
            (
                &Audience::default(),
                user("ann@example.com", &["admin"]),
                false,
            ),
        ];
        for (audience, actor, reached) in cases {
            assert_eq!(
                reaches(&state, audience, &actor).await,
                reached,
                "{audience:?} {actor:?}"
            );
        }
    }

    #[tokio::test]
    async fn groups_match_by_name_or_path_for_users_and_their_keys() {
        let state = state();
        let cases = [
            (groups(&["engineering"]), true),
            (groups(&[" /Teams/Platform "]), true),
            (groups(&["teams/platform"]), true),
            (groups(&["teams"]), false),
            (groups(&["/departments"]), false),
            (groups(&["mobile"]), false),
        ];
        for (audience, reached) in cases {
            for actor in [user("ann@example.com", &[]), key(&[])] {
                assert_eq!(
                    reaches(&state, &audience, &actor).await,
                    reached,
                    "{audience:?} {actor:?}"
                );
            }
        }
        let stranger = Actor::User {
            id: Uuid::nil(),
            email: "cy@example.com".into(),
            roles: Vec::new(),
        };
        assert!(!reaches(&state, &groups(&["engineering"]), &stranger).await);
    }

    #[tokio::test]
    async fn an_api_key_matches_the_email_of_its_owner() {
        let state = state();
        assert!(reaches(&state, &people(&["ANN@example.com"]), &key(&[])).await);
        assert!(!reaches(&state, &people(&["bob@example.com"]), &key(&[])).await);
        assert!(
            !reaches(
                &state,
                &people(&["ann@example.com"]),
                &user("bob@example.com", &[])
            )
            .await,
            "a session matches on its own email"
        );
        let unknown_owner = Actor::ApiKey {
            key_id: Uuid::nil(),
            owner: Uuid::nil(),
            scopes: Vec::new(),
        };
        assert!(!reaches(&state, &people(&[""]), &unknown_owner).await);
    }

    #[tokio::test]
    async fn the_directory_is_asked_only_when_an_audience_needs_it() {
        let empty = AppState::new(Config::default(), Vec::new(), setup_authenticator).unwrap();
        let state = state();
        let ann = user("ann@example.com", &[]);
        let needs_nothing = [people(&["ann@example.com"]), Audience::default()];
        for audience in &needs_nothing {
            let with = Viewer::of(&state, &ann, [audience]).await.unwrap();
            assert_eq!(with.groups, Vec::<String>::new(), "{audience:?}");
        }
        let everyone_with_groups = Audience {
            everyone: true,
            ..groups(&["ops"])
        };
        let skipped = Viewer::of(&state, &key(&[]), [&everyone_with_groups])
            .await
            .unwrap();
        assert_eq!(skipped.email, None);
        assert_eq!(skipped.groups, Vec::<String>::new());
        let asked = Viewer::of(&state, &key(&[]), [&people(&["x@example.com"])])
            .await
            .unwrap();
        assert_eq!(asked.email.as_deref(), Some("ann@example.com"));
        let none_installed = Viewer::of(&empty, &key(&[]), [&groups(&["ops"])])
            .await
            .unwrap();
        assert_eq!(none_installed.email, None);
    }
}
