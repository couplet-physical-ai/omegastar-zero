//! The `meet.*` operations, the token hook Jitsi's log-in button calls and the `/meet/<room>` links.

use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{Actor, AppState, Error, Result, audit};
use omz_notify::{Kind, Notification};
use serde_json::json;
use tracing::warn;
use utoipa::OpenApi;
use uuid::Uuid;

use crate::model::{
    AuthQuery, EnableRequest, InviteRequest, Invited, JoinLink, ListParams, MeetStatus, Room,
    RoomCreate, RoomCreated, RoomFilter, RoomPage, RoomStatus, RoomUpdate, ServiceState,
};
use crate::pod::{COLIBRI, JICOFO, MEDIA_PORT, WEB};
use crate::secrets::Secrets;
use crate::service::{self, Saved, endpoint};
use crate::store::{self, Filter, Named, NewRoom, Patch, RoomRow, When};
use crate::token::{Caller, Claims, LIFETIME, MAX_ROOM, Role, sign, valid_room};
use crate::{MeetError, firewall, live};

const READ: &str = "meet:read";
const WRITE: &str = "meet:write";
const ADMIN: &str = "meet:admin";
const MAX_TITLE: usize = 200;
/// The page that signs people in and then opens a meeting.
const JOIN_PAGE: &str = "/meetings?join=";

pub(crate) fn routes(state: AppState) -> Router {
    service::register();
    Router::new()
        .route("/api/v1/meet/rooms", get(list_rooms).post(create_room))
        .route(
            "/api/v1/meet/rooms/{id}",
            get(get_room).patch(update_room).delete(delete_room),
        )
        .route("/api/v1/meet/rooms/{id}/join", post(join))
        .route("/api/v1/meet/rooms/{id}/invite", post(invite))
        .route("/api/v1/meet/status", get(status))
        .route("/api/v1/meet/enable", post(enable))
        .route("/api/v1/meet/disable", post(disable))
        .route("/api/v1/meet/auth", get(auth))
        .route("/meet/{room}", get(link))
        .with_state(state)
}

#[derive(OpenApi)]
#[openapi(
    paths(list_rooms, create_room, get_room, update_room, delete_room, join, invite, status, enable, disable),
    components(schemas(
        Room, RoomStatus, RoomFilter, RoomPage, RoomCreate, RoomCreated, RoomUpdate, JoinLink,
        InviteRequest, Invited, MeetStatus, ServiceState, EnableRequest
    )),
    tags((name = "meet", description = "Video meetings on the bundled Jitsi Meet"))
)]
pub(crate) struct ApiDoc;

fn invalid(code: &'static str, message: impl Into<String>) -> Error {
    Error::BadRequest {
        code,
        message: message.into(),
    }
}

fn not_found() -> Error {
    Error::NotFound { what: "meeting" }
}

fn link_of(domain: &str, slug: &str) -> String {
    format!("https://{domain}/meet/{slug}")
}

fn room_url(domain: &str, slug: &str) -> String {
    format!("https://meet.{domain}/{slug}")
}

/// Where a room is in its life at `now`.
pub(crate) fn room_status(
    row: &RoomRow,
    now: DateTime<Utc>,
    participants: Option<u32>,
) -> RoomStatus {
    if participants.is_some_and(|count| count > 0) {
        RoomStatus::Live
    } else if row.ends_at.is_some_and(|end| end <= now) {
        RoomStatus::Ended
    } else if row.starts_at.is_some_and(|start| start > now) {
        RoomStatus::Scheduled
    } else {
        RoomStatus::Open
    }
}

fn view(
    row: RoomRow,
    domain: Option<&str>,
    live: Option<&BTreeMap<String, u32>>,
    now: DateTime<Utc>,
) -> Room {
    let participants = live.map(|rooms| rooms.get(&row.slug).copied().unwrap_or(0));
    let status = room_status(&row, now, participants);
    Room {
        link: domain.map(|domain| link_of(domain, &row.slug)),
        participants,
        status,
        id: row.id,
        slug: row.slug,
        title: row.title,
        created_by: row.created_by,
        guests_allowed: row.guests_allowed,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
    }
}

