use std::collections::BTreeMap;

use omz_core::{AppState, Error, PersonRef, Result};
use omz_identity::kc::{Enabled, Keycloak, NewUser, PasswordKind as KeycloakPasswordKind};
use sqlx::Acquire;
use tracing::warn;
use uuid::Uuid;

use crate::groups;
use crate::model::{NewPerson, PasswordKind};
use crate::store::{self, ProfileInsert};
use crate::validation::validate_new_person;

/// Creates the account, directory profile, and bundled service accounts.
pub async fn create_person(state: &AppState, new: &NewPerson) -> Result<PersonRef> {
    let new = validate_new_person(new.clone())?;
    let department_id = validate_memberships(state, &new).await?;
    let id = create_identity_user(state, &new, department_id).await?;
    persist_profile(state, id, &new, department_id).await?;
    let role = chat_role(&new.roles);
    let person = PersonRef {
        id,
        email: new.email,
        name: new.name,
    };
    if provision_services(state, &person, role).await {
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
) -> bool {
    let chat_failed = provision_chat(state, person, role).await;
    let vault_failed = provision_vault(state, person).await;
    chat_failed || vault_failed
}

async fn provision_chat(state: &AppState, person: &PersonRef, role: omz_chat::ChatRole) -> bool {
    match omz_chat::provision(state, person, role).await {
        Ok(()) => false,
        Err(error) => {
            warn!(person_id = %person.id, error = ?error, "chat account provisioning failed");
            true
        }
    }
}

async fn provision_vault(state: &AppState, person: &PersonRef) -> bool {
    match omz_vault::provision(state, person).await {
        Ok(()) => false,
        Err(error) => {
            warn!(person_id = %person.id, error = ?error, "password vault provisioning failed");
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
    deactivate_services(state, &person.reference()).await;
    Ok(())
}

async fn deactivate_profile(state: &AppState, id: Uuid) -> Result<()> {
    let mut tx = state.db()?.pool().begin().await?;
    store::deactivate(&mut tx, id).await?;
    tx.commit().await?;
    Ok(())
}

async fn deactivate_services(state: &AppState, person: &PersonRef) {
    deactivate_chat(state, person).await;
    deactivate_vault(state, person).await;
}

async fn deactivate_chat(state: &AppState, person: &PersonRef) {
    if let Err(error) = omz_chat::deactivate(state, person).await {
        warn!(person_id = %person.id, error = ?error, "chat account deactivation failed");
    }
}

async fn deactivate_vault(state: &AppState, person: &PersonRef) {
    if let Err(error) = omz_vault::deactivate(state, person).await {
        warn!(person_id = %person.id, error = ?error, "password vault deactivation failed");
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
