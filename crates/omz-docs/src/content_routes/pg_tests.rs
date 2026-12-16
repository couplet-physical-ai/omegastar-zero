use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use omz_docmodel::{FRAGMENT, from_markdown, read_full, to_text, write_y};
use serde_json::{Value, json};
use tokio::time::{Instant, sleep};
use uuid::Uuid;
use yrs::updates::decoder::Decode as _;
use yrs::updates::encoder::Encode as _;
use yrs::{ReadTxn as _, StateVector, Transact as _, Update, WriteTxn as _};

use crate::health::counters;
use crate::m3::search::fixture::{ANA, BO, CHEN, RW, TestDb, person, user};
use crate::room::Author;
use crate::{landed, live};

fn json_request(method: &str, path: &str, body: &Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn put(page: Uuid, body: &Value) -> Request<Body> {
    json_request("PUT", &format!("/api/v1/docs/pages/{page}/content"), body)
}

fn ops(page: Uuid, body: &Value) -> Request<Body> {
    json_request("POST", &format!("/api/v1/docs/pages/{page}/ops"), body)
}

fn restore(page: Uuid, n: i32) -> Request<Body> {
    Request::post(format!("/api/v1/docs/pages/{page}/versions/{n}/restore"))
        .body(Body::empty())
        .unwrap()
}

fn markdown(text: &str, base_rev: Option<i64>) -> Value {
    json!({"format": "markdown", "content": text, "base_rev": base_rev})
}

async fn setup(db: &TestDb) -> Uuid {
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    db.page(&eng, "Plan", "").await
}

async fn text_of(db: &TestDb, page: Uuid) -> String {
    sqlx::query_scalar("SELECT content_text FROM omz.docs_pages WHERE id = $1")
        .bind(page)
        .fetch_one(&db.pool())
        .await
        .unwrap()
}

async fn count(db: &TestDb, sql: &str, page: Uuid) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(page)
        .fetch_one(&db.pool())
        .await
        .unwrap()
}

async fn audits(db: &TestDb, action: &str, page: Uuid) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT data FROM omz.audit_log WHERE action = $1 AND target = $2 ORDER BY id",
    )
    .bind(action)
    .bind(format!("page:{page}"))
    .fetch_all(&db.pool())
    .await
    .unwrap()
}

async fn inbox(db: &TestDb, who: Uuid, kind: &str, page: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1 AND kind = $2 AND data ->> 'page_id' = $3",
    )
    .bind(who)
    .bind(kind)
    .bind(page.to_string())
    .fetch_one(&db.pool())
    .await
    .unwrap()
}

// Notices follow the derive, which a socket's own refresh may have run: wait for `want` of them.
async fn eventually(db: &TestDb, who: Uuid, kind: &str, page: Uuid, want: i64) -> i64 {
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        let got = inbox(db, who, kind, page).await;
        if got >= want || Instant::now() > until {
            return got;
        }
        sleep(Duration::from_millis(50)).await;
    }
}

fn rev(body: &Value) -> i64 {
    body["content_rev"].as_i64().unwrap()
}

