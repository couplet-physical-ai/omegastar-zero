use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tokio::sync::broadcast::Receiver;
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use super::{DocsEvent, events};
use crate::m3::comments::{self, NewComment};
use crate::m3::search::fixture::{ANA, BO, RW, TestDb, person, user};

fn request(method: &str, path: &str, body: Option<&Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    builder
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap()
}

// Every event published so far, as (type, op, page or comment id).
fn drain(rx: &mut Receiver<DocsEvent>) -> Vec<(&'static str, &'static str, Option<Uuid>)> {
    let mut seen = Vec::new();
    while let Ok(event) = rx.try_recv() {
        seen.push(match event {
            DocsEvent::Tree { op, page_id, .. } => ("tree", op, page_id),
            DocsEvent::Page { op, page_id, .. } => ("page", op, Some(page_id)),
            DocsEvent::Comment { op, comment_id, .. } => ("comment", op, Some(comment_id)),
            DocsEvent::Space { op, .. } => ("space", op, None),
            DocsEvent::Purged { page_id, .. } => ("purged", "deleted", Some(page_id)),
            DocsEvent::Notification { .. } => ("notification", "", None),
        });
    }
    seen
}

async fn ok(db: &TestDb, req: Request<Body>) -> Value {
    let at = format!("{} {}", req.method(), req.uri());
    let (status, body) = db.call(user(ANA, &RW), req).await;
    assert!(status.is_success(), "{at}: {status} {body}");
    body
}

fn id(body: &Value) -> Uuid {
    Uuid::parse_str(body["id"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn each_tree_page_and_space_write_publishes_its_event_after_commit() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    db.space("ENG", &[(&person(ANA), 4), (&person(BO), 1)])
        .await;
    let mut rx = events(&db.state).subscribe();
    let page = page_writes(&db, &mut rx).await;
    trash_writes(&db, &mut rx, page).await;
    space_writes(&db, &mut rx).await;
    db.close().await;
}

async fn send(db: &TestDb, method: &str, path: &str, body: Option<Value>) -> Value {
    ok(db, request(method, path, body.as_ref())).await
}

async fn page_writes(db: &TestDb, rx: &mut Receiver<DocsEvent>) -> Uuid {
    let new = json!({"space_key": "ENG", "title": "Plan"});
    let page = id(&send(db, "POST", "/api/v1/docs/pages", Some(new)).await);
    assert_eq!(drain(rx), vec![("tree", "created", Some(page))]);
    let at = format!("/api/v1/docs/pages/{page}");
    let rename = json!({"title": "Plan B"});
    send(db, "PATCH", &at, Some(rename.clone())).await;
    let renamed = vec![
        ("tree", "renamed", Some(page)),
        ("page", "meta", Some(page)),
    ];
    assert_eq!(drain(rx), renamed);
    let refused = request("PATCH", &at, Some(&rename));
    let (status, _) = db.call(user(BO, &RW), refused).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(drain(rx).is_empty(), "a refused write publishes nothing");
    let copy = send(db, "POST", &format!("{at}/copy"), Some(json!({}))).await;
    assert_eq!(drain(rx), vec![("tree", "created", Some(id(&copy)))]);
    let space = json!({"key": "OPS", "name": "Ops"});
    send(db, "POST", "/api/v1/docs/spaces", Some(space)).await;
    assert_eq!(drain(rx), vec![("space", "created", None)]);
    let moved = json!({"space_key": "OPS"});
    send(db, "POST", &format!("{at}/move"), Some(moved)).await;
    let both = vec![("tree", "moved", Some(page)), ("tree", "moved", Some(page))];
    assert_eq!(drain(rx), both, "the space it left and the one it entered");
    page
}

async fn trash_writes(db: &TestDb, rx: &mut Receiver<DocsEvent>, page: Uuid) {
    let at = format!("/api/v1/docs/pages/{page}");
    send(db, "DELETE", &at, None).await;
    assert_eq!(drain(rx), vec![("tree", "trashed", Some(page))]);
    send(db, "POST", &format!("{at}/restore"), Some(json!({}))).await;
    assert_eq!(drain(rx), vec![("tree", "restored", Some(page))]);
    send(db, "DELETE", &at, None).await;
    drain(rx);
    send(db, "DELETE", &format!("{at}/forever"), None).await;
    assert_eq!(drain(rx), vec![("purged", "deleted", Some(page))]);
}

async fn space_writes(db: &TestDb, rx: &mut Receiver<DocsEvent>) {
    let patch = json!({"name": "Operations"});
    send(db, "PATCH", "/api/v1/docs/spaces/OPS", Some(patch.clone())).await;
    send(db, "PATCH", "/api/v1/docs/spaces/OPS", Some(patch)).await;
    assert_eq!(
        drain(rx),
        vec![("space", "updated", None)],
        "an update that changes nothing publishes nothing"
    );
    send(db, "DELETE", "/api/v1/docs/spaces/OPS?confirm=OPS", None).await;
    assert_eq!(drain(rx), vec![("space", "deleted", None)]);
}

#[tokio::test]
async fn comment_and_reaction_writes_publish_comment_and_page_events() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 4)]).await;
    let page = db.page(&eng, "Plan", "words").await;
    let mut rx = events(&db.state).subscribe();
    let ana = db.caller(ANA, &RW).await;
    let first = NewComment {
        id: None,
        kind: None,
        body: json!("first"),
        parent_id: None,
        anchor: None,
    };
    let comment = comments::create(&db.state, &ana, page, first)
        .await
        .unwrap()
        .id;
    comments::resolve(&db.state, &ana, comment).await.unwrap();
    comments::resolve(&db.state, &ana, comment).await.unwrap();
    let react = json!({"target_kind": "comment", "target_id": comment, "emoji": "+1"});
    ok(&db, request("PUT", "/api/v1/docs/reactions", Some(&react))).await;
    ok(&db, request("PUT", "/api/v1/docs/reactions", Some(&react))).await;
    let on_page = json!({"target_kind": "page", "target_id": page, "emoji": "+1"});
    ok(
        &db,
        request("PUT", "/api/v1/docs/reactions", Some(&on_page)),
    )
    .await;
    ok(
        &db,
        request("DELETE", &format!("/api/v1/docs/comments/{comment}"), None),
    )
    .await;
    assert_eq!(
        drain(&mut rx),
        vec![
            ("comment", "created", Some(comment)),
            ("comment", "resolved", Some(comment)),
            ("comment", "reaction", Some(comment)),
            ("page", "reaction", Some(page)),
            ("comment", "deleted", Some(comment)),
        ],
        "a repeat that changes nothing publishes nothing"
    );
    db.close().await;
}

