use std::collections::BTreeMap;

use omz_core::{AppState, Error, PersonRef, Result};
use omz_identity::kc::{Enabled, Keycloak, NewUser, PasswordKind as KeycloakPasswordKind};
use sqlx::Acquire;
use tracing::warn;
use uuid::Uuid;

use crate::model::{NewPerson, PasswordKind};
use crate::store::{self, ProfileInsert};
use crate::validation::validate_new_person;
use crate::{emails, groups};

/// Creates the account, directory profile, and bundled service accounts.
pub async fn create_person(state: &AppState, new: &NewPerson) -> Result<PersonRef> {
    let new = validate_new_person(new.clone())?;
    let department_id = validate_memberships(state, &new).await?;
    if emails::owner(&mut *state.db()?.pool().acquire().await?, &new.email)
        .await?
        .is_some()
    {
        return Err(emails::taken(&new.email));
    }
    let id = create_identity_user(state, &new, department_id).await?;
    persist_profile(state, id, &new, department_id).await?;
    let role = chat_role(&new.roles);
    let person = PersonRef {
        id,
        email: new.email,
        name: new.name,
    };
    let (chat_result, vault_result) = provision_services(state, &person, role).await;
    if provisioning_failed(id, chat_result, vault_result) {
        let mut tx = state.db()?.pool().begin().await?;
        store::provisioning_status(&mut tx, id, "provisioning").await?;
        tx.commit().await?;
    }
    Ok(person)
}

async fn validate_memberships(state: &AppState, person: &NewPerson) -> Result<Option<Uuid>> {
    let department_id = match person.department.as_deref() {
        Some(name) => Some(groups::department_id(state, name).await?),
        None => None,
    };
    if let Some(manager_id) = person.manager_id {
        let manager = store::find_person(state.db()?.pool(), manager_id).await?;
        if !manager.active {
            return Err(Error::BadRequest {
                code: "inactive_manager",
                message: "manager must be active".to_owned(),
            });
        }
    }
    groups::validate_team_ids(state, &person.team_ids).await?;
    Ok(department_id)
}

async fn create_identity_user(
    state: &AppState,
    person: &NewPerson,
    department_id: Option<Uuid>,
) -> Result<Uuid> {
    let (first_name, last_name) = split_name(&person.name);
    let mut attributes = BTreeMap::new();
    if let Some(title) = person.title.as_ref() {
        attributes.insert("title".to_owned(), vec![title.clone()]);
    }
    let keycloak = Keycloak::new(state).await?;
    let id = keycloak
        .create_user(&NewUser {
            email: person.email.clone(),
            first_name,
            last_name,
            password: person.password.clone(),
            temporary_password: match person.password_kind {
                PasswordKind::Permanent => KeycloakPasswordKind::Permanent,
                PasswordKind::Temporary => KeycloakPasswordKind::Temporary,
            },
            enabled: Enabled::Yes,
            attributes,
        })
        .await?;
    if !person.roles.is_empty() {
        keycloak.grant_roles(id, &person.roles).await?;
    }
    if let Some(department_id) = department_id {
        keycloak.add_member(department_id, id).await?;
    }
    for team_id in &person.team_ids {
        keycloak.add_member(*team_id, id).await?;
    }
    Ok(id)
}

