use std::collections::BTreeMap;
use std::slice;

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::multipart::MultipartError;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_TYPE, ETAG, HeaderValue, IF_NONE_MATCH, InvalidHeaderValue,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, patch, post, put};
use omz_core::{Actor, AppState, Error, ListQuery, Result, audit};
use omz_identity::kc::{Keycloak, UserPatch};
use serde_json::{Value, json};
use utoipa::OpenApi;
use uuid::Uuid;

use crate::model::{
    AcceptInvite, CreatePerson, CreatedPerson, DepartmentWrite, EmailWrite, GroupMetadataUpdate,
    GroupPage, GroupSummary, InviteOptions, InviteState, InviteStatus, InviteToken, InviteView,
    IssuedInvite, ListParams, OrgChart, OrgNode, Person, PersonEmail, PersonEmails, PersonPage,
    PhotoMetadata, PhotoUploadForm, TeamMembers, TeamWrite, UpdatePerson,
};
use crate::org::build_org_chart;
use crate::photo::{self, etag, initials_svg};
use crate::service::{create_person, deactivate_person, delete_person};
use crate::store::{self, GroupTable, ListFilters};
use crate::validation::{create_request, validate_group_name, validate_update};
use crate::{emails, groups, invites};

const PERSON_PATH: &str = "/api/v1/people";
/// The identity user attribute `/api/me` reads to give the person a `photo_url`.
const PHOTO_ATTRIBUTE: &str = "photo_version";

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(PERSON_PATH, get(list_people).post(create))
        .route("/api/v1/people/org-chart", get(org_chart))
        .route(
            "/api/v1/people/departments",
            get(departments).post(create_department),
        )
        .route(
            "/api/v1/people/departments/{id}",
            patch(update_department).delete(delete_department),
        )
        .route("/api/v1/people/teams", get(teams).post(create_team))
        .route(
            "/api/v1/people/teams/{team_id}",
            patch(update_team).delete(delete_team),
        )
        .route("/api/v1/people/teams/{team_id}/members", get(team_members))
        .route(
            "/api/v1/people/teams/{team_id}/members/{person_id}",
            put(add_team_member).delete(remove_team_member),
        )
        .route("/api/v1/people/invites/open", post(invite_open))
        .route("/api/v1/people/invites/accept", post(invite_accept))
        .route(
            "/api/v1/people/{id}",
            get(get_person).patch(update_person).delete(remove_person),
        )
        .route("/api/v1/people/{id}/deactivate", post(deactivate))
        .route(
            "/api/v1/people/{id}/invite",
            post(invite).delete(invite_revoke),
        )
        .route(
            "/api/v1/people/{id}/emails",
            get(emails_list).post(email_add),
        )
        .route("/api/v1/people/{id}/emails/{email}", delete(email_remove))
        .route(
            "/api/v1/people/{id}/emails/{email}/primary",
            post(email_primary),
        )
        .route(
            "/api/v1/people/{id}/photo",
            get(get_photo)
                .post(upload_photo)
                .delete(delete_photo)
                .layer(DefaultBodyLimit::max(photo::MAX_PHOTO_BYTES)),
        )
        .route("/api/v1/people/{id}/reports", get(direct_reports))
        .with_state(state)
}

impl ListParams {
    fn page_query(&self) -> ListQuery {
        ListQuery {
            limit: self.limit,
            cursor: self.cursor.clone(),
        }
    }
}

#[derive(OpenApi)]
#[openapi(
    paths(
        list_people, get_person, create, update_person, deactivate, remove_person, upload_photo, get_photo,
        delete_photo,
        direct_reports, org_chart, departments, create_department, update_department,
        delete_department, teams, create_team, update_team, delete_team, team_members,
        add_team_member, remove_team_member, invite, invite_revoke, invite_open, invite_accept,
        emails_list, email_add, email_remove, email_primary
    ),
    components(schemas(
        CreatePerson, UpdatePerson, Person, PersonPage, OrgNode, DepartmentWrite,
        GroupMetadataUpdate, TeamWrite, GroupSummary, GroupPage, TeamMembers, OrgChart, PhotoMetadata,
        PhotoUploadForm, CreatedPerson, InviteOptions, InviteState, InviteStatus, IssuedInvite,
        InviteToken, InviteView, AcceptInvite, PersonEmail, PersonEmails, EmailWrite
    )),
    tags((name = "people", description = "People directory, teams, departments, and reporting lines"))
)]
pub(crate) struct ApiDoc;

