use axum::body::Body;
use axum::http::{Request, StatusCode};
use omz_core::page::ListQuery;
use serde_json::{Value, json};
use uuid::Uuid;

use super::super::backlinks::backlinks;
use super::super::search::fixture::{ANA, BO, CHEN, RW, TestDb, person, user};
use super::{COUNT_CAP, LabelFilter, label_pages, labels};

fn json_request(method: &str, path: &str, body: &Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn list(limit: u32, cursor: Option<String>) -> ListQuery {
    ListQuery {
        limit: Some(limit),
        cursor,
    }
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn editors_set_add_and_remove_labels_and_viewers_cannot() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let page = db.page(&eng, "Plan", "").await;
    let path = format!("/api/v1/docs/pages/{page}/labels");
    let (status, body) = db
        .call(
            user(ANA, &RW),
            json_request("PUT", &path, &json!({"labels": ["Road", "q4", "road"]})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["labels"], json!(["q4", "road"]));
    let (_, body) = db
        .call(
            user(ANA, &RW),
            json_request("POST", &path, &json!({"name": " Ops "})),
        )
        .await;
    assert_eq!(body["labels"], json!(["ops", "q4", "road"]));
    let delete = Request::delete(format!("{path}/Q4"))
        .body(Body::empty())
        .unwrap();
    let (_, body) = db.call(user(ANA, &RW), delete).await;
    assert_eq!(body["labels"], json!(["ops", "road"]));
    let (_, body) = db
        .call(
            user(ANA, &RW),
            json_request("PUT", &path, &json!({"labels": ["road"]})),
        )
        .await;
    assert_eq!(body["labels"], json!(["road"]));
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.page_labels_changed'",
    )
    .fetch_one(&db.pool())
    .await
    .unwrap();
    let (_, unchanged) = db
        .call(
            user(ANA, &RW),
            json_request("PUT", &path, &json!({"labels": ["road"]})),
        )
        .await;
    assert_eq!(unchanged["labels"], json!(["road"]));
    let after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.page_labels_changed'",
    )
    .fetch_one(&db.pool())
    .await
    .unwrap();
    assert_eq!((audits, after), (4, 4));

    let (status, _) = db
        .call(
            user(BO, &RW),
            json_request("POST", &path, &json!({"name": "x"})),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db
        .call(
            user(CHEN, &RW),
            json_request("POST", &path, &json!({"name": "x"})),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = db
        .call(
            user(ANA, &RW),
            json_request("POST", &path, &json!({"name": "a b"})),
        )
        .await;
    assert_eq!(
        (status, &body["error"]["code"]),
        (StatusCode::BAD_REQUEST, &json!("docs_label_invalid"))
    );
    let (status, _) = db
        .call(
            user(ANA, &["docs:read"]),
            json_request("POST", &path, &json!({"name": "x"})),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    db.exec(&format!(
        "UPDATE omz.docs_spaces SET archived_at = now() WHERE id = '{}'",
        eng.id
    ))
    .await;
    let (status, body) = db
        .call(
            user(ANA, &RW),
            json_request("POST", &path, &json!({"name": "x"})),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    db.close().await;
}

#[tokio::test]
async fn a_page_carries_at_most_a_hundred_labels() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let page = db.page(&eng, "Plan", "").await;
    let path = format!("/api/v1/docs/pages/{page}/labels");
    let hundred: Vec<String> = (0..100).map(|n| format!("l{n:03}")).collect();
    let (status, _) = db
        .call(
            user(ANA, &RW),
            json_request("PUT", &path, &json!({ "labels": hundred })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = db
        .call(
            user(ANA, &RW),
            json_request("POST", &path, &json!({"name": "one-more"})),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (_, body) = db
        .call(
            user(ANA, &RW),
            json_request("POST", &path, &json!({"name": "l000"})),
        )
        .await;
    assert_eq!(body["labels"].as_array().unwrap().len(), 100);
    db.close().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn label_lists_count_only_visible_pages() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 1), (&person(BO), 1)])
        .await;
    let secret = db.acl(&[(&person(ANA), 1)]).await;
    let open = db.page(&eng, "Open", "").await;
    let hidden = db.page_in(&eng, secret, None, ("Hidden", "")).await;
    let trashed = db.page(&eng, "Trashed", "").await;
    db.exec(&format!(
        "INSERT INTO omz.docs_labels (name) VALUES ('road'), ('secret'), ('a_b'), ('axb'); \
         INSERT INTO omz.docs_page_labels (page_id, label_id) \
           SELECT '{open}'::uuid, id FROM omz.docs_labels WHERE name IN ('road', 'a_b', 'axb') \
           UNION ALL SELECT '{hidden}'::uuid, id FROM omz.docs_labels WHERE name IN ('road', 'secret') \
           UNION ALL SELECT '{trashed}'::uuid, id FROM omz.docs_labels WHERE name = 'road'; \
         UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = '{trashed}';"
    ))
    .await;
    let ana = db.caller(ANA, &RW).await;
    let bo = db.caller(BO, &RW).await;
    let all = LabelFilter::default();
    let seen = |found: super::LabelCounts| {
        found
            .items
            .into_iter()
            .map(|label| (label.name, label.count))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        seen(
            labels(&db.state, &ana, &list(50, None), &all)
                .await
                .unwrap()
        ),
        [
            ("a_b".to_owned(), 1),
            ("axb".to_owned(), 1),
            ("road".to_owned(), 2),
            ("secret".to_owned(), 1)
        ]
    );
    assert_eq!(
        seen(labels(&db.state, &bo, &list(50, None), &all).await.unwrap()),
        [
            ("a_b".to_owned(), 1),
            ("axb".to_owned(), 1),
            ("road".to_owned(), 1)
        ]
    );
    let prefixed = LabelFilter {
        q: Some(" A_".to_owned()),
    };
    assert_eq!(
        seen(
            labels(&db.state, &bo, &list(50, None), &prefixed)
                .await
                .unwrap()
        ),
        [("a_b".to_owned(), 1)]
    );
    let first = labels(&db.state, &ana, &list(2, None), &all).await.unwrap();
    assert_eq!(first.items.len(), 2);
    let rest = labels(&db.state, &ana, &list(2, first.next_cursor), &all)
        .await
        .unwrap();
    assert_eq!(
        seen(rest.clone()),
        [("road".to_owned(), 2), ("secret".to_owned(), 1)]
    );
    assert_eq!(rest.next_cursor, None);

    let titles = |found: super::PageRefs| {
        found
            .items
            .into_iter()
            .map(|page| page.title)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        titles(
            label_pages(&db.state, &ana, " ROAD", &list(50, None))
                .await
                .unwrap()
        ),
        ["Hidden", "Open"]
    );
    assert_eq!(
        titles(
            label_pages(&db.state, &bo, "road", &list(50, None))
                .await
                .unwrap()
        ),
        ["Open"]
    );
    let one = label_pages(&db.state, &ana, "road", &list(1, None))
        .await
        .unwrap();
    assert_eq!(titles(one.clone()), ["Hidden"]);
    let next = label_pages(&db.state, &ana, "road", &list(1, one.next_cursor))
        .await
        .unwrap();
    assert_eq!(
        (titles(next.clone()), next.next_cursor),
        (vec!["Open".to_owned()], None)
    );
    let (status, body) = db.get(user(BO, &RW), "/api/v1/docs/labels?q=ro").await;
    assert_eq!(
        (status, &body["items"][0]["name"]),
        (StatusCode::OK, &json!("road"))
    );
    let (status, body) = db
        .get(user(BO, &RW), "/api/v1/docs/labels/road/pages")
        .await;
    assert_eq!(
        (status, &body["items"][0]["space_key"]),
        (StatusCode::OK, &json!("ENG"))
    );
    let (status, _) = db.get(user(BO, &[]), "/api/v1/docs/labels").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db
        .get(user(BO, &[]), "/api/v1/docs/labels/road/pages")
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    db.close().await;
}

#[tokio::test]
async fn counts_stop_at_the_cap() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 1)]).await;
    db.exec(&format!(
        "INSERT INTO omz.docs_labels (name) VALUES ('many'), ('cap'); \
         INSERT INTO omz.docs_pages (space_id, position, title, acl_id) \
           SELECT '{}', 'p' || n, 'P' || n, '{}' FROM generate_series(1, {}) n; \
         INSERT INTO omz.docs_page_labels (page_id, label_id) \
           SELECT p.id, l.id FROM omz.docs_pages p, omz.docs_labels l WHERE l.name = 'many'; \
         INSERT INTO omz.docs_page_labels (page_id, label_id) \
           SELECT p.id, l.id FROM (SELECT id FROM omz.docs_pages LIMIT {COUNT_CAP}) p, omz.docs_labels l \
           WHERE l.name = 'cap';",
        eng.id,
        eng.acl,
        COUNT_CAP + 1
    ))
    .await;
    let ana = db.caller(ANA, &RW).await;
    let found = labels(&db.state, &ana, &list(50, None), &LabelFilter::default())
        .await
        .unwrap();
    let got: Vec<(String, i64, bool)> = found
        .items
        .into_iter()
        .map(|label| (label.name, label.count, label.count_capped))
        .collect();
    assert_eq!(
        got,
        [
            ("cap".to_owned(), COUNT_CAP, false),
            ("many".to_owned(), COUNT_CAP, true)
        ]
    );
    db.close().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn backlinks_list_visible_linking_pages_once() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 1), (&person(BO), 1)])
        .await;
    let secret = db.acl(&[(&person(ANA), 1)]).await;
    let target = db.page(&eng, "Target", "").await;
    let linker = db.page(&eng, "Linker", "").await;
    let includer = db.page(&eng, "Includer", "").await;
    let hidden = db.page_in(&eng, secret, None, ("Hidden", "")).await;
    let url_only = db.page(&eng, "Url only", "").await;
    db.exec(&format!(
        "INSERT INTO omz.docs_page_links (from_page, target, kind, to_page) VALUES \
           ('{linker}', 'page:{target}', 'page', '{target}'), \
           ('{linker}', 'page:{target}#b', 'page', '{target}'), \
           ('{includer}', 'include:{target}', 'include', '{target}'), \
           ('{hidden}', 'page:{target}', 'page', '{target}'), \
           ('{target}', 'page:{target}', 'page', '{target}'), \
           ('{url_only}', 'url:https://x', 'url', '{target}');"
    ))
    .await;
    let ana = db.caller(ANA, &RW).await;
    let bo = db.caller(BO, &RW).await;
    let titles = |found: super::PageRefs| {
        found
            .items
            .into_iter()
            .map(|page| page.title)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        titles(
            backlinks(&db.state, &ana, target, &list(50, None))
                .await
                .unwrap()
        ),
        ["Hidden", "Includer", "Linker"]
    );
    assert_eq!(
        titles(
            backlinks(&db.state, &bo, target, &list(50, None))
                .await
                .unwrap()
        ),
        ["Includer", "Linker"]
    );
    let first = backlinks(&db.state, &bo, target, &list(1, None))
        .await
        .unwrap();
    let next = backlinks(&db.state, &bo, target, &list(1, first.next_cursor.clone()))
        .await
        .unwrap();
    assert_eq!(
        (titles(first), titles(next.clone()), next.next_cursor),
        (vec!["Includer".to_owned()], vec!["Linker".to_owned()], None)
    );
    let chen = db.caller(CHEN, &RW).await;
    assert!(
        backlinks(&db.state, &chen, target, &list(50, None))
            .await
            .is_err()
    );
    let (status, body) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{target}/backlinks"),
        )
        .await;
    assert_eq!(
        (status, body["items"].as_array().unwrap().len()),
        (StatusCode::OK, 2)
    );
    let (status, _) = db
        .get(
            user(CHEN, &RW),
            &format!("/api/v1/docs/pages/{target}/backlinks"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .get(
            user(BO, &[]),
            &format!("/api/v1/docs/pages/{}/backlinks", Uuid::nil()),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    db.close().await;
}
