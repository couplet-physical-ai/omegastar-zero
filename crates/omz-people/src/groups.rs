use omz_core::{AppState, Error, PersonRef, Result};
use omz_identity::kc::{KcGroup, Keycloak};
use uuid::Uuid;

use crate::model::{GroupSummary, Person};
use crate::store::{self, GroupMirror, GroupTable};

pub(crate) async fn groups(state: &AppState, table: GroupTable) -> Result<Vec<GroupSummary>> {
    let category = category(table);
    let kc = Keycloak::new(state).await?;
    let groups = kc.list_groups().await?;
    let mut conn = state.db()?.pool().acquire().await?;
    let mut result = Vec::new();
    for group in groups
        .into_iter()
        .filter(|group| in_category(group, category))
    {
        let metadata = store::group_metadata(&mut conn, table, group.id).await?;
        let (description, lead_id) = metadata.unwrap_or((None, None));
        result.push(GroupSummary {
            id: group.id,
            name: group.name,
            description,
            lead_id,
        });
    }
    result.sort_by_key(|group| group.name.to_lowercase());
    Ok(result)
}

pub(crate) async fn create(
    state: &AppState,
    table: GroupTable,
    name: &str,
    description: Option<&str>,
    lead_id: Option<Uuid>,
) -> Result<GroupSummary> {
    validate_lead(state, lead_id).await?;
    let kc = Keycloak::new(state).await?;
    let parent = namespace_root(&kc, table).await?;
    let id = kc.create_group(name, Some(parent)).await?;
    let mut tx = state.db()?.pool().begin().await?;
    store::upsert_group(
        &mut tx,
        table,
        GroupMirror {
            id,
            name,
            description,
            lead_id,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(GroupSummary {
        id,
        name: name.to_owned(),
        description: description.map(str::to_owned),
        lead_id,
    })
}

pub(crate) async fn update(
    state: &AppState,
    table: GroupTable,
    id: Uuid,
    description: Option<&str>,
    lead_id: Option<Uuid>,
) -> Result<GroupSummary> {
    let group = find_group(state, table, id).await?;
    validate_lead(state, lead_id).await?;
    let mut tx = state.db()?.pool().begin().await?;
    store::ensure_group(&mut tx, table, id, &group.name).await?;
    store::update_group_metadata(&mut tx, table, id, description, lead_id).await?;
    tx.commit().await?;
    Ok(GroupSummary {
        id,
        name: group.name,
        description: description.map(str::to_owned),
        lead_id,
    })
}

pub(crate) async fn delete(state: &AppState, table: GroupTable, id: Uuid) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    let group = group_by_id(&kc, table, id).await?;
    kc.delete_group(group.id).await?;
    let mut tx = state.db()?.pool().begin().await?;
    store::delete_group_mirror(&mut tx, table, id).await?;
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn add_team_member(
    state: &AppState,
    team_id: Uuid,
    person_id: Uuid,
) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    group_by_id(&kc, GroupTable::Team, team_id).await?;
    let person = person_ref(state, person_id).await?;
    kc.add_member(team_id, person.id).await
}

pub(crate) async fn remove_team_member(
    state: &AppState,
    team_id: Uuid,
    person_id: Uuid,
) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    group_by_id(&kc, GroupTable::Team, team_id).await?;
    person_ref(state, person_id).await?;
    kc.remove_member(team_id, person_id).await
}