#[utoipa::path(
    get,
    path = "/api/v1/people",
    operation_id = "people.list",
    tag = "people",
    summary = "List people with search, filters, and keyset paging",
    params(ListParams),
    responses((status = 200, description = "A page of people", body = PersonPage))
)]
async fn list_people(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<ListParams>,
) -> Result<Json<PersonPage>> {
    actor.require("people:read")?;
    let member_ids = match params.team_id {
        Some(id) => Some(groups::member_ids(&state, GroupTable::Team, id).await?),
        None => None,
    };
    let search = params
        .q
        .as_deref()
        .map(str::trim)
        .filter(|query| !query.is_empty());
    let filters = ListFilters {
        search,
        department_id: params.department_id,
        manager_id: params.manager_id,
        active: params.active,
        member_ids: member_ids.as_deref(),
    };
    let mut page = store::list(state.db()?.pool(), &params.page_query(), filters).await?;
    complete(&state, &mut page.items).await?;
    Ok(Json(PersonPage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/people/{id}",
    operation_id = "people.get",
    tag = "people",
    summary = "Get a person by identity id",
    params(("id" = Uuid, Path, description = "Identity user id")),
    responses((status = 200, description = "The person", body = Person), (status = 404, description = "Person not found"))
)]
async fn get_person(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Person>> {
    actor.require("people:read")?;
    let mut person = store::find_person(state.db()?.pool(), id).await?;
    sync_person_team_ids(&state, &mut person).await?;
    Ok(Json(person))
}

#[utoipa::path(
    post,
    path = "/api/v1/people",
    operation_id = "people.create",
    tag = "people",
    summary = "Create an identity account and directory profile",
    description = "Without `password` the person is invited: the answer's `invite_link.url` is one link that signs \
                   them in once and makes them choose a password. `invite` sets how long it works and whether \
                   they may change the email.",
    request_body = CreatePerson,
    responses(
        (status = 201, description = "The created person, with the invite link when invited", body = CreatedPerson),
        (status = 409, description = "email_taken: the email is already a person's"),
    )
)]
async fn create(
    State(state): State<AppState>,
    actor: Actor,
    headers: HeaderMap,
    Json(request): Json<CreatePerson>,
) -> Result<(StatusCode, Json<CreatedPerson>)> {
    actor.require("people:write")?;
    let invite = invite_options(&request)?;
    if let Some(options) = &invite {
        invites::days(options)?;
    }
    let new = create_request(request)?;
    let reference = create_person(&state, &new).await?;
    audit_write(
        &state,
        &actor,
        "people.create",
        &format!("person:{}", reference.id),
        &json!({"email": &reference.email}),
    )
    .await?;
    let invite_link = match invite {
        Some(options) => {
            Some(invites::issue(&state, &actor, &headers, reference.id, &options).await?)
        }
        None => None,
    };
    let mut person = store::find_person(state.db()?.pool(), reference.id).await?;
    sync_person_team_ids(&state, &mut person).await?;
    Ok((
        StatusCode::CREATED,
        Json(CreatedPerson {
            person,
            invite_link,
        }),
    ))
}

/// The invite to make: people added without a password are invited.
fn invite_options(request: &CreatePerson) -> Result<Option<InviteOptions>> {
    match (&request.password, &request.invite) {
        (Some(_), Some(_)) => Err(Error::BadRequest {
            code: "password_or_invite",
            message: "give a password or invite options, not both".to_owned(),
        }),
        (Some(_), None) => Ok(None),
        (None, options) => Ok(Some(options.clone().unwrap_or_default())),
    }
}

#[utoipa::path(
    patch,
    path = "/api/v1/people/{id}",
    operation_id = "people.update",
    tag = "people",
    summary = "Update a person or the caller's own profile",
    params(("id" = Uuid, Path, description = "Identity user id")),
    request_body = UpdatePerson,
    responses((status = 200, description = "The updated person", body = Person))
)]
async fn update_person(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(update): Json<UpdatePerson>,
) -> Result<Json<Person>> {
    authorize_person_update(&actor, id, &update)?;
    validate_update(&update)?;
    let current = {
        let mut conn = state.db()?.pool().acquire().await?;
        store::find(&mut conn, id)
            .await?
            .ok_or(Error::NotFound { what: "person" })?
    };
    validate_manager(&state, id, update.manager_id).await?;
    if let Some(name) = update.name.as_deref() {
        update_keycloak_name(&state, id, name).await?;
    }
    if let Some(Some(department_id)) = update.department_id {
        groups::known_department(&state, department_id).await?;
    }
    if let Some(department_id) = update.department_id {
        groups::change_department(&state, id, current.department_id, department_id).await?;
    }
    commit_person_update(&state, &actor, id, &update).await?;
    let mut person = store::find_person(state.db()?.pool(), id).await?;
    sync_person_team_ids(&state, &mut person).await?;
    Ok(Json(person))
}

async fn sync_person_team_ids(state: &AppState, person: &mut Person) -> Result<()> {
    complete(state, slice::from_mut(person)).await
}

/// Fills what a profile row lacks: teams from Keycloak, secondary emails and the waiting invite.
async fn complete(state: &AppState, people: &mut [Person]) -> Result<()> {
    groups::sync_team_ids(state, people).await?;
    let pool = state.db()?.pool();
    emails::fill(pool, people).await?;
    invites::fill(pool, people).await
}

fn authorize_person_update(actor: &Actor, id: Uuid, update: &UpdatePerson) -> Result<()> {
    if actor.can("people:write") || (actor.person() == Some(id) && update.only_self_fields()) {
        Ok(())
    } else {
        actor.require("people:write")
    }
}

