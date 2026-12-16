use std::future::ready;
use std::time::Duration;

use axum::body::{Body, BodyDataStream};
use axum::http::{HeaderMap, Request, StatusCode, header};
use futures_util::StreamExt as _;
use omz_core::auth::AuthFuture;
use omz_core::{AppState, Config, Error};
use serde_json::{Value, json};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use super::RevalidateEvery;
use crate::events::{DocsEvent, publish};
use crate::m3::search::fixture::{ANA, BO, CHEN, RW, TestDb, person, user};

const QUIET: Duration = Duration::from_millis(300);
const WAIT: Duration = Duration::from_secs(10);
const EVERY: Duration = Duration::from_millis(200);

type Frame = Option<(String, Value)>;

// `Test <person id>` is that person with read and write; any other credential is refused.
fn test_auth<'a>(_state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
    let person = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Test "))
        .and_then(|id| Uuid::parse_str(id).ok());
    Box::pin(ready(
        person.map(|id| user(id, &RW)).ok_or(Error::Unauthorized),
    ))
}

async fn open(db: &TestDb, who: Uuid, credential: &str) -> BodyDataStream {
    let request = Request::get("/api/v1/docs/events")
        .header(header::AUTHORIZATION, credential)
        .body(Body::empty())
        .unwrap();
    let response = db.respond(user(who, &RW), request).await;
    assert_eq!(response.status(), StatusCode::OK);
    let mut stream = response.into_body().into_data_stream();
    assert_eq!(next(&mut stream, WAIT).await.unwrap().0, "ready");
    stream
}

async fn next(stream: &mut BodyDataStream, wait: Duration) -> Frame {
    loop {
        let chunk = timeout(wait, stream.next()).await.ok()??.unwrap();
        let text = String::from_utf8(chunk.to_vec()).unwrap();
        let name = text.lines().find_map(|line| line.strip_prefix("event: "));
        let data = text.lines().find_map(|line| line.strip_prefix("data: "));
        if let (Some(name), Some(data)) = (name, data) {
            return Some((name.to_owned(), serde_json::from_str(data).unwrap()));
        }
    }
}

// True once the server ended the stream; false if it is still open after `WAIT`.
async fn ended(stream: &mut BodyDataStream) -> bool {
    loop {
        match timeout(WAIT, stream.next()).await {
            Ok(None) => return true,
            Ok(Some(_)) => {}
            Err(_) => return false,
        }
    }
}

#[expect(
    clippy::unnecessary_wraps,
    reason = "compared with what `next` answers"
)]
fn docs(data: Value) -> Frame {
    Some(("docs".to_owned(), data))
}

fn access(page: Option<Uuid>, space: Option<Uuid>, level: Option<&str>) -> Frame {
    docs(json!({"type":"access","page_id":page,"space_id":space,"my_level":level}))
}

fn tree(space: Uuid, page: Uuid, op: &'static str) -> DocsEvent {
    DocsEvent::Tree {
        space_id: space,
        space_key: "ENG".to_owned(),
        page_id: Some(page),
        op,
        tree_rev: 5,
    }
}

fn page_event(page: Uuid, space: Uuid) -> DocsEvent {
    DocsEvent::Page {
        page_id: page,
        space_id: space,
        op: "updated",
        content_rev: Some(2),
    }
}

