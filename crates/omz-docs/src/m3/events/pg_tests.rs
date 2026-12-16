use std::time::Duration;

use axum::body::{Body, BodyDataStream};
use axum::http::{Request, StatusCode};
use futures_util::StreamExt as _;
use serde_json::{Value, json};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use super::streams::{MAX_STREAMS_PER_PERSON, QUEUE};
use crate::events::{DocsEvent, publish};
use crate::m3::search::fixture::{ANA, BO, CHEN, RW, TestDb, person, user};

const QUIET: Duration = Duration::from_millis(300);
const WAIT: Duration = Duration::from_secs(10);

async fn open(db: &TestDb, who: Uuid) -> BodyDataStream {
    let response = db
        .respond(
            user(who, &RW),
            Request::get("/api/v1/docs/events")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let mut stream = response.into_body().into_data_stream();
    assert_eq!(
        next(&mut stream, WAIT).await,
        Some(("ready".to_owned(), json!({})))
    );
    stream
}

// The next event (keepalive comments skipped), or None when nothing arrives within `wait`.
async fn next(stream: &mut BodyDataStream, wait: Duration) -> Option<(String, Value)> {
    loop {
        let chunk = timeout(wait, stream.next()).await.ok()??.unwrap();
        let text = String::from_utf8(chunk.to_vec()).unwrap();
        let mut name = None;
        let mut data = None;
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("event: ") {
                name = Some(rest.to_owned());
            } else if let Some(rest) = line.strip_prefix("data: ") {
                data = Some(serde_json::from_str(rest).unwrap());
            }
        }
        if let (Some(name), Some(data)) = (name, data) {
            return Some((name, data));
        }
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
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn frames_reach_only_streams_that_can_see_them() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let ana_only = db.acl(&[(&person(ANA), 3)]).await;
    let page = db.page(&eng, "Open", "").await;
    let secret = db.page_in(&eng, ana_only, None, ("Secret", "")).await;
    let mut ana = open(&db, ANA).await;
    let mut bo = open(&db, BO).await;
    let mut chen = open(&db, CHEN).await;

    publish(&db.state, page_event(page, Uuid::nil()));
    let frame =
        json!({"type":"page","page_id":page,"space_id":eng.id,"op":"updated","content_rev":2});
    assert_eq!(
        next(&mut ana, WAIT).await,
        Some(("docs".to_owned(), frame.clone())),
        "space named when sent"
    );
    assert_eq!(next(&mut bo, WAIT).await, Some(("docs".to_owned(), frame)));
    publish(&db.state, page_event(secret, eng.id));
    assert_eq!(
        next(&mut ana, WAIT).await.unwrap().1["page_id"],
        json!(secret)
    );
    publish(
        &db.state,
        DocsEvent::Space {
            space_id: eng.id,
            space_key: "ENG".to_owned(),
            op: "updated",
        },
    );
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["type"], "space");
    assert_eq!(
        next(&mut bo, WAIT).await.unwrap().1["type"],
        "space",
        "bo never heard the secret page"
    );
    publish(
        &db.state,
        DocsEvent::Notification {
            person_id: BO,
            notification_id: None,
            unread_count: 4,
        },
    );
    assert_eq!(
        next(&mut bo, WAIT).await,
        Some((
            "docs".to_owned(),
            json!({"type":"notification","notification_id":null,"unread_count":4})
        ))
    );
    publish(
        &db.state,
        DocsEvent::Comment {
            page_id: secret,
            comment_id: Uuid::nil(),
            thread_id: Uuid::nil(),
            op: "created",
        },
    );
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["type"], "comment");
    publish(
        &db.state,
        DocsEvent::Purged {
            space_id: eng.id,
            space_key: "ENG".to_owned(),
            page_id: secret,
            tree_rev: 7,
            viewers: vec![person(ANA)],
        },
    );
    assert_eq!(
        next(&mut ana, WAIT).await,
        Some((
            "docs".to_owned(),
            json!({"type":"tree","space_id":eng.id,"space_key":"ENG","page_id":secret,"op":"deleted","tree_rev":7})
        ))
    );
    publish(
        &db.state,
        DocsEvent::Tree {
            space_id: eng.id,
            space_key: "ENG".to_owned(),
            page_id: Some(page),
            op: "deleted",
            tree_rev: 8,
        },
    );
    publish(
        &db.state,
        DocsEvent::Tree {
            space_id: eng.id,
            space_key: "ENG".to_owned(),
            page_id: Some(page),
            op: "renamed",
            tree_rev: 9,
        },
    );
    let lost = |page: Uuid| {
        Some((
            "docs".to_owned(),
            json!({"type":"access","page_id":page,"space_id":null,"my_level":null}),
        ))
    };
    assert_eq!(
        next(&mut bo, WAIT).await,
        lost(page),
        "a deleted frame with no viewers is one bare null to those told"
    );
    assert_eq!(next(&mut bo, WAIT).await.unwrap().1["tree_rev"], 9);
    assert_eq!(next(&mut ana, WAIT).await, lost(page));
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["tree_rev"], 9);
    assert_eq!(
        next(&mut chen, QUIET).await,
        None,
        "chen sees nothing in ENG"
    );
    assert_eq!(next(&mut bo, QUIET).await, None);

    db.exec(&format!(
        "UPDATE omz.people SET active = false WHERE id = '{BO}'"
    ))
    .await;
    publish(&db.state, page_event(page, eng.id));
    assert_eq!(next(&mut ana, WAIT).await.unwrap().1["type"], "page");
    assert_eq!(
        next(&mut bo, WAIT).await,
        lost(page),
        "inactive people hear only their loss"
    );
    let space_lost = json!({"type":"access","page_id":null,"space_id":eng.id,"my_level":null});
    assert_eq!(
        next(&mut bo, WAIT).await,
        Some(("docs".to_owned(), space_lost))
    );
    assert_eq!(next(&mut bo, QUIET).await, None);
    db.close().await;
}

#[tokio::test]
async fn streams_are_capped_and_slow_ones_resync() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let page = db.page(&eng, "Open", "").await;
    let mut held = Vec::new();
    for _ in 0..MAX_STREAMS_PER_PERSON {
        held.push(open(&db, ANA).await);
    }
    let (status, body) = db.get(user(ANA, &RW), "/api/v1/docs/events").await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (
            StatusCode::TOO_MANY_REQUESTS,
            json!("docs_too_many_streams")
        )
    );
    held.pop();
    let mut slow = open(&db, ANA).await;
    let (status, _) = db.get(user(ANA, &[]), "/api/v1/docs/events").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for _ in 0..=QUEUE {
        publish(&db.state, page_event(page, eng.id));
    }
    sleep(Duration::from_secs(3)).await;
    assert_eq!(
        next(&mut slow, WAIT).await,
        Some(("resync".to_owned(), json!({})))
    );
    publish(
        &db.state,
        DocsEvent::Space {
            space_id: eng.id,
            space_key: "ENG".to_owned(),
            op: "marker",
        },
    );
    assert_eq!(
        next(&mut slow, WAIT).await.unwrap().1["op"],
        "marker",
        "the queue was dropped at resync"
    );
    db.close().await;
}