#[tokio::test]
async fn a_content_write_names_the_rev_it_read_and_snapshots_the_head() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    let ana = || user(ANA, &RW);
    let (status, first) = db
        .call(ana(), put(page, &markdown("# Plan\n\nfirst words", None)))
        .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(
        (first["stored"].clone(), first["version"].clone()),
        (json!(true), Value::Null),
        "a blank head is not snapshotted: {first}"
    );
    assert!(first["changed_blocks"].as_u64().unwrap() >= 1);
    assert!(text_of(&db, page).await.contains("first words"));
    let at = rev(&first);
    let (status, body) = db
        .call(ana(), put(page, &markdown("second words", None)))
        .await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("docs_base_rev_required"))
    );
    let (status, body) = db
        .call(ana(), put(page, &markdown("second words", Some(at - 1))))
        .await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::CONFLICT, json!("docs_stale_rev"))
    );
    let (status, second) = db
        .call(ana(), put(page, &markdown("second words", Some(at))))
        .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["version"], json!(1));
    assert_eq!(rev(&second), at + 1);
    let kept: (String, Value) = sqlx::query_as(
        "SELECT kind, content_json FROM omz.docs_page_versions WHERE page_id = $1 AND number = 1",
    )
    .bind(page)
    .fetch_one(&db.pool())
    .await
    .unwrap();
    assert_eq!(kept.0, "auto");
    assert!(kept.1.to_string().contains("first words"));
    let (status, same) = db
        .call(
            ana(),
            put(page, &markdown("second words", Some(rev(&second)))),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (same["changed_blocks"].clone(), same["version"].clone()),
        (json!(0), Value::Null)
    );
    assert_eq!(rev(&same), rev(&second));
    let blind = json!({"format": "html", "content": "<p>third words</p>", "overwrite": true, "version_label": "Before third"});
    let (status, third) = db.call(ana(), put(page, &blind)).await;
    assert_eq!(status, StatusCode::OK, "{third}");
    let label: Option<String> = sqlx::query_scalar(
        "SELECT label FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2",
    )
    .bind(page)
    .bind(
        third["version"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok()),
    )
    .fetch_one(&db.pool())
    .await
    .unwrap();
    assert_eq!(label.as_deref(), Some("Before third"));
    assert!(text_of(&db, page).await.contains("third words"));
    refusals(&db, page).await;
    db.close().await;
}

async fn refusals(db: &TestDb, page: Uuid) {
    let ana = || user(ANA, &RW);
    let (status, _) = db
        .call(
            user(BO, &RW),
            put(
                page,
                &json!({"content": "x", "format": "markdown", "overwrite": true}),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let bad = json!({"content": {"type": "nope"}, "overwrite": true});
    let (status, body) = db.call(ana(), put(page, &bad)).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("docs_invalid_content"))
    );
    let replaced = audits(db, "docs.page_content_replaced", page).await;
    assert_eq!(replaced.len(), 3, "{replaced:?}");
    assert_eq!(replaced.last().unwrap()["overwrite"], json!(true));
}

async fn first_block(db: &TestDb, page: Uuid) -> String {
    let json: Value = sqlx::query_scalar("SELECT content_json FROM omz.docs_pages WHERE id = $1")
        .bind(page)
        .fetch_one(&db.pool())
        .await
        .unwrap();
    json["content"][0]["attrs"]["blockId"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn block_ops_edit_by_block_id_and_check_a_rev_only_when_sent() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    let ana = || user(ANA, &RW);
    let (_, wrote) = db
        .call(ana(), put(page, &markdown("first\n\nlast", None)))
        .await;
    let block = first_block(&db, page).await;
    let insert = json!([{"op": "insert_after", "block_id": block, "markdown": "middle"}]);
    let (status, body) = db.call(ana(), ops(page, &json!({"ops": insert}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], json!(1));
    assert_eq!(body["block_ids"].as_array().unwrap().len(), 1);
    assert_eq!(body["stored"], json!(true));
    assert!(text_of(&db, page).await.contains("middle"));
    let now = rev(&body);
    assert!(now > rev(&wrote));
    let stale = json!({"ops": [{"op": "delete", "block_id": block}], "base_rev": now - 1});
    let (status, body) = db.call(ana(), ops(page, &stale)).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::CONFLICT, json!("docs_stale_rev"))
    );
    let current = json!({"ops": [{"op": "delete", "block_id": block}], "base_rev": now});
    let (status, body) = db.call(ana(), ops(page, &current)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!text_of(&db, page).await.contains("first"));
    let missing = json!({"ops": [{"op": "delete", "block_id": "no-such-block"}]});
    let (status, body) = db.call(ana(), ops(page, &missing)).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::CONFLICT, json!("docs_op_failed"))
    );
    let (status, _) = db
        .call(user(BO, &RW), ops(page, &json!({"ops": insert})))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let applied = audits(&db, "docs.page_ops_applied", page).await;
    assert_eq!(applied.len(), 2, "{applied:?}");
    assert_eq!(applied.first().unwrap()["inserted"], json!(1));
    db.close().await;
}

