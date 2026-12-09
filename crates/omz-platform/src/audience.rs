use omz_core::Actor;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Who something reaches: everyone signed in, listed people (emails), realm roles or groups.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Audience {
    #[serde(default)]
    pub everyone: bool,
    /// Emails, compared ignoring case.
    #[serde(default)]
    pub people: Vec<String>,
    /// Realm roles or API key scopes, compared ignoring case.
    #[serde(default)]
    pub roles: Vec<String>,
    /// Group names; a request carries no groups, so only clients that know them match on these.
    #[serde(default)]
    pub groups: Vec<String>,
}

fn listed(list: &[String], name: &str) -> bool {
    list.iter()
        .any(|item| item.trim().eq_ignore_ascii_case(name.trim()))
}

impl Audience {
    /// Whether the audience reaches `actor`. Admins get no special case here.
    pub(crate) fn reaches(&self, actor: &Actor) -> bool {
        let (email, roles) = match actor {
            Actor::User { email, roles, .. } => (Some(email.as_str()), roles),
            Actor::ApiKey { scopes, .. } => (None, scopes),
            Actor::Anonymous | Actor::Setup => return false,
        };
        self.everyone
            || email.is_some_and(|email| listed(&self.people, email))
            || roles.iter().any(|role| listed(&self.roles, role))
    }
}

#[cfg(test)]
mod tests {
    use omz_core::Actor;
    use uuid::Uuid;

    use super::Audience;

    fn user(email: &str, roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: email.into(),
            roles: roles.iter().map(|r| (*r).to_owned()).collect(),
        }
    }

    fn key(scopes: &[&str]) -> Actor {
        Actor::ApiKey {
            key_id: Uuid::nil(),
            owner: Uuid::nil(),
            scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn audiences_reach_people_roles_or_everyone() {
        let listed = Audience {
            people: vec![" Ann@Example.com ".into()],
            roles: vec!["Builders".into()],
            groups: vec!["ops".into()],
            ..Audience::default()
        };
        let everyone = Audience {
            everyone: true,
            ..Audience::default()
        };
        let cases = [
            (&listed, user("ann@example.com", &[]), true),
            (&listed, user("bob@example.com", &["builders"]), true),
            (&listed, user("bob@example.com", &["admin"]), false),
            (&listed, key(&["builders"]), true),
            (&listed, key(&["ops"]), false),
            (&everyone, user("bob@example.com", &[]), true),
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
            assert_eq!(audience.reaches(&actor), reached, "{audience:?} {actor:?}");
        }
    }
}