fn authorize_self_or_write(actor: &Actor, id: Uuid) -> Result<()> {
    if actor.can("people:write") || actor.person() == Some(id) {
        Ok(())
    } else {
        actor.require("people:write")
    }
}

#[expect(
    clippy::option_option,
    reason = "PATCH distinguishes omitted manager ids from explicit null"
)]
async fn validate_manager(
    state: &AppState,
    person_id: Uuid,
    manager_id: Option<Option<Uuid>>,
) -> Result<()> {
    if let Some(Some(manager_id)) = manager_id {
        if manager_id == person_id {
            return Err(Error::field(
                "self_manager",
                "manager_id",
                "A person cannot manage themselves",
            ));
        }
        groups::active_manager(state, manager_id).await?;
    }
    Ok(())
}

async fn update_keycloak_name(state: &AppState, id: Uuid, name: &str) -> Result<()> {
    let (first_name, last_name) = split_name(name);
    Keycloak::new(state)
        .await?
        .update_user(
            id,
            &UserPatch {
                email: None,
                first_name: Some(first_name),
                last_name: Some(last_name),
                attributes: None,
            },
        )
        .await
}

async fn commit_person_update(
    state: &AppState,
    actor: &Actor,
    id: Uuid,
    update: &UpdatePerson,
) -> Result<()> {
    let mut tx = state.db()?.pool().begin().await?;
    store::update(&mut tx, id, update).await?;
    audit::record(
        &mut *tx,
        actor,
        "people.update",
        &format!("person:{id}"),
        &json!({"fields": update_fields(update)}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

#[utoipa::path(
    post,
    path = "/api/v1/people/{id}/deactivate",
    operation_id = "people.deactivate",
    tag = "people",
    summary = "Deactivate a person and bundled service accounts",
    params(("id" = Uuid, Path, description = "Identity user id")),
    responses((status = 204, description = "Person deactivated"))
)]
async fn deactivate(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require("people:admin")?;
    deactivate_person(&state, id).await?;
    audit_write(
        &state,
        &actor,
        "people.deactivate",
        &format!("person:{id}"),
        &Value::Null,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/{id}",
    operation_id = "people.delete",
    tag = "people",
    summary = "Delete a person, their account and their bundled service accounts",
    description = "For good: the identity account, the chat and vault accounts, the profile with its emails, invites, \
                   photo and team and department places. Reports keep a blank manager. Pages, comments and other \
                   things the person made stay and show a deleted user as their author. An active person can be \
                   deleted without being deactivated first.",
    extensions(("x-omz-destructive" = json!(true))),
    params(("id" = String, Path, description = "Person id or one of their emails")),
    responses(
        (status = 204, description = "Person deleted"),
        (status = 404, description = "Person not found"),
        (status = 409, description = "self: you cannot delete yourself; last_admin: the last active admin"),
    )
)]
async fn remove_person(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    actor.require("people:admin")?;
    let id = resolve_person(&state, &id).await?;
    delete_person(&state, &actor, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/people/{id}/photo",
    operation_id = "people.photo_upload",
    tag = "people",
    summary = "Upload a PNG, JPEG, or WebP photo",
    params(("id" = Uuid, Path, description = "Identity user id")),
    request_body(content = PhotoUploadForm, content_type = "multipart/form-data"),
    responses((status = 200, description = "Photo version", body = PhotoMetadata))
)]
async fn upload_photo(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    mut multipart: Multipart,
) -> Result<Json<PhotoMetadata>> {
    authorize_self_or_write(&actor, id)?;
    let (content_type, bytes) = read_photo(&mut multipart).await?;
    photo::validate_photo(&content_type, &bytes)?;
    let version = store_photo(&state, &actor, id, &bytes, &content_type).await?;
    sync_photo_attribute(&state, id, Some(version)).await?;
    if let Err(error) = omz_chat::set_avatar(&state, id, bytes, &content_type).await {
        tracing::warn!(person_id = %id, error = ?error, "chat avatar update failed");
    }
    Ok(Json(PhotoMetadata {
        id,
        content_type,
        version,
    }))
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/{id}/photo",
    operation_id = "people.photo_delete",
    tag = "people",
    summary = "Remove a person's photo so initials show again",
    params(("id" = Uuid, Path, description = "Identity user id")),
    responses((status = 204, description = "Photo removed"))
)]
async fn delete_photo(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    authorize_self_or_write(&actor, id)?;
    let mut tx = state.db()?.pool().begin().await?;
    let version = store::clear_photo(&mut tx, id).await?;
    audit::record(
        &mut *tx,
        &actor,
        "people.photo_delete",
        &format!("person:{id}"),
        &json!({"version": version}),
    )
    .await?;
    tx.commit().await?;
    sync_photo_attribute(&state, id, None).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn store_photo(
    state: &AppState,
    actor: &Actor,
    id: Uuid,
    bytes: &[u8],
    content_type: &str,
) -> Result<i32> {
    let mut tx = state.db()?.pool().begin().await?;
    let version = store::set_photo(&mut tx, id, bytes, content_type).await?;
    audit::record(
        &mut *tx,
        actor,
        "people.photo_upload",
        &format!("person:{id}"),
        &json!({"content_type": content_type, "bytes": bytes.len(), "version": version}),
    )
    .await?;
    tx.commit().await?;
    Ok(version)
}

/// `/api/me` gives a `photo_url` only while this identity attribute exists, so it follows the stored photo.
async fn sync_photo_attribute(state: &AppState, id: Uuid, version: Option<i32>) -> Result<()> {
    let values = version.map_or_default(|version| vec![version.to_string()]);
    Keycloak::new(state)
        .await?
        .update_user(
            id,
            &UserPatch {
                attributes: Some(BTreeMap::from([(PHOTO_ATTRIBUTE.to_owned(), values)])),
                ..UserPatch::default()
            },
        )
        .await?;
    omz_identity::forget_user(id);
    Ok(())
}

#[utoipa::path(
    get,
    path = "/api/v1/people/{id}/photo",
    operation_id = "people.photo_get",
    tag = "people",
    summary = "Get a stored photo or generated initials",
    params(("id" = Uuid, Path, description = "Identity user id")),
    responses((status = 200, description = "Photo data with ETag and cache headers", content_type = "image/*"), (status = 304, description = "Photo is unchanged"))
)]
async fn get_photo(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Response> {
    actor.require("people:read")?;
    let mut conn = state.db()?.pool().acquire().await?;
    let photo = store::photo(&mut conn, id).await?;
    let (bytes, content_type) = match (photo.bytes, photo.content_type) {
        (Some(bytes), Some(content_type)) => (bytes, content_type),
        _ => (initials_svg(&photo.name), "image/svg+xml".to_owned()),
    };
    photo_response(id, photo.version, bytes, &content_type, &headers)
}

#[utoipa::path(
    get,
    path = "/api/v1/people/{id}/reports",
    operation_id = "people.direct_reports",
    tag = "people",
    summary = "List a person's direct reports",
    params(("id" = Uuid, Path, description = "Manager identity user id")),
    responses((status = 200, description = "Direct reports", body = PersonPage))
)]
async fn direct_reports(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<PersonPage>> {
    actor.require("people:read")?;
    store::find_person(state.db()?.pool(), id).await?;
    let mut people = store::reports(state.db()?.pool(), id).await?;
    complete(&state, &mut people).await?;
    Ok(Json(PersonPage {
        items: people,
        next_cursor: None,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/people/org-chart",
    operation_id = "people.org_chart",
    tag = "people",
    summary = "Get the active people tree from manager links",
    responses((status = 200, description = "Org chart roots", body = OrgChart))
)]
async fn org_chart(State(state): State<AppState>, actor: Actor) -> Result<Json<OrgChart>> {
    actor.require("people:read")?;
    let mut people = store::all(state.db()?.pool()).await?;
    complete(&state, &mut people).await?;
    Ok(Json(OrgChart {
        items: build_org_chart(people),
        next_cursor: None,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/people/departments",
    operation_id = "people.departments_list",
    tag = "people",
    summary = "List departments from identity groups",
    responses((status = 200, description = "Departments", body = GroupPage))
)]
async fn departments(State(state): State<AppState>, actor: Actor) -> Result<Json<GroupPage>> {
    actor.require("people:read")?;
    Ok(Json(GroupPage::all(
        groups::groups(&state, GroupTable::Department).await?,
    )))
}

#[utoipa::path(
    post,
    path = "/api/v1/people/departments",
    operation_id = "people.departments_create",
    tag = "people",
    summary = "Create a department identity group and metadata row",
    request_body = DepartmentWrite,
    responses((status = 201, description = "Created department", body = GroupSummary))
)]
async fn create_department(
    State(state): State<AppState>,
    actor: Actor,
    Json(request): Json<DepartmentWrite>,
) -> Result<(StatusCode, Json<GroupSummary>)> {
    actor.require("people:write")?;
    validate_group_name("name", &request.name)?;
    if let Some(description) = request.description.as_deref() {
        validate_description(description)?;
    }
    let summary = groups::create(
        &state,
        GroupTable::Department,
        request.name.trim(),
        request.description.as_deref(),
        request.lead_id,
    )
    .await?;
    audit_write(
        &state,
        &actor,
        "people.department_create",
        &format!("department:{}", summary.id),
        &json!({"name": &summary.name}),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(summary)))
}

#[utoipa::path(
    patch,
    path = "/api/v1/people/departments/{id}",
    operation_id = "people.departments_update",
    tag = "people",
    summary = "Update department description and lead",
    params(("id" = Uuid, Path, description = "Department group id")),
    request_body = GroupMetadataUpdate,
    responses((status = 200, description = "Updated department", body = GroupSummary))
)]
async fn update_department(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(request): Json<GroupMetadataUpdate>,
) -> Result<Json<GroupSummary>> {
    actor.require("people:write")?;
    validate_description(&request.description)?;
    let summary = groups::update(
        &state,
        GroupTable::Department,
        id,
        Some(&request.description),
        request.lead_id,
    )
    .await?;
    audit_write(
        &state,
        &actor,
        "people.department_update",
        &format!("department:{id}"),
        &json!({"description": &summary.description, "lead_id": summary.lead_id}),
    )
    .await?;
    Ok(Json(summary))
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/departments/{id}",
    operation_id = "people.departments_delete",
    tag = "people",
    summary = "Delete a department group and metadata row",
    params(("id" = Uuid, Path, description = "Department group id")),
    responses((status = 204, description = "Department deleted"))
)]
async fn delete_department(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require("people:admin")?;
    groups::delete(&state, GroupTable::Department, id).await?;
    audit_write(
        &state,
        &actor,
        "people.department_delete",
        &format!("department:{id}"),
        &Value::Null,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/api/v1/people/teams",
    operation_id = "people.teams_list",
    tag = "people",
    summary = "List teams from identity groups",
    responses((status = 200, description = "Teams", body = GroupPage))
)]
async fn teams(State(state): State<AppState>, actor: Actor) -> Result<Json<GroupPage>> {
    actor.require("people:read")?;
    Ok(Json(GroupPage::all(
        groups::groups(&state, GroupTable::Team).await?,
    )))
}

