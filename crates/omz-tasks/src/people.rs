//! People in the engine. Every active OMZ person has an engine user of the same name and email, made
//! ahead of time by the sync each tick or on the person's first call, and a member of the workspace.
//! People who leave are deactivated there; the engine keeps their tasks and comments.

use std::collections::{HashMap, HashSet};

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};
use tracing::debug;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::bridge::Bridge;
use crate::kaneo::{Call, engine_error};
use crate::model::{Directory, text};

/// A person as People lists them.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
struct Person {
    id: Uuid,
    email: String,
    name: String,
    active: bool,
}

/// A person's engine user as last synced.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
struct Known {
    person_id: Uuid,
    user_id: String,
    email: String,
    name: String,
    active: bool,
}

/// What one people sync changed in the engine.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Synced {
    created: u32,
    updated: u32,
    deactivated: u32,
    reactivated: u32,
    /// People the engine refused; the next sync tries them again.
    failed: u32,
}

/// What [`sync`] does for one person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Create,
    Update { reactivate: bool },
    Deactivate,
    Reactivate,
}

/// The steps that bring `known` in line with `person`: none when they already match.
fn steps(person: Option<&Person>, known: Option<&Known>) -> Vec<Step> {
    match (person, known) {
        (Some(person), None) if person.active => vec![Step::Create],
        (Some(person), Some(known)) => {
            let mut steps = Vec::new();
            let renamed = person.email != known.email || person.name != known.name;
            if person.active && renamed {
                steps.push(Step::Update {
                    reactivate: !known.active,
                });
            } else if person.active && !known.active {
                steps.push(Step::Reactivate);
            }
            if !person.active && known.active {
                steps.push(Step::Deactivate);
            }
            steps
        }
        (None, Some(known)) if known.active => vec![Step::Deactivate],
        _ => Vec::new(),
    }
}

/// Brings the engine's users in line with People.
pub(crate) async fn sync(state: &AppState, bridge: &Bridge) -> Result<Synced> {
    let pool = state.db()?.pool();
    let people: Vec<Person> = sqlx::query_as("SELECT id, email, name, active FROM omz.people")
        .fetch_all(pool)
        .await?;
    let known: HashMap<Uuid, Known> = known(pool)
        .await?
        .into_iter()
        .map(|known| (known.person_id, known))
        .collect();
    let listed: HashSet<Uuid> = people.iter().map(|person| person.id).collect();
    let mut synced = Synced::default();
    let gone = known
        .values()
        .filter(|known| !listed.contains(&known.person_id));
    let work: Vec<(Option<&Person>, Option<&Known>)> = people
        .iter()
        .map(|person| (Some(person), known.get(&person.id)))
        .chain(gone.map(|known| (None, Some(known))))
        .collect();
    for (person, known) in work {
        for step in steps(person, known) {
            match apply(state, bridge, step, person, known).await {
                Ok(()) => count(&mut synced, step),
                Err(error) => {
                    debug!(%error, "the task engine did not take a people change");
                    synced.failed += 1;
                }
            }
        }
    }
    Ok(synced)
}

fn count(synced: &mut Synced, step: Step) {
    match step {
        Step::Create => synced.created += 1,
        Step::Update { .. } => synced.updated += 1,
        Step::Deactivate => synced.deactivated += 1,
        Step::Reactivate => synced.reactivated += 1,
    }
}

