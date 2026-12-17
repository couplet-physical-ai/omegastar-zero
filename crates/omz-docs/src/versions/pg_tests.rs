use axum::body::Body;
use axum::http::{Request, StatusCode};
use omz_core::page::ListQuery;
use serde_json::{Value, json};
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{GetString, ReadTxn, StateVector, Text, Transact, Update};

use super::{Against, DiffTo, ReadFormat, VersionQuery, diff, list, read};
use crate::m3::search::fixture::{ANA, BO, CHEN, RW, Space, TestDb, person, user};

fn para(id: &str, text: &str) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": text}]})
}

fn doc(blocks: &[Value]) -> Value {
    json!({"type": "doc", "content": blocks})
}

async fn version(db: &TestDb, page: Uuid, n: i32, title: &str, content: &Value) {
    sqlx::query(
        "INSERT INTO omz.docs_page_versions (page_id, number, kind, title, content_json, state, content_rev, author_id) \
         VALUES ($1, $2, 'auto', $3, $4, '\\x00', $2, $5)",
    )
    .bind(page)
    .bind(n)
    .bind(title)
    .bind(content)
    .bind(ANA)
    .execute(&db.pool())
    .await
    .unwrap();
}

async fn setup(db: &TestDb) -> (Space, Uuid) {
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let page = db.page(&eng, "Plan", "").await;
    for n in 1..=3 {
        let text = format!("draft {n}");
        version(
            db,
            page,
            n,
            &format!("Plan {n}"),
            &doc(&[para("block-a", &text)]),
        )
        .await;
    }
    (eng, page)
}

fn list_query(limit: u32, cursor: Option<String>) -> ListQuery {
    ListQuery {
        limit: Some(limit),
        cursor,
    }
}

#[tokio::test]
async fn versions_list_newest_first_and_hide_from_outsiders() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let (_, page) = setup(&db).await;
    let bo = db.caller(BO, &RW).await;
    let first = list(&db.state, &bo, page, &list_query(2, None))
        .await
        .unwrap();
    let numbers: Vec<i32> = first.items.iter().map(|v| v.number).collect();
    assert_eq!(numbers, [3, 2]);
    assert_eq!(
        first.items.first().unwrap().author.as_ref().unwrap()["name"],
        "Ana"
    );
    let rest = list(&db.state, &bo, page, &list_query(2, first.next_cursor))
        .await
        .unwrap();
    assert_eq!((rest.items.len(), rest.next_cursor), (1, None));
    let chen = db.caller(CHEN, &RW).await;
    assert_eq!(
        list(&db.state, &chen, page, &list_query(2, None))
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    let (status, body) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{page}/versions?limit=1"),
        )
        .await;
    assert_eq!(
        (status, body["items"][0]["number"].clone()),
        (StatusCode::OK, json!(3))
    );
    let (status, _) = db
        .get(
            user(BO, &[]),
            &format!("/api/v1/docs/pages/{page}/versions"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    db.close().await;
}

#[tokio::test]
async fn a_version_reads_in_every_format_with_only_visible_link_titles() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let (eng, page) = setup(&db).await;
    let secret = db.acl(&[(&person(ANA), 1)]).await;
    let open = db.page(&eng, "Open target", "").await;
    let hidden = db.page_in(&eng, secret, None, ("Hidden target", "")).await;
    let linked = doc(&[
        para("block-a", "intro"),
        json!({"type": "paragraph", "attrs": {"blockId": "block-b"}, "content": [
            {"type": "pageLink", "attrs": {"pageId": open.to_string()}},
            {"type": "pageLink", "attrs": {"pageId": hidden.to_string()}}]}),
    ]);
    version(&db, page, 4, "Linked", &linked).await;
    let bo = db.caller(BO, &RW).await;
    let ana = db.caller(ANA, &RW).await;
    let ask = |format| VersionQuery {
        format: Some(format),
        block_ids: None,
    };
    let json_read = read(&db.state, &bo, page, 4, &VersionQuery::default())
        .await
        .unwrap();
    assert_eq!(
        (json_read.format, json_read.content),
        (ReadFormat::Json, linked)
    );
    let text = read(&db.state, &bo, page, 1, &ask(ReadFormat::Text))
        .await
        .unwrap();
    assert_eq!(text.content.as_str().unwrap().trim(), "draft 1");
    let markdown = read(&db.state, &bo, page, 4, &ask(ReadFormat::Markdown))
        .await
        .unwrap();
    let markdown = markdown.content.as_str().unwrap().to_owned();
    assert!(markdown.contains("<!-- b:block-a -->"), "{markdown}");
    assert!(markdown.contains("Open target"), "{markdown}");
    assert!(!markdown.contains("Hidden target"), "{markdown}");
    let plain = read(
        &db.state,
        &bo,
        page,
        4,
        &VersionQuery {
            format: Some(ReadFormat::Markdown),
            block_ids: Some(false),
        },
    )
    .await
    .unwrap();
    assert!(!plain.content.as_str().unwrap().contains("<!-- b:"));
    let html = read(&db.state, &ana, page, 4, &ask(ReadFormat::Html))
        .await
        .unwrap();
    let html = html.content.as_str().unwrap().to_owned();
    assert!(
        html.contains("Open target") && html.contains("Hidden target"),
        "{html}"
    );
    assert_eq!(
        read(&db.state, &bo, page, 9, &VersionQuery::default())
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    let (status, body) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{page}/versions/2?format=text"),
        )
        .await;
    assert_eq!(
        (status, body["title"].clone(), body["format"].clone()),
        (StatusCode::OK, json!("Plan 2"), json!("text"))
    );
    db.close().await;
}