#[utoipa::path(
    post,
    path = "/api/v1/people/teams",
    operation_id = "people.teams_create",
    tag = "people",
    summary = "Create a team identity group and metadata row",
    request_body = TeamWrite,
    responses((status = 201, description = "Created team", body = GroupSummary))
)]
async fn create_team(
    State(state): State<AppState>,
    actor: Actor,
    Json(request): Json<TeamWrite>,
) -> Result<(StatusCode, Json<GroupSummary>)> {
    actor.require("people:write")?;
    validate_group_name("name", &request.name)?;
    if let Some(description) = request.description.as_deref() {
        validate_description(description)?;
    }
    let summary = groups::create(
        &state,
        GroupTable::Team,
        request.name.trim(),
        request.description.as_deref(),
        request.lead_id,
    )
    .await?;
    audit_write(
        &state,
        &actor,
        "people.team_create",
        &format!("team:{}", summary.id),
        &json!({"name": &summary.name}),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(summary)))
}

#[utoipa::path(
    patch,
    path = "/api/v1/people/teams/{team_id}",
    operation_id = "people.teams_update",
    tag = "people",
    summary = "Update team description and lead",
    params(("team_id" = Uuid, Path, description = "Team group id")),
    request_body = GroupMetadataUpdate,
    responses((status = 200, description = "Updated team", body = GroupSummary))
)]
async fn update_team(
    State(state): State<AppState>,
    actor: Actor,
    Path(team_id): Path<Uuid>,
    Json(request): Json<GroupMetadataUpdate>,
) -> Result<Json<GroupSummary>> {
    actor.require("people:write")?;
    validate_description(&request.description)?;
    let summary = groups::update(
        &state,
        GroupTable::Team,
        team_id,
        Some(&request.description),
        request.lead_id,
    )
    .await?;
    audit_write(
        &state,
        &actor,
        "people.team_update",
        &format!("team:{team_id}"),
        &json!({"description": &summary.description, "lead_id": summary.lead_id}),
    )
    .await?;
    Ok(Json(summary))
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/teams/{team_id}",
    operation_id = "people.teams_delete",
    tag = "people",
    summary = "Delete a team group and metadata row",
    params(("team_id" = Uuid, Path, description = "Team group id")),
    responses((status = 204, description = "Team deleted"))
)]
async fn delete_team(
    State(state): State<AppState>,
    actor: Actor,
    Path(team_id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require("people:admin")?;
    groups::delete(&state, GroupTable::Team, team_id).await?;
    audit_write(
        &state,
        &actor,
        "people.team_delete",
        &format!("team:{team_id}"),
        &Value::Null,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/api/v1/people/teams/{team_id}/members",
    operation_id = "people.team_members",
    tag = "people",
    summary = "List active members of a team",
    params(("team_id" = Uuid, Path, description = "Team group id")),
    responses((status = 200, description = "Team members", body = TeamMembers))
)]
async fn team_members(
    State(state): State<AppState>,
    actor: Actor,
    Path(team_id): Path<Uuid>,
) -> Result<Json<TeamMembers>> {
    actor.require("people:read")?;
    let mut members = groups::team_members(&state, team_id).await?;
    complete(&state, &mut members).await?;
    Ok(Json(TeamMembers {
        team_id,
        items: members,
        next_cursor: None,
    }))
}

#[utoipa::path(
    put,
    path = "/api/v1/people/teams/{team_id}/members/{person_id}",
    operation_id = "people.team_member_add",
    tag = "people",
    summary = "Add a person to a team",
    params(("team_id" = Uuid, Path, description = "Team group id"), ("person_id" = Uuid, Path, description = "Identity user id")),
    responses((status = 204, description = "Member added"))
)]
async fn add_team_member(
    State(state): State<AppState>,
    actor: Actor,
    Path((team_id, person_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode> {
    actor.require("people:write")?;
    groups::add_team_member(&state, team_id, person_id).await?;
    audit_write(
        &state,
        &actor,
        "people.team_member_add",
        &format!("team:{team_id}/person:{person_id}"),
        &Value::Null,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/teams/{team_id}/members/{person_id}",
    operation_id = "people.team_member_remove",
    tag = "people",
    summary = "Remove a person from a team",
    params(("team_id" = Uuid, Path, description = "Team group id"), ("person_id" = Uuid, Path, description = "Identity user id")),
    responses((status = 204, description = "Member removed"))
)]
async fn remove_team_member(
    State(state): State<AppState>,
    actor: Actor,
    Path((team_id, person_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode> {
    actor.require("people:write")?;
    groups::remove_team_member(&state, team_id, person_id).await?;
    audit_write(
        &state,
        &actor,
        "people.team_member_remove",
        &format!("team:{team_id}/person:{person_id}"),
        &Value::Null,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A person id, or any of their emails.
async fn resolve_person(state: &AppState, raw: &str) -> Result<Uuid> {
    if let Ok(id) = raw.trim().parse::<Uuid>() {
        return Ok(id);
    }
    let mut conn = state.db()?.pool().acquire().await?;
    emails::owner(&mut conn, &raw.trim().to_lowercase())
        .await?
        .ok_or(Error::NotFound { what: "person" })
}

#[utoipa::path(
    post,
    path = "/api/v1/people/{id}/invite",
    operation_id = "people.invite",
    tag = "people",
    summary = "Make a new invite link for a person who has not joined",
    description = "Answers one link, `https://<server>/join/<token>`, that signs the person in once and makes them \
                   choose their own password. Any earlier link of theirs stops working. The link is shown only here.",
    params(("id" = String, Path, description = "Person id or one of their emails"), InviteOptions),
    responses(
        (status = 201, description = "The new link", body = IssuedInvite),
        (status = 409, description = "already_joined or person_inactive"),
    )
)]
async fn invite(
    State(state): State<AppState>,
    actor: Actor,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(options): Query<InviteOptions>,
) -> Result<(StatusCode, Json<IssuedInvite>)> {
    actor.require("people:write")?;
    let id = resolve_person(&state, &id).await?;
    let issued = invites::issue(&state, &actor, &headers, id, &options).await?;
    Ok((StatusCode::CREATED, Json(issued)))
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/{id}/invite",
    operation_id = "people.invite_revoke",
    tag = "people",
    summary = "Withdraw a person's waiting invite link",
    params(("id" = String, Path, description = "Person id or one of their emails")),
    responses((status = 204, description = "The link no longer works"), (status = 404, description = "No waiting link"))
)]
async fn invite_revoke(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    actor.require("people:write")?;
    let id = resolve_person(&state, &id).await?;
    invites::revoke(&state, &actor, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/people/invites/open",
    operation_id = "people.invite_open",
    tag = "people",
    summary = "Read an invite link (no sign-in needed)",
    extensions(("x-omz-read-only" = json!(true))),
    description = "What the `/join/<token>` page shows: the person's name and email, whether they may change the \
                   email, and the link's one-time password for `people.invite_accept`.",
    request_body = InviteToken,
    responses(
        (status = 200, body = InviteView),
        (status = 404, description = "No invite has this token"),
        (status = 410, description = "invite_used, invite_expired or invite_revoked"),
    )
)]
async fn invite_open(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<InviteToken>,
) -> Result<Json<InviteView>> {
    Ok(Json(invites::open(&state, &headers, &request.token).await?))
}

#[utoipa::path(
    post,
    path = "/api/v1/people/invites/accept",
    operation_id = "people.invite_accept",
    tag = "people",
    summary = "Sign in with an invite link and choose a password (no sign-in needed)",
    description = "Without `new_password` the answer is 403 `password_change_required`, as `auth.login` answers a \
                   temporary password. With it the person's password is set, the link is used up and the answer is \
                   a session, as `auth.login` gives.",
    request_body = AcceptInvite,
    responses(
        (status = 200, description = "Signed in", body = omz_identity::LoginAnswer),
        (status = 401, description = "The one-time password does not match the link"),
        (status = 403, description = "password_change_required"),
        (status = 409, description = "email_taken"),
        (status = 410, description = "invite_used, invite_expired or invite_revoked"),
    )
)]
async fn invite_accept(
    State(state): State<AppState>,
    Json(request): Json<AcceptInvite>,
) -> Result<Response> {
    invites::accept(&state, &request).await
}

async fn person_emails(state: &AppState, id: Uuid) -> Result<Json<PersonEmails>> {
    let mut person = store::find_person(state.db()?.pool(), id).await?;
    emails::fill(state.db()?.pool(), slice::from_mut(&mut person)).await?;
    Ok(Json(PersonEmails::of(&person)))
}

#[utoipa::path(
    get,
    path = "/api/v1/people/{id}/emails",
    operation_id = "people.emails",
    tag = "people",
    summary = "List a person's emails, the primary one first",
    params(("id" = String, Path, description = "Person id or one of their emails")),
    responses((status = 200, body = PersonEmails))
)]
async fn emails_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<PersonEmails>> {
    actor.require("people:read")?;
    let id = resolve_person(&state, &id).await?;
    person_emails(&state, id).await
}

#[utoipa::path(
    post,
    path = "/api/v1/people/{id}/emails",
    operation_id = "people.email_add",
    tag = "people",
    summary = "Add a secondary email that also signs in",
    params(("id" = String, Path, description = "Person id or one of their emails")),
    request_body = EmailWrite,
    responses(
        (status = 201, description = "The person's emails", body = PersonEmails),
        (status = 409, description = "email_taken: the email is already a person's"),
    )
)]
async fn email_add(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(request): Json<EmailWrite>,
) -> Result<(StatusCode, Json<PersonEmails>)> {
    let id = resolve_person(&state, &id).await?;
    authorize_self_or_write(&actor, id)?;
    emails::add(&state, &actor, id, &request.email).await?;
    Ok((StatusCode::CREATED, person_emails(&state, id).await?))
}