pub(crate) async fn team_members(state: &AppState, team_id: Uuid) -> Result<Vec<Person>> {
    let kc = Keycloak::new(state).await?;
    group_by_id(&kc, GroupTable::Team, team_id).await?;
    let members = kc.group_members(team_id).await?;
    let mut result = Vec::new();
    for member in members {
        match store::find_person(state.db()?.pool(), member.id).await {
            Ok(person) if person.active => result.push(person),
            Ok(_) | Err(Error::NotFound { what: "person" }) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(result)
}

pub(crate) async fn validate_team_ids(state: &AppState, ids: &[Uuid]) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    for id in ids {
        group_by_id(&kc, GroupTable::Team, *id)
            .await
            .map_err(|error| {
                unknown(
                    error,
                    "unknown_team",
                    "team_ids",
                    "This team does not exist",
                )
            })?;
    }
    Ok(())
}

/// Checks that `id`, sent as `manager_id`, is an active person.
pub(crate) async fn active_manager(state: &AppState, id: Uuid) -> Result<()> {
    let manager = store::find_person(state.db()?.pool(), id)
        .await
        .map_err(|error| {
            unknown(
                error,
                "unknown_manager",
                "manager_id",
                "This person does not exist",
            )
        })?;
    if manager.active {
        Ok(())
    } else {
        Err(Error::field(
            "inactive_manager",
            "manager_id",
            "Choose an active person as manager",
        ))
    }
}

/// Turns a missing record named by a body field into a validation failure on that field.
fn unknown(error: Error, code: &'static str, field: &str, message: &str) -> Error {
    if matches!(error, Error::NotFound { .. }) {
        Error::field(code, field, message)
    } else {
        error
    }
}

pub(crate) async fn member_ids(state: &AppState, table: GroupTable, id: Uuid) -> Result<Vec<Uuid>> {
    let kc = Keycloak::new(state).await?;
    group_by_id(&kc, table, id).await?;
    Ok(kc
        .group_members(id)
        .await?
        .into_iter()
        .map(|member| member.id)
        .collect())
}

pub(crate) async fn department_id(state: &AppState, name: &str) -> Result<Uuid> {
    let kc = Keycloak::new(state).await?;
    let group = kc
        .list_groups()
        .await?
        .into_iter()
        .find(|group| group.name.eq_ignore_ascii_case(name) && in_category(group, "departments"))
        .ok_or_else(|| {
            Error::field(
                "unknown_department",
                "department",
                "This department does not exist",
            )
        })?;
    let mut tx = state.db()?.pool().begin().await?;
    store::ensure_group(&mut tx, GroupTable::Department, group.id, &group.name).await?;
    tx.commit().await?;
    Ok(group.id)
}

/// Checks that `id` is a department, for a person created with `department_id`.
pub(crate) async fn known_department(state: &AppState, id: Uuid) -> Result<Uuid> {
    let kc = Keycloak::new(state).await?;
    let group = group_by_id(&kc, GroupTable::Department, id)
        .await
        .map_err(|error| {
            unknown(
                error,
                "unknown_department",
                "department_id",
                "This department does not exist",
            )
        })?;
    let mut tx = state.db()?.pool().begin().await?;
    store::ensure_group(&mut tx, GroupTable::Department, group.id, &group.name).await?;
    tx.commit().await?;
    Ok(group.id)
}

pub(crate) async fn change_department(
    state: &AppState,
    person_id: Uuid,
    old_department: Option<Uuid>,
    new_department: Option<Uuid>,
) -> Result<()> {
    if old_department == new_department {
        return Ok(());
    }
    let kc = Keycloak::new(state).await?;
    if let Some(id) = old_department {
        group_by_id(&kc, GroupTable::Department, id).await?;
        kc.remove_member(id, person_id).await?;
    }
    if let Some(id) = new_department {
        let group = group_by_id(&kc, GroupTable::Department, id).await?;
        let mut tx = state.db()?.pool().begin().await?;
        store::ensure_group(&mut tx, GroupTable::Department, id, &group.name).await?;
        tx.commit().await?;
        kc.add_member(id, person_id).await?;
    }
    Ok(())
}

pub(crate) async fn sync_team_ids(state: &AppState, people: &mut [Person]) -> Result<()> {
    if people.is_empty() {
        return Ok(());
    }
    let kc = Keycloak::new(state).await?;
    for person in people {
        person.team_ids = kc
            .user_groups(person.id)
            .await?
            .into_iter()
            .filter(|group| in_category(group, "teams"))
            .map(|group| group.id)
            .collect();
    }
    Ok(())
}

async fn person_ref(state: &AppState, id: Uuid) -> Result<PersonRef> {
    Ok(store::find_person(state.db()?.pool(), id)
        .await?
        .reference())
}

async fn validate_lead(state: &AppState, lead_id: Option<Uuid>) -> Result<()> {
    if let Some(id) = lead_id {
        store::find_person(state.db()?.pool(), id)
            .await
            .map_err(|error| {
                unknown(
                    error,
                    "unknown_lead",
                    "lead_id",
                    "This person does not exist",
                )
            })?;
    }
    Ok(())
}

async fn namespace_root(kc: &Keycloak, table: GroupTable) -> Result<Uuid> {
    let category = category(table);
    if let Some(group) = kc
        .list_groups()
        .await?
        .into_iter()
        .find(|group| group.path == format!("/{category}"))
    {
        return Ok(group.id);
    }
    kc.create_group(category, None).await
}

async fn find_group(state: &AppState, table: GroupTable, id: Uuid) -> Result<KcGroup> {
    let kc = Keycloak::new(state).await?;
    group_by_id(&kc, table, id).await
}

async fn group_by_id(kc: &Keycloak, table: GroupTable, id: Uuid) -> Result<KcGroup> {
    kc.list_groups()
        .await?
        .into_iter()
        .find(|group| group.id == id && in_category(group, category(table)))
        .ok_or(Error::NotFound { what: "group" })
}

fn category(table: GroupTable) -> &'static str {
    match table {
        GroupTable::Team => "teams",
        GroupTable::Department => "departments",
    }
}

fn in_category(group: &KcGroup, category: &str) -> bool {
    group
        .path
        .strip_prefix(&format!("/{category}/"))
        .is_some_and(|remainder| !remainder.is_empty())
}