// The ops of every `page` event about `page` within `wait`.
async fn page_ops(rx: &mut Receiver<DocsEvent>, page: Uuid, wait: Duration) -> Vec<&'static str> {
    let mut ops = Vec::new();
    while let Ok(Ok(event)) = timeout(wait, rx.recv()).await {
        if let DocsEvent::Page { op, page_id, .. } = event
            && page_id == page
        {
            ops.push(op);
        }
    }
    ops
}

#[tokio::test]
async fn a_named_version_and_a_landed_restore_each_publish_a_version_event() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 4)]).await;
    let page = db.page(&eng, "Plan", "first words").await;
    let mut rx = events(&db.state).subscribe();
    let at = format!("/api/v1/docs/pages/{page}/versions");
    send(&db, "POST", &at, Some(json!({"label": "one"}))).await;
    assert_eq!(drain(&mut rx), vec![("page", "version", Some(page))]);
    let edit = json!({"format": "markdown", "content": "other words", "overwrite": true});
    let content = format!("/api/v1/docs/pages/{page}/content");
    send(&db, "PUT", &content, Some(edit)).await;
    drain(&mut rx);
    sleep(Duration::from_millis(500)).await;
    drain(&mut rx);
    send(&db, "POST", &format!("{at}/1/restore"), None).await;
    let ops = page_ops(&mut rx, page, Duration::from_secs(2)).await;
    assert_eq!(
        ops.iter().filter(|op| **op == "version").count(),
        1,
        "{ops:?}"
    );
    db.close().await;
}