#[utoipa::path(
    delete,
    path = "/api/v1/people/{id}/emails/{email}",
    operation_id = "people.email_remove",
    tag = "people",
    summary = "Remove a secondary email",
    params(
        ("id" = String, Path, description = "Person id or one of their emails"),
        ("email" = String, Path, description = "The secondary email to remove"),
    ),
    responses(
        (status = 200, description = "The person's emails", body = PersonEmails),
        (status = 409, description = "primary_email: make another email primary first"),
    )
)]
async fn email_remove(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, email)): Path<(String, String)>,
) -> Result<Json<PersonEmails>> {
    let id = resolve_person(&state, &id).await?;
    authorize_self_or_write(&actor, id)?;
    emails::remove(&state, &actor, id, &email).await?;
    person_emails(&state, id).await
}

#[utoipa::path(
    post,
    path = "/api/v1/people/{id}/emails/{email}/primary",
    operation_id = "people.email_primary",
    tag = "people",
    summary = "Make a secondary email the primary one",
    description = "The primary email is the one notifications, the ERP and Sign use, and the account's username. \
                   The old primary email stays as a secondary one.",
    params(
        ("id" = String, Path, description = "Person id or one of their emails"),
        ("email" = String, Path, description = "One of the person's secondary emails"),
    ),
    responses((status = 200, description = "The person's emails", body = PersonEmails))
)]
async fn email_primary(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, email)): Path<(String, String)>,
) -> Result<Json<PersonEmails>> {
    let id = resolve_person(&state, &id).await?;
    authorize_self_or_write(&actor, id)?;
    emails::make_primary(&state, &actor, id, &email).await?;
    person_emails(&state, id).await
}