/// The title trimmed, when it is 1 to 200 characters.
pub(crate) fn title(text: &str) -> Result<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_TITLE {
        return Err(Error::field(
            "invalid_title",
            "title",
            "Use 1 to 200 characters",
        ));
    }
    Ok(trimmed.to_owned())
}

/// A room name made from `title`, ending in `suffix` so two meetings with one title differ.
pub(crate) fn slug_from(title: &str, suffix: &str) -> String {
    let mut words = String::new();
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            words.push(c);
        } else if !words.is_empty() && !words.ends_with('-') {
            words.push('-');
        }
    }
    let room_for_words = MAX_ROOM.saturating_sub(suffix.len() + 1);
    let mut words: String = words.chars().take(room_for_words).collect();
    while words.ends_with('-') {
        words.pop();
    }
    if words.is_empty() {
        suffix.to_owned()
    } else {
        format!("{words}-{suffix}")
    }
}

fn random_suffix() -> Result<String> {
    let mut bytes = [0_u8; 3];
    getrandom::fill(&mut bytes).map_err(MeetError::Random)?;
    Ok(hex::encode(bytes))
}

fn check_times(starts_at: Option<DateTime<Utc>>, ends_at: Option<DateTime<Utc>>) -> Result<()> {
    match (starts_at, ends_at) {
        (Some(start), Some(end)) if end <= start => Err(Error::field(
            "invalid_schedule",
            "ends_at",
            "End after the start",
        )),
        _ => Ok(()),
    }
}

/// The person a token names: the signed-in user, or the owner of the API key.
async fn caller(state: &AppState, actor: &Actor) -> Result<Caller> {
    let id = actor.person().ok_or_else(|| {
        invalid(
            "person_required",
            "a meeting link names a person: sign in, or use a personal API key",
        )
    })?;
    let email = match actor {
        Actor::User { email, .. } => email.clone(),
        Actor::ApiKey { .. } | Actor::Anonymous | Actor::Setup | Actor::LocalRoot => state
            .membership(id)
            .await
            .map_or_default(|membership| membership.email),
    };
    let name = omz_notify::name_of(state, id).await;
    Ok(Caller { id, name, email })
}

async fn domain_on(state: &AppState) -> Result<String> {
    service::saved(state)
        .await?
        .domain
        .ok_or_else(|| MeetError::NoDomain.into())
}

/// Participants per room, while meetings are on and Jicofo answers.
async fn live_rooms(state: &AppState, domain: Option<&str>) -> Option<BTreeMap<String, u32>> {
    domain?;
    let jicofo = endpoint(&service::endpoints(state).await, JICOFO)?;
    let debug = live::fetch(state.http(), jicofo, "/debug?full=true").await?;
    Some(live::conferences(&debug))
}

fn now() -> DateTime<Utc> {
    Utc::now()
}

/// Whether `actor` may change `row`: they made it, or they administer meetings.
fn may_change(actor: &Actor, row: &RoomRow) -> Result<()> {
    if actor.person() == Some(row.created_by) || actor.can(ADMIN) {
        Ok(())
    } else {
        Err(Error::Forbidden {
            permission: ADMIN.to_owned(),
        })
    }
}