#[tokio::test]
async fn diffs_compare_versions_and_the_head() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let (_, page) = setup(&db).await;
    sqlx::query("UPDATE omz.docs_pages SET content_json = $2, title = 'Plan 3' WHERE id = $1")
        .bind(page)
        .bind(doc(&[para("block-a", "draft 3"), para("block-z", "added")]))
        .execute(&db.pool())
        .await
        .unwrap();
    let bo = db.caller(BO, &RW).await;
    let between = diff(&db.state, &bo, page, 1, Against::Version(2))
        .await
        .unwrap();
    assert_eq!(
        (between.from, between.to.clone(), between.title_changed),
        (1, DiffTo::Version(2), true)
    );
    let change = between.changes.first().unwrap();
    assert_eq!(
        (change.kind.as_str(), change.block_id.as_str()),
        ("changed", "block-a")
    );
    let head = diff(&db.state, &bo, page, 3, Against::Head).await.unwrap();
    assert_eq!(
        (head.to.clone(), head.title_changed),
        (DiffTo::Head("head".to_owned()), false)
    );
    let kinds: Vec<&str> = head
        .changes
        .iter()
        .map(|change| change.kind.as_str())
        .collect();
    assert_eq!(kinds, ["added"]);
    assert_eq!(
        diff(&db.state, &bo, page, 1, Against::Version(7))
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    let (status, body) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{page}/versions/1/diff?against=head"),
        )
        .await;
    assert_eq!(
        (status, body["to"].clone()),
        (StatusCode::OK, json!("head"))
    );
    let (status, body) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{page}/versions/1/diff?against=2"),
        )
        .await;
    assert_eq!((status, body["to"].clone()), (StatusCode::OK, json!(2)));
    let (status, _) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{page}/versions/1/diff?against=x"),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    db.close().await;
}