#[tokio::test]
async fn an_access_change_tells_each_stream_its_new_level_or_its_loss_once() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 4), (&person(BO), 1)])
        .await;
    let open_page = db.page(&eng, "Open", "").await;
    let list = db.acl(&[(&person(ANA), 3), (&person(BO), 1)]).await;
    let narrow = db.page_in(&eng, list, None, ("Narrow", "")).await;
    let mut ana = open(&db, ANA, "").await;
    let mut bo = open(&db, BO, "").await;
    publish(&db.state, page_event(open_page, eng.id));
    publish(&db.state, page_event(narrow, eng.id));
    for _ in 0..2 {
        assert_eq!(next(&mut bo, WAIT).await.unwrap().1["type"], "page");
        assert_eq!(next(&mut ana, WAIT).await.unwrap().1["type"], "page");
    }

    db.exec(&format!(
        "UPDATE omz.docs_acl_grants SET level = 3 WHERE acl_id = '{}' AND principal = '{}'",
        eng.acl,
        person(BO)
    ))
    .await;
    publish(&db.state, tree(eng.id, open_page, "access"));
    assert_eq!(
        next(&mut bo, WAIT).await,
        access(Some(open_page), None, Some("edit"))
    );
    assert_eq!(
        next(&mut bo, WAIT).await,
        access(None, Some(eng.id), Some("edit"))
    );
    assert_eq!(next(&mut bo, WAIT).await.unwrap().1["op"], "access");
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["op"], "access");
    assert_eq!(
        next(&mut ana, QUIET).await,
        None,
        "ana's level is unchanged"
    );

    db.exec(&format!(
        "DELETE FROM omz.docs_acl_grants WHERE acl_id = '{list}' AND principal = '{}'",
        person(BO)
    ))
    .await;
    publish(&db.state, tree(eng.id, open_page, "access"));
    assert_eq!(next(&mut bo, WAIT).await.unwrap().1["op"], "access");
    assert_eq!(
        next(&mut bo, WAIT).await,
        access(Some(narrow), None, None),
        "the re-check finds a told page it can no longer see"
    );
    publish(&db.state, tree(eng.id, open_page, "access"));
    assert_eq!(next(&mut bo, WAIT).await.unwrap().1["op"], "access");
    assert_eq!(next(&mut bo, QUIET).await, None, "a loss is told once");

    db.exec(&format!(
        "DELETE FROM omz.docs_acl_grants WHERE acl_id = '{}' AND principal = '{}'",
        eng.acl,
        person(BO)
    ))
    .await;
    publish(&db.state, tree(eng.id, open_page, "moved"));
    assert_eq!(
        next(&mut bo, WAIT).await,
        access(Some(open_page), None, None)
    );
    assert_eq!(next(&mut bo, WAIT).await, access(None, Some(eng.id), None));
    assert_eq!(next(&mut bo, QUIET).await, None, "nothing after the loss");
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["op"], "access");
    db.close().await;
}

#[tokio::test]
async fn streams_recheck_their_credential_and_end_when_it_no_longer_holds() {
    let Some(db) = TestDb::create_authed(Config::default(), "", test_auth).await else {
        return;
    };
    db.state.extension(|| RevalidateEvery(EVERY));
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(CHEN), 3)])
        .await;
    let mut ana = open(&db, ANA, &format!("Test {ANA}")).await;
    let mut revoked = open(&db, BO, "Test revoked").await;
    let mut switched = open(&db, ANA, &format!("Test {BO}")).await;
    let mut chen = open(&db, CHEN, &format!("Test {CHEN}")).await;
    assert!(
        ended(&mut revoked).await,
        "a credential the server now refuses"
    );
    assert!(ended(&mut switched).await, "a credential of someone else");
    sleep(EVERY * 3).await;
    db.exec(&format!(
        "UPDATE omz.people SET active = false WHERE id = '{CHEN}'"
    ))
    .await;
    assert!(ended(&mut chen).await, "a person no longer active");
    publish(
        &db.state,
        DocsEvent::Space {
            space_id: eng.id,
            space_key: "ENG".to_owned(),
            op: "updated",
        },
    );
    assert_eq!(
        next(&mut ana, WAIT).await.unwrap().1["op"],
        "updated",
        "a credential that still holds keeps its stream past several checks"
    );
    db.close().await;
}

async fn send(db: &TestDb, method: &str, path: &str, body: &Value) -> Value {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (status, answer) = db.call(user(ANA, &RW), request).await;
    assert!(status.is_success(), "{method} {path}: {status} {answer}");
    answer
}

#[tokio::test]
async fn a_page_moved_into_a_space_a_stream_cannot_see_is_one_null_to_it() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 4), (&person(BO), 1)])
        .await;
    db.space("OPS", &[(&person(ANA), 4)]).await;
    let mut ana = open(&db, ANA, "").await;
    let mut bo = open(&db, BO, "").await;
    let made = send(
        &db,
        "POST",
        "/api/v1/docs/pages",
        &json!({"space_key": "ENG", "title": "Plan"}),
    )
    .await;
    let page = Uuid::parse_str(made["id"].as_str().unwrap()).unwrap();
    assert_eq!(next(&mut bo, WAIT).await.unwrap().1["op"], "created");
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["op"], "created");
    let to_ops = json!({"space_key": "OPS", "inherit": true});
    send(
        &db,
        "POST",
        &format!("/api/v1/docs/pages/{page}/move"),
        &to_ops,
    )
    .await;
    assert_eq!(next(&mut bo, WAIT).await, access(Some(page), None, None));
    assert_eq!(
        next(&mut bo, QUIET).await,
        None,
        "neither move frame names the hidden space or the page"
    );
    let from = next(&mut ana, WAIT).await.unwrap().1;
    let to = next(&mut ana, WAIT).await.unwrap().1;
    assert_eq!(
        (from["op"].clone(), from["space_id"].clone()),
        (json!("moved"), json!(eng.id))
    );
    assert_eq!(to["space_key"], "OPS");
    db.close().await;
}