/// A signed link into `room` for the caller. A deleted room's name refuses; a name with no record,
/// such as a call from chat's video button, makes the caller a moderator.
async fn mint(state: &AppState, actor: &Actor, domain: &str, room: &str) -> Result<JoinLink> {
    let moderator = match store::named(state.db()?.pool(), room).await? {
        Named::Room(row) if actor.person() == Some(row.created_by) || actor.can(ADMIN) => {
            Role::Moderator
        }
        Named::Room(_) => Role::Member,
        Named::Unknown => Role::Moderator,
        Named::Deleted => {
            return Err(Error::Domain {
                status: StatusCode::GONE,
                code: "meeting_deleted",
                message: "this meeting was deleted".to_owned(),
                hint: "Ask whoever invited you for a new link.",
            });
        }
    };
    let who = caller(state, actor).await?;
    let secrets = Secrets::load_or_create(&state.config().data_dir)?;
    let issued = now();
    let claims = Claims::new(&who, room, moderator, issued.timestamp());
    let token = sign(&claims, secrets.jwt.as_bytes()).map_err(MeetError::from)?;
    Ok(JoinLink {
        url: format!("{}?jwt={token}", room_url(domain, room)),
        room: room.to_owned(),
        moderator: moderator == Role::Moderator,
        expires_at: issued + chrono::Duration::seconds(LIFETIME),
    })
}

/// Posts the room's link to a chat channel as `person`; whether it got there.
/// Null without `chat_channel`.
async fn post_link(
    state: &AppState,
    person: Uuid,
    row: &RoomRow,
    domain: Option<&str>,
    body: &RoomCreate,
) -> Option<bool> {
    let channel = body.chat_channel.as_deref()?;
    let Some(domain) = domain else {
        return Some(false);
    };
    let topic = body.chat_topic.as_deref().unwrap_or(&row.title);
    let text = format!("Meeting: [{}]({})", row.title, link_of(domain, &row.slug));
    match omz_chat::post(state, person, channel, topic, &text).await {
        Ok(()) => Some(true),
        Err(error) => {
            warn!(%error, channel, "cannot post the meeting link");
            Some(false)
        }
    }
}

/// List rooms
///
/// Rooms everyone here can see, newest first. `status=live` lists rooms with people in them now.
#[utoipa::path(get, path = "/api/v1/meet/rooms", operation_id = "meet.rooms_list", tag = "meet",
    params(ListParams), responses((status = 200, description = "A page of rooms", body = RoomPage)))]
async fn list_rooms(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<ListParams>,
) -> Result<Json<RoomPage>> {
    actor.require(READ)?;
    let query = ListQuery {
        limit: params.limit,
        cursor: params.cursor,
    };
    let domain = service::saved(&state).await?.domain;
    let live = live_rooms(&state, domain.as_deref()).await;
    let when = params.status.map(|filter| match filter {
        RoomFilter::Live => When::Live,
        RoomFilter::Scheduled => When::Scheduled,
        RoomFilter::Ended => When::Ended,
    });
    let at = now();
    let filter = Filter {
        when,
        now: at,
        live: live
            .iter()
            .flatten()
            .filter(|(_, count)| **count > 0)
            .map(|(name, _)| name.clone())
            .collect(),
        after: query.cursor_key()?,
        fetch: query.fetch(),
    };
    let rows = store::list(state.db()?.pool(), &filter).await?;
    let page = Page::from_rows(rows, &query, |row| (row.created_at, row.id))?;
    Ok(Json(RoomPage {
        items: page
            .items
            .into_iter()
            .map(|row| view(row, domain.as_deref(), live.as_ref(), at))
            .collect(),
        next_cursor: page.next_cursor,
    }))
}

/// Create a room
///
/// The call itself starts when the first signed-in person joins. With `chat_channel`, the link is posted there as you.
#[utoipa::path(post, path = "/api/v1/meet/rooms", operation_id = "meet.rooms_create", tag = "meet",
    request_body = RoomCreate, responses((status = 201, description = "The room", body = RoomCreated)))]