async fn read_photo(multipart: &mut Multipart) -> Result<(String, Vec<u8>)> {
    let mut selected = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|source| invalid_multipart_source(&source))?
    {
        if field.name() != Some("file") {
            continue;
        }
        if selected.is_some() {
            return Err(invalid_multipart());
        }
        let content_type = field
            .content_type()
            .ok_or_else(invalid_multipart)?
            .to_owned();
        let bytes = field
            .bytes()
            .await
            .map_err(|source| invalid_multipart_source(&source))?;
        selected = Some((content_type, bytes.to_vec()));
    }
    selected.ok_or_else(invalid_multipart)
}

fn photo_response(
    id: Uuid,
    version: i32,
    bytes: Vec<u8>,
    content_type: &str,
    request_headers: &HeaderMap,
) -> Result<Response> {
    let entity_tag = etag(id, version);
    let not_modified = request_headers
        .get(IF_NONE_MATCH)
        .is_some_and(|value| value == entity_tag.as_str() || value == "*");
    let content_type =
        HeaderValue::from_str(content_type).map_err(|source| invalid_header(&source))?;
    let etag = HeaderValue::from_str(&entity_tag).map_err(|source| invalid_header(&source))?;
    let mut response = Response::new(if not_modified {
        Body::empty()
    } else {
        Body::from(bytes)
    });
    *response.status_mut() = if not_modified {
        StatusCode::NOT_MODIFIED
    } else {
        StatusCode::OK
    };
    response.headers_mut().insert(CONTENT_TYPE, content_type);
    response.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300"),
    );
    response.headers_mut().insert(ETAG, etag);
    Ok(response)
}