async fn apply(
    state: &AppState,
    bridge: &Bridge,
    step: Step,
    person: Option<&Person>,
    known: Option<&Known>,
) -> Result<()> {
    let pool = state.db()?.pool();
    match (step, person, known) {
        (Step::Create, Some(person), _) => create(state, bridge, person).await.map(drop),
        (Step::Update { reactivate }, Some(person), Some(known)) => {
            bridge
                .admin(
                    state,
                    &Call::patch(
                        &["admin", "users", &known.user_id],
                        json!({"name": person.name, "email": person.email}),
                    )
                    .what("engine user"),
                )
                .await?;
            if reactivate {
                set_active(state, bridge, &known.user_id, Activation::Reactivate).await?;
            }
            remember(pool, person, &known.user_id).await
        }
        (Step::Reactivate, Some(person), Some(known)) => {
            set_active(state, bridge, &known.user_id, Activation::Reactivate).await?;
            remember(pool, person, &known.user_id).await
        }
        (Step::Deactivate, _, Some(known)) => {
            set_active(state, bridge, &known.user_id, Activation::Deactivate).await?;
            sqlx::query(
                "UPDATE omz.tasks_people SET active = false, synced_at = now() WHERE person_id = $1",
            )
            .bind(known.person_id)
            .execute(pool)
            .await?;
            Ok(())
        }
        _ => Ok(()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Activation {
    Reactivate,
    Deactivate,
}

async fn set_active(state: &AppState, bridge: &Bridge, user: &str, to: Activation) -> Result<()> {
    let verb = match to {
        Activation::Reactivate => "reactivate",
        Activation::Deactivate => "deactivate",
    };
    bridge
        .admin(
            state,
            &Call::post(&["admin", "users", user, verb], json!({})).what("engine user"),
        )
        .await
        .map(drop)
}

/// Makes the person's engine user, or finds the one with their email, and adds it to the workspace.
async fn create(state: &AppState, bridge: &Bridge, person: &Person) -> Result<String> {
    let made = bridge
        .admin(
            state,
            &Call::post(
                &["admin", "users"],
                json!({"name": person.name, "email": person.email, "role": "user"}),
            )
            .what("engine user"),
        )
        .await;
    let user = match made {
        Ok(made) => text(made.get("user").unwrap_or(&Value::Null), "id"),
        Err(Error::Conflict { .. }) => find(state, bridge, &person.email).await?,
        Err(error) => return Err(error),
    };
    if user.is_empty() {
        return Err(engine_error(format!(
            "the task engine made no user for {}",
            person.email
        )));
    }
    let joined = bridge
        .admin(
            state,
            &Call::post(
                &["admin", "workspaces", &bridge.workspace, "members"],
                json!({"userId": user, "role": "member"}),
            )
            .what("workspace"),
        )
        .await;
    match joined {
        Ok(_) | Err(Error::Conflict { .. }) => {}
        Err(error) => return Err(error),
    }
    remember(state.db()?.pool(), person, &user).await?;
    Ok(user)
}

/// The engine user with `email`, which the engine matches without regard to case.
async fn find(state: &AppState, bridge: &Bridge, email: &str) -> Result<String> {
    let found = bridge
        .admin(
            state,
            &Call::get(&["admin", "users"])
                .query("search", email)
                .query("limit", "20")
                .what("engine user"),
        )
        .await?;
    found
        .get("users")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|user| text(user, "email").eq_ignore_ascii_case(email))
        .map(|user| text(user, "id"))
        .ok_or(Error::NotFound {
            what: "engine user",
        })
}

async fn remember(pool: &PgPool, person: &Person, user: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.tasks_people (person_id, user_id, email, name, active) \
         VALUES ($1, $2, $3, $4, true) \
         ON CONFLICT (person_id) DO UPDATE SET user_id = excluded.user_id, email = excluded.email, \
         name = excluded.name, active = true, synced_at = now()",
    )
    .bind(person.id)
    .bind(user)
    .bind(&person.email)
    .bind(&person.name)
    .execute(pool)
    .await?;
    Ok(())
}

async fn known(pool: &PgPool) -> Result<Vec<Known>> {
    Ok(
        sqlx::query_as("SELECT person_id, user_id, email, name, active FROM omz.tasks_people")
            .fetch_all(pool)
            .await?,
    )
}

/// The engine user of `person`, made now when the sync has not made it yet.
/// A person People does not list is made from their account's email.
pub(crate) async fn ensure(state: &AppState, bridge: &Bridge, person: Uuid) -> Result<String> {
    let pool = state.db()?.pool();
    let user: Option<String> =
        sqlx::query_scalar("SELECT user_id FROM omz.tasks_people WHERE person_id = $1 AND active")
            .bind(person)
            .fetch_optional(pool)
            .await?;
    if let Some(user) = user {
        return Ok(user);
    }
    let listed: Option<Person> =
        sqlx::query_as("SELECT id, email, name, active FROM omz.people WHERE id = $1")
            .bind(person)
            .fetch_optional(pool)
            .await?;
    let listed = match listed {
        Some(listed) if listed.active => listed,
        Some(_) => return Err(inactive()),
        None => {
            let membership = state.membership(person).await?;
            if membership.email.is_empty() {
                return Err(inactive());
            }
            Person {
                id: person,
                name: membership.email.clone(),
                email: membership.email,
                active: true,
            }
        }
    };
    let was: Option<Known> = known(pool)
        .await?
        .into_iter()
        .find(|known| known.person_id == person);
    if let Some(was) = was {
        set_active(state, bridge, &was.user_id, Activation::Reactivate).await?;
        remember(pool, &listed, &was.user_id).await?;
        return Ok(was.user_id);
    }
    create(state, bridge, &listed).await
}

pub(crate) fn is_inactive(error: &Error) -> bool {
    matches!(
        error,
        Error::Domain {
            code: "tasks_person_inactive",
            ..
        }
    )
}

fn inactive() -> Error {
    Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "tasks_person_inactive",
        message: "this person is not active, so they have no tasks account".to_owned(),
        hint: "An admin reactivates them in People.",
    }
}

/// A person's role in the engine workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Role {
    Member,
    /// For people with `tasks:admin`.
    Admin,
}