async fn create_room(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<RoomCreate>,
) -> Result<(StatusCode, Json<RoomCreated>)> {
    actor.require(WRITE)?;
    let person = caller(&state, &actor).await?.id;
    let title = title(&body.title)?;
    let slug = match body.slug.clone() {
        Some(slug) if valid_room(&slug) => slug,
        Some(_) => {
            return Err(Error::field(
                "invalid_slug",
                "slug",
                "Use 1 to 64 lowercase letters, digits, - and _",
            ));
        }
        None => slug_from(&title, &random_suffix()?),
    };
    check_times(body.starts_at, body.ends_at)?;
    let pool = state.db()?.pool();
    let row = store::insert(
        pool,
        &NewRoom {
            slug,
            title,
            created_by: person,
            guests_allowed: body.guests_allowed.unwrap_or(true),
            starts_at: body.starts_at,
            ends_at: body.ends_at,
        },
    )
    .await?;
    audit::record(
        pool,
        &actor,
        "meet.room_create",
        &format!("meet_room:{}", row.id),
        &json!({"slug": row.slug}),
    )
    .await?;
    let domain = service::saved(&state).await?.domain;
    let chat_posted = post_link(&state, person, &row, domain.as_deref(), &body).await;
    let room = view(row, domain.as_deref(), None, now());
    Ok((StatusCode::CREATED, Json(RoomCreated { room, chat_posted })))
}

/// Get a room
#[utoipa::path(get, path = "/api/v1/meet/rooms/{id}", operation_id = "meet.rooms_get", tag = "meet",
    params(("id" = Uuid, Path, description = "Room id")),
    responses((status = 200, description = "The room", body = Room)))]
async fn get_room(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Room>> {
    actor.require(READ)?;
    let row = store::get(state.db()?.pool(), id)
        .await?
        .ok_or_else(not_found)?;
    let domain = service::saved(&state).await?.domain;
    let live = live_rooms(&state, domain.as_deref()).await;
    Ok(Json(view(row, domain.as_deref(), live.as_ref(), now())))
}

/// Update a room
///
/// Change the title, the schedule or whether guests may join. Only whoever made the room, or an admin.
#[utoipa::path(patch, path = "/api/v1/meet/rooms/{id}", operation_id = "meet.rooms_update", tag = "meet",
    params(("id" = Uuid, Path, description = "Room id")), request_body = RoomUpdate,
    responses((status = 200, description = "The room", body = Room)))]
async fn update_room(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(body): Json<RoomUpdate>,
) -> Result<Json<Room>> {
    actor.require(WRITE)?;
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?.ok_or_else(not_found)?;
    may_change(&actor, &row)?;
    let title = body.title.as_deref().map(title).transpose()?;
    check_times(
        body.starts_at.unwrap_or(row.starts_at),
        body.ends_at.unwrap_or(row.ends_at),
    )?;
    let patch = Patch {
        title,
        guests_allowed: body.guests_allowed,
        starts_at: body.starts_at,
        ends_at: body.ends_at,
    };
    let row = store::update(pool, id, &patch)
        .await?
        .ok_or_else(not_found)?;
    audit::record(
        pool,
        &actor,
        "meet.room_update",
        &format!("meet_room:{id}"),
        &json!({"guests_allowed": row.guests_allowed}),
    )
    .await?;
    let domain = service::saved(&state).await?.domain;
    Ok(Json(view(row, domain.as_deref(), None, now())))
}

/// Delete a room
///
/// Links to it stop working; a call in progress goes on until people leave.
#[utoipa::path(delete, path = "/api/v1/meet/rooms/{id}", operation_id = "meet.rooms_delete", tag = "meet",
    params(("id" = Uuid, Path, description = "Room id")),
    responses((status = 204, description = "Deleted")))]