fn decoded(update: &Value) -> Vec<u8> {
    STANDARD.decode(update.as_str().unwrap()).unwrap()
}

fn page_text(ydoc: &yrs::Doc) -> String {
    let txn = ydoc.transact();
    let frag = txn.get_xml_fragment(FRAGMENT).unwrap();
    to_text(&read_full(&txn, &frag).doc)
}

#[tokio::test]
async fn the_state_route_answers_what_a_state_vector_lacks() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    db.call(user(ANA, &RW), put(page, &markdown("synced words", None)))
        .await;
    let path = format!("/api/v1/docs/pages/{page}/state");
    let (status, whole) = db.get(user(BO, &RW), &path).await;
    assert_eq!(status, StatusCode::OK, "{whole}");
    let client = yrs::Doc::new();
    client
        .transact_mut()
        .apply_update(Update::decode_v1(&decoded(&whole["update"])).unwrap())
        .unwrap();
    assert!(page_text(&client).contains("synced words"));
    let sv = STANDARD.encode(client.transact().state_vector().encode_v1());
    let sv = sv
        .replace('+', "%2B")
        .replace('/', "%2F")
        .replace('=', "%3D");
    let (status, rest) = db.get(user(BO, &RW), &format!("{path}?sv={sv}")).await;
    assert_eq!(status, StatusCode::OK);
    let lacking = Update::decode_v1(&decoded(&rest["update"])).unwrap();
    let before = client.transact().state_vector();
    client.transact_mut().apply_update(lacking).unwrap();
    assert_eq!(
        client.transact().state_vector(),
        before,
        "nothing was lacking"
    );
    let (status, _) = db.get(user(CHEN, &RW), &path).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = db.get(user(BO, &RW), &format!("{path}?sv=%2A%2A")).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("docs_bad_state_vector"))
    );
    db.close().await;
}