async fn persist_profile(
    state: &AppState,
    id: Uuid,
    person: &NewPerson,
    department_id: Option<Uuid>,
) -> Result<()> {
    let mut connection = state.db()?.pool().acquire().await?;
    let mut tx = connection.begin().await?;
    store::insert(
        &mut tx,
        ProfileInsert {
            id,
            email: &person.email,
            name: &person.name,
            title: person.title.as_deref(),
            department_id,
            manager_id: person.manager_id,
            joined: person.password.is_some(),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn provision_services(
    state: &AppState,
    person: &PersonRef,
    role: omz_chat::ChatRole,
) -> (Result<()>, Result<()>) {
    (
        omz_chat::provision(state, person, role).await,
        omz_vault::provision(state, person).await,
    )
}

fn provisioning_failed(person_id: Uuid, chat_result: Result<()>, vault_result: Result<()>) -> bool {
    let chat_failed = log_provisioning_result(person_id, "chat", chat_result);
    let vault_failed = log_provisioning_result(person_id, "vault", vault_result);
    chat_failed || vault_failed
}

fn log_provisioning_result(person_id: Uuid, service: &str, result: Result<()>) -> bool {
    match result {
        Ok(()) => false,
        Err(error) => {
            warn!(person_id = %person_id, service, error = ?error, "service account provisioning failed");
            true
        }
    }
}

/// Disables the identity account and its bundled service accounts.
pub async fn deactivate_person(state: &AppState, id: Uuid) -> Result<()> {
    let person = store::find_person(state.db()?.pool(), id).await?;
    Keycloak::new(state)
        .await?
        .set_enabled(id, Enabled::No)
        .await?;
    deactivate_profile(state, id).await?;
    let (chat_result, vault_result) = deactivate_services(state, &person.reference()).await;
    log_deactivation_result(id, "chat", chat_result);
    log_deactivation_result(id, "vault", vault_result);
    Ok(())
}

async fn deactivate_profile(state: &AppState, id: Uuid) -> Result<()> {
    let mut tx = state.db()?.pool().begin().await?;
    store::deactivate(&mut tx, id).await?;
    tx.commit().await?;
    Ok(())
}

async fn deactivate_services(state: &AppState, person: &PersonRef) -> (Result<()>, Result<()>) {
    (
        omz_chat::deactivate(state, person).await,
        omz_vault::deactivate(state, person).await,
    )
}

fn log_deactivation_result(person_id: Uuid, service: &str, result: Result<()>) -> bool {
    match result {
        Ok(()) => false,
        Err(error) => {
            warn!(person_id = %person_id, service, error = ?error, "service account deactivation failed");
            true
        }
    }
}

fn split_name(name: &str) -> (String, String) {
    match name.split_once(' ') {
        Some((first, last)) => (first.to_owned(), last.trim().to_owned()),
        None => (name.to_owned(), String::new()),
    }
}

fn chat_role(roles: &[String]) -> omz_chat::ChatRole {
    if roles.iter().any(|role| role == "owner") {
        omz_chat::ChatRole::Owner
    } else if roles.iter().any(|role| role == "admin") {
        omz_chat::ChatRole::Admin
    } else if roles.iter().any(|role| role == "guest") {
        omz_chat::ChatRole::Guest
    } else {
        omz_chat::ChatRole::Member
    }
}

#[cfg(test)]
mod tests {
    use omz_core::auth::setup_authenticator;
    use omz_core::config::Config;
    use omz_core::{AppState, Error, PersonRef};
    use uuid::Uuid;

    use super::{
        chat_role, deactivate_services, log_deactivation_result, provision_services,
        provisioning_failed, split_name,
    };

    fn test_person() -> PersonRef {
        PersonRef {
            id: Uuid::now_v7(),
            email: "person@example.org".to_owned(),
            name: "Test Person".to_owned(),
        }
    }

    fn unconfigured_state() -> AppState {
        AppState::new(Config::default(), Vec::new(), setup_authenticator).expect("test app state")
    }

    #[test]
    fn split_name_uses_only_the_first_space() {
        assert_eq!(
            split_name("Ada Lovelace Byron"),
            ("Ada".into(), "Lovelace Byron".into())
        );
        assert_eq!(split_name("Ada"), ("Ada".into(), String::new()));
    }

    #[test]
    fn chat_role_uses_the_highest_matching_role() {
        assert_eq!(chat_role(&[]), omz_chat::ChatRole::Member);
        assert_eq!(chat_role(&["guest".to_owned()]), omz_chat::ChatRole::Guest);
        assert_eq!(chat_role(&["admin".to_owned()]), omz_chat::ChatRole::Admin);
        assert_eq!(chat_role(&["owner".to_owned()]), omz_chat::ChatRole::Owner);
        assert_eq!(
            chat_role(&["guest".to_owned(), "owner".to_owned()]),
            omz_chat::ChatRole::Owner
        );
    }

    #[tokio::test]
    async fn provisioning_tracks_each_optional_service_failure() {
        let state = unconfigured_state();
        let person = test_person();
        let (chat, vault) = provision_services(&state, &person, omz_chat::ChatRole::Member).await;
        assert!(chat.is_err());
        assert!(vault.is_err());
        assert!(provisioning_failed(person.id, chat, vault));
        assert!(!provisioning_failed(person.id, Ok(()), Ok(())));
        assert!(provisioning_failed(
            person.id,
            Err(Error::BadRequest {
                code: "chat_failed",
                message: "chat failed".to_owned(),
            }),
            Ok(())
        ));
        assert!(provisioning_failed(
            person.id,
            Ok(()),
            Err(Error::BadRequest {
                code: "vault_failed",
                message: "vault failed".to_owned(),
            })
        ));
    }

    #[tokio::test]
    async fn deactivation_calls_both_optional_services_and_reports_failures() {
        let state = unconfigured_state();
        let person = test_person();
        let (chat, vault) = deactivate_services(&state, &person).await;
        assert!(chat.is_err());
        assert!(vault.is_err());
        assert!(log_deactivation_result(person.id, "chat", chat));
        assert!(log_deactivation_result(person.id, "vault", vault));
        assert!(!log_deactivation_result(person.id, "chat", Ok(())));
    }
}