fn split_name(name: &str) -> (String, String) {
    match name.split_once(' ') {
        Some((first, last)) => (first.to_owned(), last.trim().to_owned()),
        None => (name.to_owned(), String::new()),
    }
}

fn update_fields(update: &UpdatePerson) -> Vec<&'static str> {
    let mut fields = Vec::new();
    if update.name.is_some() {
        fields.push("name");
    }
    if update.title.is_some() {
        fields.push("title");
    }
    if update.department_id.is_some() {
        fields.push("department_id");
    }
    if update.manager_id.is_some() {
        fields.push("manager_id");
    }
    if update.phone.is_some() {
        fields.push("phone");
    }
    if update.location.is_some() {
        fields.push("location");
    }
    if update.timezone.is_some() {
        fields.push("timezone");
    }
    if update.pronouns.is_some() {
        fields.push("pronouns");
    }
    if update.bio.is_some() {
        fields.push("bio");
    }
    if update.status_text.is_some() {
        fields.push("status_text");
    }
    if update.status_emoji.is_some() {
        fields.push("status_emoji");
    }
    if update.start_date.is_some() {
        fields.push("start_date");
    }
    fields
}

fn validate_description(description: &str) -> Result<()> {
    if description.chars().count() > 2000 {
        return Err(Error::field(
            "invalid_description",
            "description",
            "Use at most 2000 characters",
        ));
    }
    Ok(())
}