#[tokio::test]
async fn a_restore_snapshots_the_head_then_writes_the_version_back() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    let ana = || user(ANA, &RW);
    let (_, one) = db
        .call(ana(), put(page, &markdown("version one", None)))
        .await;
    let (_, two) = db
        .call(ana(), put(page, &markdown("version two", Some(rev(&one)))))
        .await;
    assert_eq!(two["version"], json!(1));
    let (status, body) = db.call(ana(), restore(page, 1)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["version"], json!(2));
    assert_eq!(body["stored"], json!(true));
    assert_eq!(rev(&body), rev(&two) + 1);
    let text = text_of(&db, page).await;
    assert!(
        text.contains("version one") && !text.contains("version two"),
        "{text}"
    );
    let snap: (String, Option<i32>, Value) = sqlx::query_as(
        "SELECT kind, restored_from, content_json FROM omz.docs_page_versions WHERE page_id = $1 AND number = 2",
    )
    .bind(page)
    .fetch_one(&db.pool())
    .await
    .unwrap();
    assert_eq!((snap.0.as_str(), snap.1), ("restore", Some(1)));
    assert!(snap.2.to_string().contains("version two"));
    let restored = audits(&db, "docs.page_version_restored", page).await;
    assert_eq!(restored, vec![json!({"from": 1, "version": 2})]);
    let (status, again) = db.call(ana(), restore(page, 1)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (again["version"].clone(), rev(&again)),
        (json!(1), rev(&body)),
        "a head that holds version 1 already is a no-op"
    );
    let versions = count(
        &db,
        "SELECT count(*) FROM omz.docs_page_versions WHERE page_id = $1",
        page,
    )
    .await;
    assert_eq!(versions, 2);
    let (status, _) = db.call(user(BO, &RW), restore(page, 1)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db.call(ana(), restore(page, 99)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    db.close().await;
}

#[tokio::test]
async fn a_saved_mention_tells_a_reader_once_and_never_an_outsider() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    sqlx::query(
        "INSERT INTO omz.docs_watchers (person_id, target_kind, target_id) VALUES ($1, 'page', $2)",
    )
    .bind(BO)
    .bind(page)
    .execute(&db.pool())
    .await
    .unwrap();
    let ana = || user(ANA, &RW);
    let text = format!("ask @[Bo](person:{BO}) and @[Chen](person:{CHEN})");
    let (status, first) = db.call(ana(), put(page, &markdown(&text, None))).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(eventually(&db, BO, "docs.watch", page, 1).await, 1);
    assert_eq!(inbox(&db, BO, "docs.mention", page).await, 1);
    assert_eq!(inbox(&db, CHEN, "docs.mention", page).await, 0);
    assert_eq!(inbox(&db, ANA, "docs.watch", page).await, 0);
    sqlx::query("UPDATE omz.notify_inbox SET read_at = now() WHERE person_id = $1")
        .bind(BO)
        .execute(&db.pool())
        .await
        .unwrap();
    let resaved = format!("{text}\n\nmore words");
    let (status, _) = db
        .call(ana(), put(page, &markdown(&resaved, Some(rev(&first)))))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(eventually(&db, BO, "docs.watch", page, 2).await, 2);
    assert_eq!(
        inbox(&db, BO, "docs.mention", page).await,
        1,
        "a re-save tells nobody again"
    );
    let new = json!({"space_key": "ENG", "title": "Fresh", "format": "markdown", "content": format!("ping @[Bo](person:{BO})")});
    let (status, created) = db
        .call(ana(), json_request("POST", "/api/v1/docs/pages", &new))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let fresh = Uuid::parse_str(created["id"].as_str().unwrap()).unwrap();
    assert_eq!(inbox(&db, BO, "docs.mention", fresh).await, 1);
    db.close().await;
}

#[tokio::test]
async fn a_stored_write_whose_audit_row_fails_is_counted() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    let ana = db.caller(ANA, &RW).await;
    let unaudited = || counters(&db.state).unaudited_writes.load(Ordering::Relaxed);
    landed::audit(&db.state, &ana, page, "docs.page_ops_applied", json!(1)).await;
    assert_eq!(unaudited(), 0);
    db.state.db().unwrap().pool().close().await;
    landed::audit(&db.state, &ana, page, "docs.page_ops_applied", json!(1)).await;
    assert_eq!(unaudited(), 1);
    db.close().await;
}

#[tokio::test]
async fn a_live_edit_tells_the_people_it_mentions_as_its_author() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let page = setup(&db).await;
    let room = live::room(&db.state, page).unwrap();
    let full = room.sync_step2(&StateVector::default()).await.unwrap();
    let local = yrs::Doc::new();
    local
        .transact_mut()
        .apply_update(Update::decode_v1(&full).unwrap())
        .unwrap();
    let doc = from_markdown(&format!("live @[Bo](person:{BO})"));
    let held = local.transact().state_vector();
    let update = {
        let mut txn = local.transact_mut();
        let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut txn, &frag, &doc);
        drop(txn);
        local.transact().encode_state_as_update_v1(&held)
    };
    let author = Author {
        person: Some(ANA),
        ..Author::default()
    };
    room.apply_remote_as(7, author, &update).await.unwrap();
    assert_eq!(eventually(&db, BO, "docs.mention", page, 1).await, 1);
    let by: Option<Uuid> =
        sqlx::query_scalar("SELECT updated_by FROM omz.docs_pages WHERE id = $1")
            .bind(page)
            .fetch_one(&db.pool())
            .await
            .unwrap();
    assert_eq!(by, Some(ANA));
    db.close().await;
}