fn yjs_update(text: &str) -> Vec<u8> {
    let ydoc = yrs::Doc::new();
    let body = ydoc.get_or_insert_text("t");
    body.insert(&mut ydoc.transact_mut(), 0, text);
    ydoc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn yjs_text(state: &[u8]) -> String {
    let ydoc = yrs::Doc::new();
    let body = ydoc.get_or_insert_text("t");
    ydoc.transact_mut()
        .apply_update(Update::decode_v1(state).unwrap())
        .unwrap();
    body.get_string(&ydoc.transact())
}

fn named_request(page: Uuid, label: &str) -> Request<Body> {
    Request::post(format!("/api/v1/docs/pages/{page}/versions"))
        .header("content-type", "application/json")
        .body(Body::from(json!({ "label": label }).to_string()))
        .unwrap()
}

#[tokio::test]
async fn editors_name_versions_that_keep_the_yjs_state() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let (eng, page) = setup(&db).await;
    let (status, body) = db
        .call(user(ANA, &RW), named_request(page, "  Before review "))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(
        (
            body["number"].clone(),
            body["kind"].clone(),
            body["label"].clone()
        ),
        (json!(4), json!("named"), json!("Before review"))
    );
    sqlx::query("DELETE FROM omz.docs_page_versions WHERE page_id = $1 AND number = 4")
        .bind(page)
        .execute(&db.pool())
        .await
        .unwrap();
    let fresh = db.page(&eng, "Fresh", "").await;
    sqlx::query("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)")
        .bind(fresh)
        .bind(yjs_update("hello"))
        .execute(&db.pool())
        .await
        .unwrap();
    let (status, body) = db.call(user(ANA, &RW), named_request(fresh, "First")).await;
    assert_eq!(
        (status, body["number"].clone()),
        (StatusCode::CREATED, json!(1))
    );
    let state: Vec<u8> =
        sqlx::query_scalar("SELECT state FROM omz.docs_page_versions WHERE page_id = $1")
            .bind(fresh)
            .fetch_one(&db.pool())
            .await
            .unwrap();
    assert_eq!(yjs_text(&state), "hello");
    let (_, body) = db
        .call(user(ANA, &RW), named_request(page, "After delete"))
        .await;
    assert_eq!(body["number"], json!(5), "numbers never repeat: {body}");
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.version_named'",
    )
    .fetch_one(&db.pool())
    .await
    .unwrap();
    assert_eq!(audits, 3);
    let (status, body) = db.call(user(ANA, &RW), named_request(page, " ")).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("docs_version_label"))
    );
    let (status, _) = db
        .call(user(ANA, &RW), named_request(page, &"x".repeat(201)))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = db
        .call(user(ANA, &RW), named_request(page, &"é".repeat(200)))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = db.call(user(BO, &RW), named_request(page, "Mine")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db.call(user(CHEN, &RW), named_request(page, "Mine")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .call(user(ANA, &["docs:read"]), named_request(page, "Mine"))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    db.close().await;
}

fn unname_request(page: Uuid, n: i32) -> Request<Body> {
    Request::delete(format!("/api/v1/docs/pages/{page}/versions/{n}/label"))
        .body(Body::empty())
        .unwrap()
}

#[tokio::test]
async fn editors_take_a_name_off_and_the_version_stays() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let (_, page) = setup(&db).await;
    let (status, body) = db
        .call(user(ANA, &RW), named_request(page, "Before review"))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, _) = db.call(user(BO, &RW), unname_request(page, 4)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db.call(user(CHEN, &RW), unname_request(page, 4)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .call(user(ANA, &["docs:read"]), unname_request(page, 4))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db.call(user(ANA, &RW), unname_request(page, 9)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = db.call(user(ANA, &RW), unname_request(page, 4)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        (
            body["number"].clone(),
            body["kind"].clone(),
            body["label"].clone()
        ),
        (json!(4), json!("named"), Value::Null)
    );
    let (status, body) = db.call(user(ANA, &RW), unname_request(page, 4)).await;
    assert_eq!(
        (status, body["label"].clone()),
        (StatusCode::OK, Value::Null)
    );
    let kept: (i64, String) = sqlx::query_as(
        "SELECT count(*), max(title) FROM omz.docs_page_versions WHERE page_id = $1",
    )
    .bind(page)
    .fetch_one(&db.pool())
    .await
    .unwrap();
    assert_eq!(kept, (4, "Plan 3".to_owned()), "history stays");
    let audits: Vec<Value> =
        sqlx::query_scalar("SELECT data FROM omz.audit_log WHERE action = 'docs.version_unnamed'")
            .fetch_all(&db.pool())
            .await
            .unwrap();
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0]["label"], json!("Before review"));
    db.close().await;
}