async fn delete_room(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require(WRITE)?;
    let pool = state.db()?.pool();
    let row = store::get(pool, id).await?.ok_or_else(not_found)?;
    may_change(&actor, &row)?;
    if !store::delete(pool, id).await? {
        return Err(not_found());
    }
    audit::record(
        pool,
        &actor,
        "meet.room_delete",
        &format!("meet_room:{id}"),
        &json!({"slug": row.slug}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Join a room
///
/// A personal link into the call, valid for an hour, that names you. Whoever made the room joins as moderator.
/// Open it yourself; do not share it. Takes a room id, or a room name such as the end of a chat call link.
#[utoipa::path(post, path = "/api/v1/meet/rooms/{id}/join", operation_id = "meet.join", tag = "meet",
    params(("id" = String, Path, description = "Room id or room name")),
    responses((status = 200, description = "Your link", body = JoinLink)))]
async fn join(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<JoinLink>> {
    actor.require(WRITE)?;
    let room = if let Ok(id) = Uuid::parse_str(&id) {
        store::get(state.db()?.pool(), id)
            .await?
            .ok_or_else(not_found)?
            .slug
    } else {
        checked_room(&id)?;
        id
    };
    let domain = domain_on(&state).await?;
    Ok(Json(mint(&state, &actor, &domain, &room).await?))
}

/// Invite people
///
/// Notifies people with an account here and returns the link to send everyone else.
#[utoipa::path(post, path = "/api/v1/meet/rooms/{id}/invite", operation_id = "meet.invite", tag = "meet",
    params(("id" = Uuid, Path, description = "Room id")), request_body = InviteRequest,
    responses((status = 200, description = "Who was told", body = Invited)))]
async fn invite(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(body): Json<InviteRequest>,
) -> Result<Json<Invited>> {
    actor.require(WRITE)?;
    let row = store::get(state.db()?.pool(), id)
        .await?
        .ok_or_else(not_found)?;
    let domain = domain_on(&state).await?;
    let host = caller(&state, &actor).await?;
    let mut people = body.people;
    let mut share_with = Vec::new();
    for email in body.emails {
        match omz_notify::person_by_email(&state, email.trim()).await {
            Some(person) => people.push(person),
            None => share_with.push(email),
        }
    }
    people.sort_unstable();
    people.dedup();
    let mut notified = Vec::new();
    for person in people {
        let mut note = Notification::new(
            Kind::Module,
            format!("{} invited you to a meeting", host.name),
            row.title.clone(),
            format!("{JOIN_PAGE}{}", row.slug),
        );
        note.actor = Some(host.id);
        if omz_notify::send(&state, person, note).await.is_some() {
            notified.push(person);
        }
    }
    Ok(Json(Invited {
        link: link_of(&domain, &row.slug),
        notified,
        share_with,
    }))
}

async fn current_status(state: &AppState, actor: &Actor) -> Result<MeetStatus> {
    let kept: Saved = service::saved(state).await?;
    let health = service::health(state).await;
    let endpoints = service::endpoints(state).await;
    let http = state.http();
    let web = match endpoint(&endpoints, WEB) {
        Some(addr) => live::answers(http, addr, "/").await,
        None => false,
    };
    let bridge = match endpoint(&endpoints, COLIBRI) {
        Some(addr) => live::answers(http, addr, "/about/health").await,
        None => false,
    };
    let jicofo_stats = match endpoint(&endpoints, JICOFO) {
        Some(addr) => live::fetch(http, addr, "/stats").await,
        None => None,
    };
    let count = |key: &str| {
        jicofo_stats
            .as_ref()
            .and_then(|stats| stats.get(key))
            .and_then(serde_json::Value::as_u64)
    };
    let advice = if actor.can(ADMIN) {
        firewall::advice(&firewall::probe(health).await, kept.turn.into())
    } else {
        Vec::new()
    };
    Ok(MeetStatus {
        enabled: kept.domain.is_some(),
        url: kept
            .domain
            .as_deref()
            .map(|domain| format!("https://meet.{domain}")),
        domain: kept.domain,
        service: health.into(),
        web,
        bridge,
        conferences: count("conferences"),
        participants: count("participants"),
        media_port: MEDIA_PORT,
        turn: kept.turn,
        advertise_ips: kept.advertise_ips,
        advice,
    })
}

/// Meeting service status
///
/// Whether meetings are on, the health of the web app and the video bridge, calls in progress and firewall advice.
#[utoipa::path(get, path = "/api/v1/meet/status", operation_id = "meet.status", tag = "meet",
    responses((status = 200, description = "The status", body = MeetStatus)))]
