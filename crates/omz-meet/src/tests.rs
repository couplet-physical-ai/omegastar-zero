use std::env;
use std::net::IpAddr;
use std::str::FromStr;

use axum::body::{Body, to_bytes};
use axum::http::header::{CONTENT_TYPE, LOCATION};
use axum::http::{Method, Request, Response, StatusCode};
use chrono::{Duration, Utc};
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db, Error, settings};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use crate::handlers::{room_status, slug_from, title};
use crate::model::RoomStatus;
use crate::secrets::Secrets;
use crate::service::{STATE, Saved};
use crate::store::RoomRow;
use crate::token::{Claims, valid_room, verify};
use crate::{MeetError, spec};

struct TempDb {
    admin: PgPool,
    name: String,
    url: String,
}

impl TempDb {
    async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_meet_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);
        Some(Self {
            admin,
            name,
            url: url.to_string(),
        })
    }

    async fn drop(self) {
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

/// The server state on a fresh database, with its data directory in `dir`.
async fn attached(url: &str, dir: &tempfile::TempDir) -> AppState {
    let config = Config {
        data_dir: dir.path().to_owned(),
        ..Config::default()
    };
    let state = AppState::new(config, vec![spec()], setup_authenticator).unwrap();
    state
        .attach_db(Db::connect(url).await.unwrap())
        .await
        .unwrap();
    state
}

fn user(id: Uuid, roles: &[&str]) -> Actor {
    Actor::User {
        id,
        email: format!("{}@example.test", id.simple()),
        roles: roles.iter().map(|role| (*role).to_owned()).collect(),
    }
}

async fn send(
    state: &AppState,
    actor: &Actor,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> Response<Body> {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header(CONTENT_TYPE, "application/json");
    }
    let body = body.map_or_else(Body::empty, |value| Body::from(value.to_string()));
    let mut request = builder.body(body).unwrap();
    request.extensions_mut().insert(actor.clone());
    (spec().routes)(state.clone())
        .oneshot(request)
        .await
        .unwrap()
}

async fn call(
    state: &AppState,
    actor: &Actor,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let response = send(state, actor, method, uri, body).await;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn location(state: &AppState, actor: &Actor, uri: &str) -> String {
    let response = send(state, actor, Method::GET, uri, None).await;
    assert!(
        response.status().is_redirection(),
        "{uri}: {}",
        response.status()
    );
    response.headers()[LOCATION].to_str().unwrap().to_owned()
}

async fn turn_on(state: &AppState, domain: &str) {
    let saved = Saved {
        domain: Some(domain.to_owned()),
        ..Saved::default()
    };
    settings::set(state.db().unwrap().pool(), STATE, &saved)
        .await
        .unwrap();
}

/// The claims of the token in a join URL.
fn claims_of(url: &str, dir: &tempfile::TempDir) -> Claims {
    let token = url.split_once("?jwt=").unwrap().1;
    let secrets = Secrets::load_or_create(dir.path()).unwrap();
    verify(token, secrets.jwt.as_bytes(), Utc::now().timestamp()).unwrap()
}

fn operation_ids(doc: &OpenApi) -> Vec<(String, String)> {
    let mut list = Vec::new();
    for (path, item) in &doc.paths.paths {
        for (method, operation) in [
            ("get", item.get.as_ref()),
            ("post", item.post.as_ref()),
            ("patch", item.patch.as_ref()),
            ("delete", item.delete.as_ref()),
        ] {
            if let Some(operation) = operation {
                list.push((
                    operation.operation_id.clone().unwrap_or_default(),
                    format!("{} {path}", method.to_uppercase()),
                ));
            }
        }
    }
    list.sort();
    list
}

#[test]
fn the_module_documents_every_meet_operation() {
    let doc = (spec().openapi)();
    let ops: Vec<(String, String)> = operation_ids(&doc);
    let expected: Vec<(String, String)> = [
        ("meet.disable", "POST /api/v1/meet/disable"),
        ("meet.enable", "POST /api/v1/meet/enable"),
        ("meet.invite", "POST /api/v1/meet/rooms/{id}/invite"),
        ("meet.join", "POST /api/v1/meet/rooms/{id}/join"),
        ("meet.rooms_create", "POST /api/v1/meet/rooms"),
        ("meet.rooms_delete", "DELETE /api/v1/meet/rooms/{id}"),
        ("meet.rooms_get", "GET /api/v1/meet/rooms/{id}"),
        ("meet.rooms_list", "GET /api/v1/meet/rooms"),
        ("meet.rooms_update", "PATCH /api/v1/meet/rooms/{id}"),
        ("meet.status", "GET /api/v1/meet/status"),
    ]
    .iter()
    .map(|(id, route)| ((*id).to_owned(), (*route).to_owned()))
    .collect();
    assert_eq!(ops, expected);
    let json = serde_json::to_value(&doc).unwrap();
    assert_eq!(
        json["paths"]["/api/v1/meet/disable"]["post"]["x-omz-destructive"],
        true
    );
    assert!(json["paths"]["/api/v1/meet/auth"].is_null());
    assert_eq!(spec().id, "meet");
    assert_eq!(spec().name, "Meetings");
    assert!(spec().default_enabled);
}

fn row(starts: Option<i64>, ends: Option<i64>) -> RoomRow {
    let now = Utc::now();
    RoomRow {
        id: Uuid::now_v7(),
        slug: "weekly".to_owned(),
        title: "Weekly".to_owned(),
        created_by: Uuid::now_v7(),
        guests_allowed: true,
        starts_at: starts.map(|m| now + Duration::minutes(m)),
        ends_at: ends.map(|m| now + Duration::minutes(m)),
        created_at: now,
        updated_at: now,
    }
}

#[test]
fn rooms_are_live_while_people_are_in_them_else_follow_their_schedule() {
    let now = Utc::now();
    assert_eq!(room_status(&row(None, None), now, None), RoomStatus::Open);
    assert_eq!(
        room_status(&row(None, None), now, Some(0)),
        RoomStatus::Open
    );
    assert_eq!(
        room_status(&row(Some(30), None), now, None),
        RoomStatus::Scheduled
    );
    assert_eq!(
        room_status(&row(Some(-30), Some(-1)), now, None),
        RoomStatus::Ended
    );
    assert_eq!(
        room_status(&row(Some(-30), Some(30)), now, None),
        RoomStatus::Open
    );
    assert_eq!(
        room_status(&row(Some(30), None), now, Some(2)),
        RoomStatus::Live
    );
    assert_eq!(
        room_status(&row(None, Some(-1)), now, Some(1)),
        RoomStatus::Live
    );
    let edge = row(Some(0), Some(0));
    assert_eq!(
        room_status(&edge, edge.ends_at.unwrap(), None),
        RoomStatus::Ended
    );
    let start = row(Some(0), None);
    assert_eq!(
        room_status(&start, start.starts_at.unwrap(), None),
        RoomStatus::Open
    );
}

#[test]
fn room_names_come_from_titles_and_stay_valid() {
    assert_eq!(
        slug_from("Weekly Ops sync!", "a1b2c3"),
        "weekly-ops-sync-a1b2c3"
    );
    assert_eq!(
        slug_from("  Ünïcode -- Café  ", "a1b2c3"),
        "n-code-caf-a1b2c3"
    );
    assert_eq!(slug_from("!!!", "a1b2c3"), "a1b2c3");
    let long = slug_from(&"word ".repeat(40), "a1b2c3");
    assert_eq!(long.len(), 64);
    assert!(valid_room(&long));
    assert!(long.ends_with("-a1b2c3"));
    assert!(!long.contains("--"));
    assert_eq!(title("  Standup ").unwrap(), "Standup");
    assert!(title("   ").is_err());
    assert!(title(&"x".repeat(201)).is_err());
    assert_eq!(title(&"é".repeat(200)).unwrap().chars().count(), 200);
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one story per test: the requests read in the order a person makes them"
)]
async fn rooms_can_be_made_read_changed_and_deleted_by_their_maker() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let state = attached(&temp.url, &dir).await;
    let (ada_id, bob_id) = (Uuid::now_v7(), Uuid::now_v7());
    let ada = user(ada_id, &["meet:read", "meet:write"]);
    let bob = user(bob_id, &["meet:read", "meet:write"]);
    let reader = user(Uuid::now_v7(), &["meet:read"]);
    let admin = user(Uuid::now_v7(), &["admin"]);

    let (status, made) = call(
        &state,
        &ada,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": " Weekly ops "})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["title"], "Weekly ops");
    let slug = made["slug"].as_str().unwrap().to_owned();
    assert!(
        slug.starts_with("weekly-ops-") && slug.len() == "weekly-ops-".len() + 6,
        "{slug}"
    );
    assert_eq!(made["created_by"], json!(ada_id));
    assert_eq!(made["guests_allowed"], true);
    assert_eq!(made["link"], Value::Null);
    assert_eq!(made["chat_posted"], Value::Null);
    assert_eq!(made["status"], "open");
    let id = made["id"].as_str().unwrap().to_owned();

    let (status, _) = call(
        &state,
        &reader,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "x"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, body) = call(
        &state,
        &Actor::Anonymous,
        Method::GET,
        "/api/v1/meet/rooms",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    for (body, code) in [
        (json!({"title": "x", "slug": "Bad Name"}), "invalid_slug"),
        (json!({"title": ""}), "invalid_title"),
        (
            json!({"title": "x", "starts_at": "2030-01-01T10:00:00Z", "ends_at": "2030-01-01T09:00:00Z"}),
            "invalid_schedule",
        ),
    ] {
        let (status, reply) =
            call(&state, &ada, Method::POST, "/api/v1/meet/rooms", Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{reply}");
        assert_eq!(reply["error"]["code"], code, "{reply}");
    }
    let (status, _) = call(
        &state,
        &ada,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "x", "color": "red"})),
    )
    .await;
    assert!(status.is_client_error());
    let (status, reply) = call(
        &state,
        &bob,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "Other", "slug": slug})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{reply}");
    assert_eq!(reply["error"]["code"], "slug_taken");

    let (status, got) = call(
        &state,
        &reader,
        Method::GET,
        &format!("/api/v1/meet/rooms/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(got["slug"], json!(slug));
    let (status, _) = call(
        &state,
        &reader,
        Method::GET,
        &format!("/api/v1/meet/rooms/{}", Uuid::now_v7()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let path = format!("/api/v1/meet/rooms/{id}");
    let (status, _) = call(
        &state,
        &bob,
        Method::PATCH,
        &path,
        Some(json!({"title": "Mine now"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, changed) = call(&state, &ada, Method::PATCH, &path, Some(json!({"title": "Weekly ops (Tue)", "guests_allowed": false, "starts_at": "2030-01-01T09:00:00Z", "ends_at": "2030-01-01T10:00:00Z"}))).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["title"], "Weekly ops (Tue)");
    assert_eq!(changed["guests_allowed"], false);
    assert_eq!(changed["status"], "scheduled");
    let (status, reply) = call(
        &state,
        &ada,
        Method::PATCH,
        &path,
        Some(json!({"ends_at": "2029-12-31T00:00:00Z"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{reply}");
    let (status, cleared) = call(
        &state,
        &admin,
        Method::PATCH,
        &path,
        Some(json!({"starts_at": null})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{cleared}");
    assert_eq!(cleared["starts_at"], Value::Null);
    assert_eq!(cleared["ends_at"], "2030-01-01T10:00:00Z");
    assert_eq!(cleared["title"], "Weekly ops (Tue)");
    assert_eq!(cleared["guests_allowed"], false);

    let (status, _) = call(&state, &bob, Method::DELETE, &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&state, &ada, Method::DELETE, &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&state, &ada, Method::DELETE, &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&state, &ada, Method::GET, &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(
        &state,
        &ada,
        Method::PATCH,
        &path,
        Some(json!({"title": "back"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, again) = call(
        &state,
        &bob,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "Again", "slug": slug})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{again}");

    let audit: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM omz.audit_log WHERE action LIKE 'meet.%' ORDER BY id",
    )
    .fetch_all(state.db().unwrap().pool())
    .await
    .unwrap();
    assert_eq!(
        audit,
        [
            "meet.room_create",
            "meet.room_update",
            "meet.room_update",
            "meet.room_delete",
            "meet.room_create"
        ]
    );
    temp.drop().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one story per test: the requests read in the order a person makes them"
)]
async fn lists_page_newest_first_and_filter_by_schedule() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let state = attached(&temp.url, &dir).await;
    let ada = user(Uuid::now_v7(), &["meet:write", "meet:read"]);
    let soon = (Utc::now() + Duration::hours(2)).to_rfc3339();
    let gone = (Utc::now() - Duration::hours(1)).to_rfc3339();
    let long_ago = (Utc::now() - Duration::hours(3)).to_rfc3339();
    for body in [
        json!({"title": "Open", "slug": "open"}),
        json!({"title": "Later", "slug": "later", "starts_at": soon}),
        json!({"title": "Done", "slug": "done", "starts_at": long_ago, "ends_at": gone}),
    ] {
        let (status, reply) =
            call(&state, &ada, Method::POST, "/api/v1/meet/rooms", Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{reply}");
    }
    let slugs = |page: &Value| -> Vec<String> {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["slug"].as_str().unwrap().to_owned())
            .collect()
    };
    let (_, all) = call(&state, &ada, Method::GET, "/api/v1/meet/rooms", None).await;
    assert_eq!(slugs(&all), ["done", "later", "open"]);
    assert_eq!(all["next_cursor"], Value::Null);
    assert_eq!(all["items"][0]["status"], "ended");
    assert_eq!(all["items"][0]["participants"], Value::Null);
    let (_, first) = call(
        &state,
        &ada,
        Method::GET,
        "/api/v1/meet/rooms?limit=2",
        None,
    )
    .await;
    assert_eq!(slugs(&first), ["done", "later"]);
    let cursor = first["next_cursor"].as_str().unwrap();
    let (_, second) = call(
        &state,
        &ada,
        Method::GET,
        &format!("/api/v1/meet/rooms?limit=2&cursor={cursor}"),
        None,
    )
    .await;
    assert_eq!(slugs(&second), ["open"]);
    assert_eq!(second["next_cursor"], Value::Null);
    let (_, scheduled) = call(
        &state,
        &ada,
        Method::GET,
        "/api/v1/meet/rooms?status=scheduled",
        None,
    )
    .await;
    assert_eq!(slugs(&scheduled), ["later"]);
    let (_, ended) = call(
        &state,
        &ada,
        Method::GET,
        "/api/v1/meet/rooms?status=ended",
        None,
    )
    .await;
    assert_eq!(slugs(&ended), ["done"]);
    let (_, live) = call(
        &state,
        &ada,
        Method::GET,
        "/api/v1/meet/rooms?status=live",
        None,
    )
    .await;
    assert_eq!(slugs(&live).len(), 0);
    let (status, _) = call(
        &state,
        &ada,
        Method::GET,
        "/api/v1/meet/rooms?cursor=nonsense",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    temp.drop().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one story per test: the requests read in the order a person makes them"
)]
async fn joining_signs_a_token_that_names_the_caller() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let state = attached(&temp.url, &dir).await;
    let (ada_id, bob_id) = (Uuid::now_v7(), Uuid::now_v7());
    let ada = user(ada_id, &["meet:read", "meet:write"]);
    let bob = user(bob_id, &["meet:read", "meet:write"]);
    let (_, made) = call(
        &state,
        &ada,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "Planning", "slug": "planning"})),
    )
    .await;
    let id = made["id"].as_str().unwrap().to_owned();
    let join = format!("/api/v1/meet/rooms/{id}/join");

    let (status, reply) = call(&state, &ada, Method::POST, &join, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{reply}");
    assert_eq!(reply["error"]["code"], "no_domain");
    assert!(
        reply["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("omzero meet enable")
    );

    turn_on(&state, "work.example.com").await;
    let (status, link) = call(&state, &ada, Method::POST, &join, None).await;
    assert_eq!(status, StatusCode::OK, "{link}");
    let url = link["url"].as_str().unwrap();
    assert!(
        url.starts_with("https://meet.work.example.com/planning?jwt="),
        "{url}"
    );
    assert_eq!(link["moderator"], true);
    assert_eq!(link["room"], "planning");
    let claims = claims_of(url, &dir);
    assert_eq!(claims.room, "planning");
    assert_eq!(claims.iss, "omz");
    assert_eq!(claims.aud, "jitsi");
    assert_eq!(claims.sub, "meet.jitsi");
    assert_eq!(claims.exp - claims.iat, 3600);
    assert_eq!(claims.context.user.id, ada_id.to_string());
    assert_eq!(
        claims.context.user.email,
        format!("{}@example.test", ada_id.simple())
    );
    assert!(claims.context.user.moderator);
    assert!(!claims.context.features.recording);

    let (status, link) = call(&state, &bob, Method::POST, &join, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(link["moderator"], false);
    let claims = claims_of(link["url"].as_str().unwrap(), &dir);
    assert_eq!(claims.context.user.id, bob_id.to_string());
    assert!(!claims.context.user.moderator);

    let (status, got) = call(
        &state,
        &bob,
        Method::GET,
        &format!("/api/v1/meet/rooms/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(got["link"], "https://work.example.com/meet/planning");

    let key = Actor::ApiKey {
        key_id: Uuid::now_v7(),
        owner: bob_id,
        scopes: vec!["meet:write".to_owned()],
    };
    let (status, link) = call(&state, &key, Method::POST, &join, None).await;
    assert_eq!(status, StatusCode::OK, "{link}");
    assert_eq!(
        claims_of(link["url"].as_str().unwrap(), &dir)
            .context
            .user
            .id,
        bob_id.to_string()
    );
    let (status, reply) = call(&state, &Actor::LocalRoot, Method::POST, &join, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{reply}");
    assert_eq!(reply["error"]["code"], "person_required");
    let (status, _) = call(
        &state,
        &user(Uuid::now_v7(), &["meet:read"]),
        Method::POST,
        &join,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    temp.drop().await;
}

#[tokio::test]
async fn links_send_people_in_as_themselves_guests_by_link_and_others_to_sign_in() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let state = attached(&temp.url, &dir).await;
    let ada_id = Uuid::now_v7();
    let ada = user(ada_id, &["meet:read", "meet:write"]);
    let guest = Actor::Anonymous;

    assert_eq!(location(&state, &guest, "/meet/standup").await, "/meetings");
    turn_on(&state, "work.example.com").await;
    let (_, closed) = call(
        &state,
        &ada,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "Board", "slug": "board", "guests_allowed": false})),
    )
    .await;
    let (_, open) = call(
        &state,
        &ada,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "Standup", "slug": "standup"})),
    )
    .await;
    assert_eq!(open["link"], "https://work.example.com/meet/standup");

    assert_eq!(
        location(&state, &guest, "/meet/standup").await,
        "https://meet.work.example.com/standup"
    );
    assert_eq!(
        location(&state, &guest, "/meet/board").await,
        "/meetings?join=board"
    );
    assert_eq!(
        location(&state, &guest, "/meet/123456789012345").await,
        "https://meet.work.example.com/123456789012345"
    );
    let mine = location(&state, &ada, "/meet/board").await;
    assert!(
        mine.starts_with("https://meet.work.example.com/board?jwt="),
        "{mine}"
    );
    assert_eq!(claims_of(&mine, &dir).context.user.id, ada_id.to_string());
    let chat_call = location(&state, &ada, "/meet/123456789012345").await;
    assert!(claims_of(&chat_call, &dir).context.user.moderator);

    assert_eq!(
        location(&state, &guest, "/api/v1/meet/auth?room=board").await,
        "/meetings?join=board"
    );
    let signed = location(&state, &ada, "/api/v1/meet/auth?room=board").await;
    assert_eq!(claims_of(&signed, &dir).room, "board");

    let (status, _) = call(&state, &guest, Method::GET, "/meet/Not%20A%20Room", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(
        &state,
        &guest,
        Method::GET,
        "/api/v1/meet/auth?room=..%2Fetc",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let id = closed["id"].as_str().unwrap();
    let (status, _) = call(
        &state,
        &ada,
        Method::DELETE,
        &format!("/api/v1/meet/rooms/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&state, &guest, Method::GET, "/meet/board", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, reply) = call(&state, &ada, Method::GET, "/meet/board", None).await;
    assert_eq!(status, StatusCode::GONE, "{reply}");
    assert_eq!(reply["error"]["code"], "meeting_deleted");
    temp.drop().await;
}

#[tokio::test]
async fn invites_return_the_link_and_who_to_send_it_to() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let state = attached(&temp.url, &dir).await;
    let ada = user(Uuid::now_v7(), &["meet:read", "meet:write"]);
    let (_, made) = call(
        &state,
        &ada,
        Method::POST,
        "/api/v1/meet/rooms",
        Some(json!({"title": "Review", "slug": "review"})),
    )
    .await;
    let path = format!("/api/v1/meet/rooms/{}/invite", made["id"].as_str().unwrap());
    let (status, reply) = call(
        &state,
        &ada,
        Method::POST,
        &path,
        Some(json!({"emails": ["x@example.test"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{reply}");
    turn_on(&state, "work.example.com").await;
    let (status, invited) = call(
        &state,
        &ada,
        Method::POST,
        &path,
        Some(json!({"emails": ["guest@example.test"], "people": [Uuid::now_v7()]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{invited}");
    assert_eq!(invited["link"], "https://work.example.com/meet/review");
    assert_eq!(invited["share_with"], json!(["guest@example.test"]));
    assert_eq!(invited["notified"], json!([]));
    temp.drop().await;
}

#[tokio::test]
async fn turning_meetings_on_needs_an_admin_and_a_running_server() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let state = attached(&temp.url, &dir).await;
    let member = user(Uuid::now_v7(), &["meet:read", "meet:write"]);
    let (status, _) = call(&state, &member, Method::POST, "/api/v1/meet/enable", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&state, &member, Method::POST, "/api/v1/meet/disable", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let admin = user(Uuid::now_v7(), &["admin"]);
    let (status, reply) = call(
        &state,
        &admin,
        Method::POST,
        "/api/v1/meet/enable",
        Some(json!({"turn": true, "advertise_ips": ["198.51.100.7"]})),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{reply}");
    let kept: Saved = settings::get(state.db().unwrap().pool(), STATE)
        .await
        .unwrap()
        .unwrap();
    assert!(kept.turn);
    assert_eq!(
        kept.advertise_ips,
        ["198.51.100.7".parse::<IpAddr>().unwrap()]
    );
    assert_eq!(kept.domain, None);

    let (status, off) = call(&state, &member, Method::GET, "/api/v1/meet/status", None).await;
    assert_eq!(status, StatusCode::OK, "{off}");
    assert_eq!(off["enabled"], false);
    assert_eq!(off["url"], Value::Null);
    assert_eq!(off["media_port"], 10000);
    assert_eq!(off["turn"], true);
    assert_eq!(off["advice"], json!([]));
    turn_on(&state, "work.example.com").await;
    let (_, on) = call(&state, &admin, Method::GET, "/api/v1/meet/status", None).await;
    assert_eq!(on["enabled"], true);
    assert_eq!(on["url"], "https://meet.work.example.com");
    assert!(
        on["advice"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a.as_str().unwrap().contains("UDP port 10000"))
    );
    assert!(matches!(
        Error::from(MeetError::NoDomain),
        Error::Domain { .. }
    ));
    temp.drop().await;
}