/// Makes the person a workspace admin in the engine while they have `tasks:admin`.
/// They become a member again when they lose it.
/// So the engine allows what OMZ allows, and records them as the actor.
pub(crate) async fn align_role(
    state: &AppState,
    bridge: &Bridge,
    person: Uuid,
    user: &str,
    role: Role,
) -> Result<()> {
    let admin = role == Role::Admin;
    let pool = state.db()?.pool();
    let was: Option<bool> =
        sqlx::query_scalar("SELECT admin FROM omz.tasks_people WHERE person_id = $1")
            .bind(person)
            .fetch_optional(pool)
            .await?;
    if was == Some(admin) {
        return Ok(());
    }
    let role = match role {
        Role::Admin => "admin",
        Role::Member => "member",
    };
    bridge
        .admin(
            state,
            &Call::put(
                &[
                    "admin",
                    "workspaces",
                    &bridge.workspace,
                    "members",
                    user,
                    "role",
                ],
                json!({"role": role}),
            )
            .what("workspace member"),
        )
        .await?;
    sqlx::query("UPDATE omz.tasks_people SET admin = $2 WHERE person_id = $1")
        .bind(person)
        .bind(admin)
        .execute(pool)
        .await?;
    Ok(())
}

/// Notes that the person's key is in the secrets.
pub(crate) async fn key_ready(state: &AppState, person: Uuid) -> Result<()> {
    sqlx::query("UPDATE omz.tasks_people SET key_ready = true WHERE person_id = $1")
        .bind(person)
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}

/// Who is who, for answers and mention rewrites.
pub(crate) async fn directory(state: &AppState) -> Result<Directory> {
    let pairs: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT person_id, user_id FROM omz.tasks_people")
            .fetch_all(state.db()?.pool())
            .await?;
    Ok(Directory::new(pairs))
}

/// How many people have an engine user, and how many of them a key.
pub(crate) async fn counts(state: &AppState) -> Result<(i64, i64)> {
    Ok(sqlx::query_as(
        "SELECT count(*) FILTER (WHERE active), count(*) FILTER (WHERE active AND key_ready) \
         FROM omz.tasks_people",
    )
    .fetch_one(state.db()?.pool())
    .await?)
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use omz_core::Error;

    use super::{Known, Person, Step, Synced, count, inactive, is_inactive, steps};

    const ADA: Uuid = Uuid::from_u128(0xada);

    #[test]
    fn only_the_inactive_refusal_reads_as_inactive() {
        assert!(is_inactive(&inactive()));
        assert!(!is_inactive(&Error::Unauthorized));
        assert!(!is_inactive(&Error::NotFound { what: "person" }));
    }

    #[expect(
        clippy::fn_params_excessive_bools,
        reason = "test rows read best with a plain flag"
    )]
    fn person(name: &str, active: bool) -> Person {
        Person {
            id: ADA,
            email: "ada@example.com".to_owned(),
            name: name.to_owned(),
            active,
        }
    }

    #[expect(
        clippy::fn_params_excessive_bools,
        reason = "test rows read best with a plain flag"
    )]
    fn known(name: &str, active: bool) -> Known {
        Known {
            person_id: ADA,
            user_id: "kAda".to_owned(),
            email: "ada@example.com".to_owned(),
            name: name.to_owned(),
            active,
        }
    }

    #[test]
    fn steps_follow_people() {
        let cases = [
            (Some(person("Ada", true)), None, vec![Step::Create]),
            (Some(person("Ada", false)), None, vec![]),
            (Some(person("Ada", true)), Some(known("Ada", true)), vec![]),
            (
                Some(person("Ada L", true)),
                Some(known("Ada", true)),
                vec![Step::Update { reactivate: false }],
            ),
            (
                Some(person("Ada L", true)),
                Some(known("Ada", false)),
                vec![Step::Update { reactivate: true }],
            ),
            (
                Some(person("Ada", true)),
                Some(known("Ada", false)),
                vec![Step::Reactivate],
            ),
            (
                Some(person("Ada L", false)),
                Some(known("Ada", true)),
                vec![Step::Deactivate],
            ),
            (
                Some(person("Ada", false)),
                Some(known("Ada", false)),
                vec![],
            ),
            (None, Some(known("Ada", true)), vec![Step::Deactivate]),
            (None, Some(known("Ada", false)), vec![]),
            (None, None, vec![]),
        ];
        for (person, known, expected) in cases {
            assert_eq!(
                steps(person.as_ref(), known.as_ref()),
                expected,
                "{person:?} {known:?}"
            );
        }
        let mut moved = person("Ada", true);
        moved.email = "ada@new.example".to_owned();
        assert_eq!(
            steps(Some(&moved), Some(&known("Ada", true))),
            [Step::Update { reactivate: false }]
        );
    }

    #[test]
    fn counts_add_up() {
        let mut synced = Synced::default();
        for step in [
            Step::Create,
            Step::Update { reactivate: true },
            Step::Deactivate,
            Step::Reactivate,
            Step::Reactivate,
        ] {
            count(&mut synced, step);
        }
        assert_eq!(
            synced,
            Synced {
                created: 1,
                updated: 1,
                deactivated: 1,
                reactivated: 2,
                failed: 0
            }
        );
    }
}