async fn status(State(state): State<AppState>, actor: Actor) -> Result<Json<MeetStatus>> {
    actor.require(READ)?;
    Ok(Json(current_status(&state, &actor).await?))
}

/// Turn meetings on
///
/// Starts the meeting service at `meet.<domain>` and points chat's video call button at it. Needs a domain.
/// Can take a few minutes the first time, while the images download.
#[utoipa::path(post, path = "/api/v1/meet/enable", operation_id = "meet.enable", tag = "meet",
    request_body = EnableRequest,
    responses((status = 200, description = "The status", body = MeetStatus)))]
async fn enable(
    State(state): State<AppState>,
    actor: Actor,
    body: Option<Json<EnableRequest>>,
) -> Result<Json<MeetStatus>> {
    actor.require(ADMIN)?;
    let body = body.map_or_default(|Json(body)| body);
    let mut kept = service::saved(&state).await?;
    if let Some(turn) = body.turn {
        kept.turn = turn;
    }
    if let Some(ips) = body.advertise_ips {
        kept.advertise_ips = ips;
    }
    service::save(&state, &kept).await?;
    let setup = omz_setup::running().ok_or(MeetError::NoSetup)?;
    let domain = setup.current_domain().ok_or(MeetError::NoDomain)?;
    service::turn_on(&state, &domain, setup.address()).await?;
    audit::record(
        state.db()?.pool(),
        &actor,
        "meet.enable",
        "meet",
        &json!({"domain": domain}),
    )
    .await?;
    Ok(Json(current_status(&state, &actor).await?))
}

/// Turn meetings off
///
/// Stops the meeting service and removes `meet.<domain>`. Room records stay.
#[utoipa::path(post, path = "/api/v1/meet/disable", operation_id = "meet.disable", tag = "meet",
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The status", body = MeetStatus)))]
async fn disable(State(state): State<AppState>, actor: Actor) -> Result<Json<MeetStatus>> {
    actor.require(ADMIN)?;
    service::turn_off(&state).await?;
    audit::record(
        state.db()?.pool(),
        &actor,
        "meet.disable",
        "meet",
        &json!({}),
    )
    .await?;
    Ok(Json(current_status(&state, &actor).await?))
}

fn checked_room(room: &str) -> Result<()> {
    if valid_room(room) {
        Ok(())
    } else {
        Err(invalid("invalid_room", "not a meeting room name"))
    }
}

/// Jitsi's log-in button (`TOKEN_AUTH_URL`): signed in, on to the call as yourself; else to sign-in first.
async fn auth(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<AuthQuery>,
) -> Result<Response> {
    checked_room(&query.room)?;
    if !actor.can(WRITE) {
        return Ok(Redirect::to(&format!("{JOIN_PAGE}{}", query.room)).into_response());
    }
    let domain = domain_on(&state).await?;
    let link = mint(&state, &actor, &domain, &query.room).await?;
    Ok(Redirect::to(&link.url).into_response())
}

/// The shared link `/meet/<room>`: signed in, on to the call as yourself; else in as a guest,
/// or to sign-in when the room keeps guests out.
async fn link(
    State(state): State<AppState>,
    actor: Actor,
    Path(room): Path<String>,
) -> Result<Response> {
    checked_room(&room)?;
    let Some(domain) = service::saved(&state).await?.domain else {
        return Ok(Redirect::to("/meetings").into_response());
    };
    if actor.can(WRITE) {
        let link = mint(&state, &actor, &domain, &room).await?;
        return Ok(Redirect::to(&link.url).into_response());
    }
    let guests = match store::named(state.db()?.pool(), &room).await? {
        Named::Room(row) => row.guests_allowed,
        Named::Unknown => true,
        Named::Deleted => return Err(not_found()),
    };
    let target = if guests {
        room_url(&domain, &room)
    } else {
        format!("{JOIN_PAGE}{room}")
    };
    Ok(Redirect::to(&target).into_response())
}
