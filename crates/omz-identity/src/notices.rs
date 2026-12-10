//! Notifications the Access module sends.

use omz_core::{Actor, AppState};
use omz_notify::{Kind, Notification, name_of, send};
use uuid::Uuid;

use crate::auth::actor_roles;

/// "Ada gave you the editor role." for one role, "…the editor and viewer roles." for more.
fn role_message(by: &str, roles: &[String]) -> String {
    match roles {
        [] => format!("{by} changed your roles."),
        [one] => format!("{by} gave you the {one} role."),
        [rest @ .., last] => format!("{by} gave you the {} and {last} roles.", rest.join(", ")),
    }
}

/// Tells `person` about roles they were just given, unless they gave them to themselves.
pub(crate) async fn roles_granted(
    state: &AppState,
    actor: &Actor,
    person: Uuid,
    granted: &[String],
) {
    let roles = actor_roles(granted.to_vec());
    if roles.is_empty() || actor.person() == Some(person) {
        return;
    }
    let by = match actor.person() {
        Some(id) => name_of(state, id).await,
        None => "An admin".to_owned(),
    };
    let notification = Notification {
        actor: actor.person(),
        data: serde_json::json!({"roles": roles}),
        ..Notification::new(
            Kind::AccessRole,
            "You have a new role",
            role_message(&by, &roles),
            format!("/people/{person}"),
        )
    };
    send(state, person, notification).await;
}

#[cfg(test)]
mod tests {
    use omz_core::Actor;
    use serde_json::json;
    use uuid::Uuid;

    use super::{role_message, roles_granted};
    use crate::testing::{TempDb, state};

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    #[test]
    fn role_messages_list_every_role() {
        let cases = [
            (vec![], "Ada changed your roles."),
            (strings(&["editor"]), "Ada gave you the editor role."),
            (
                strings(&["editor", "viewer"]),
                "Ada gave you the editor and viewer roles.",
            ),
            (
                strings(&["a", "b", "c"]),
                "Ada gave you the a, b and c roles.",
            ),
        ];
        for (roles, expected) in cases {
            assert_eq!(role_message("Ada", &roles), expected);
        }
    }

    #[tokio::test]
    async fn people_hear_about_roles_others_gave_them() {
        let Some(db) = TempDb::create().await else {
            return;
        };
        let state = state(omz_core::Config::default(), &db).await;
        let (ada, mara) = (Uuid::now_v7(), Uuid::now_v7());
        let admin = Actor::User {
            id: ada,
            email: "ada@example.com".into(),
            roles: vec!["admin".into()],
        };
        let pool = state.db().unwrap().pool().clone();
        sqlx::query("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO omz.people VALUES ($1, 'ada@example.com', 'Ada')")
            .bind(ada)
            .execute(&pool)
            .await
            .unwrap();
        roles_granted(&state, &admin, mara, &strings(&["default-roles-omz"])).await;
        roles_granted(&state, &admin, ada, &strings(&["editor"])).await;
        roles_granted(
            &state,
            &admin,
            mara,
            &strings(&["editor", "default-roles-omz"]),
        )
        .await;
        roles_granted(&state, &Actor::Setup, mara, &strings(&["viewer"])).await;
        let rows: Vec<(Uuid, String, String, String, serde_json::Value)> = sqlx::query_as(
            "SELECT person_id, kind, body, url, data FROM omz.notify_inbox ORDER BY id",
        )
        .fetch_all(state.db().unwrap().pool())
        .await
        .unwrap();
        let url = format!("/people/{mara}");
        assert_eq!(
            rows,
            [
                (
                    mara,
                    "access.role".to_owned(),
                    "Ada gave you the editor role.".to_owned(),
                    url.clone(),
                    json!({"roles": ["editor"]})
                ),
                (
                    mara,
                    "access.role".to_owned(),
                    "An admin gave you the viewer role.".to_owned(),
                    url,
                    json!({"roles": ["viewer"]})
                ),
            ]
        );
        let actors: Vec<Option<Uuid>> =
            sqlx::query_scalar("SELECT actor_id FROM omz.notify_inbox ORDER BY id")
                .fetch_all(state.db().unwrap().pool())
                .await
                .unwrap();
        assert_eq!(actors, [Some(ada), None]);
        drop(state);
        db.drop().await;
    }
}