async fn audit_write(
    state: &AppState,
    actor: &Actor,
    action: &str,
    target: &str,
    data: &Value,
) -> Result<()> {
    let mut tx = state.db()?.pool().begin().await?;
    audit::record(&mut *tx, actor, action, target, data).await?;
    tx.commit().await?;
    Ok(())
}

fn invalid_multipart() -> Error {
    Error::BadRequest {
        code: "invalid_multipart",
        message: "expected one multipart file field named file".to_owned(),
    }
}

fn invalid_multipart_source(source: &MultipartError) -> Error {
    Error::BadRequest {
        code: "invalid_multipart",
        message: format!("multipart upload could not be read: {source}"),
    }
}

fn invalid_header(source: &InvalidHeaderValue) -> Error {
    Error::BadRequest {
        code: "invalid_header",
        message: format!("invalid photo response header: {source}"),
    }
}

#[cfg(test)]
mod tests {
    use axum::body::to_bytes;
    use axum::http::header::{ETAG, IF_NONE_MATCH};
    use axum::http::{HeaderMap, HeaderValue, StatusCode};
    use chrono::NaiveDate;
    use uuid::Uuid;

    use super::{photo_response, split_name, update_fields, validate_description};
    use crate::model::UpdatePerson;
    use crate::photo::etag;

    #[test]
    fn split_name_preserves_everything_after_the_first_space() {
        assert_eq!(
            split_name("Ada Lovelace Byron"),
            ("Ada".to_owned(), "Lovelace Byron".to_owned())
        );
        assert_eq!(split_name("Ada"), ("Ada".to_owned(), String::new()));
    }

    #[test]
    fn update_field_names_report_each_supplied_property() {
        let update = UpdatePerson {
            name: Some("A".to_owned()),
            title: Some("T".to_owned()),
            department_id: Some(None),
            manager_id: Some(Some(Uuid::now_v7())),
            phone: Some("P".to_owned()),
            location: Some("L".to_owned()),
            timezone: Some("Z".to_owned()),
            pronouns: Some("they".to_owned()),
            bio: Some("B".to_owned()),
            status_text: Some("S".to_owned()),
            status_emoji: Some(":x:".to_owned()),
            start_date: Some(NaiveDate::from_ymd_opt(2026, 1, 1).expect("valid date")),
        };
        assert_eq!(
            update_fields(&update),
            [
                "name",
                "title",
                "department_id",
                "manager_id",
                "phone",
                "location",
                "timezone",
                "pronouns",
                "bio",
                "status_text",
                "status_emoji",
                "start_date",
            ]
        );
        assert_eq!(update_fields(&UpdatePerson::default()), Vec::<&str>::new());
    }

    #[test]
    fn descriptions_accept_the_limit_and_reject_longer_text() {
        assert!(validate_description(&"d".repeat(2000)).is_ok());
        let Err(omz_core::Error::Invalid { code, fields, .. }) =
            validate_description(&"d".repeat(2001))
        else {
            panic!("a long description is an invalid field");
        };
        assert_eq!(code, "invalid_description");
        assert_eq!(
            fields.get("description").map(String::as_str),
            Some("Use at most 2000 characters")
        );
    }

    #[tokio::test]
    async fn photo_response_handles_matching_wildcard_and_stale_etags() {
        let id = Uuid::now_v7();
        let entity_tag = etag(id, 3);
        let mut headers = HeaderMap::new();
        headers.insert(
            IF_NONE_MATCH,
            HeaderValue::from_str(&entity_tag).expect("valid ETag"),
        );
        let response = photo_response(id, 3, vec![1, 2, 3], "image/png", &headers)
            .expect("valid response headers");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(response.headers().get(ETAG).unwrap(), entity_tag.as_str());
        assert!(
            to_bytes(response.into_body(), 1024)
                .await
                .unwrap()
                .is_empty()
        );

        headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        let response =
            photo_response(id, 3, vec![1], "image/png", &headers).expect("wildcard ETag is valid");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);

        headers.insert(IF_NONE_MATCH, HeaderValue::from_static("stale"));
        let response = photo_response(id, 3, vec![1, 2, 3], "image/png", &headers)
            .expect("stale ETag is valid");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap(),
            &[1, 2, 3][..]
        );
    }
}
