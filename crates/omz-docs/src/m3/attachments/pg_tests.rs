use std::fs::{create_dir, write};
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use uuid::Uuid;

use super::orphan::{Swept, sweep, sweep_dir};
use super::{MAX_UPLOAD_BYTES, Upload, insert};
use crate::m3::search::fixture::{ANA, BO, CHEN, RW, TestDb, person, user};

const BOUNDARY: &str = "omz-attachments";
const PNG_1X2: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0,
    1, 0, 0, 0, 2, 8, 6, 0, 0, 0, 0, 0, 0, 0,
];

fn form(page: Uuid, filename: &str, content_type: &str, bytes: &[u8]) -> Request<Body> {
    let mut body = format!(
        "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"note\"\r\n\r\nignored\r\n\
         --{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n\
         Content-Type: {content_type}\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());
    Request::post(format!("/api/v1/docs/pages/{page}/attachments"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .body(Body::from(body))
        .unwrap()
}

fn get(path: &str) -> Request<Body> {
    Request::get(path).body(Body::empty()).unwrap()
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn uploads_are_typed_deduplicated_and_served_after_an_access_check() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let page = db.page(&eng, "Plan", "").await;
    let (status, text) = db
        .call(
            user(ANA, &RW),
            form(page, "../notes.txt", "text/plain", b"hello"),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{text}");
    assert_eq!(
        (
            text["filename"].clone(),
            text["mime"].clone(),
            text["size"].clone()
        ),
        (json!("notes.txt"), json!("text/plain"), json!(5))
    );
    assert_eq!(text["created_by"]["name"], "Ana");
    let id = text["id"].as_str().unwrap().to_owned();
    assert_eq!(
        text["url"],
        format!("/api/v1/docs/attachments/{id}/content")
    );
    let (status, again) = db
        .call(
            user(ANA, &RW),
            form(page, "other.txt", "text/plain", b"hello"),
        )
        .await;
    assert_eq!((status, again["id"].clone()), (StatusCode::OK, json!(id)));
    let (_, image) = db
        .call(user(ANA, &RW), form(page, "pic.html", "text/html", PNG_1X2))
        .await;
    assert_eq!(
        (
            image["mime"].clone(),
            image["width"].clone(),
            image["height"].clone()
        ),
        (json!("image/png"), json!(1), json!(2))
    );
    let (_, svg) = db
        .call(
            user(ANA, &RW),
            form(page, "x.svg", "image/svg+xml", b"<svg onload=alert(1)/>"),
        )
        .await;
    assert_eq!(svg["mime"], "application/octet-stream");

    let response = db
        .respond(
            user(BO, &RW),
            get(&format!("/api/v1/docs/attachments/{id}/content")),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers().clone();
    assert_eq!(headers[header::CONTENT_TYPE], "text/plain");
    assert!(
        headers[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("attachment;")
    );
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        headers[header::CONTENT_SECURITY_POLICY],
        "sandbox; default-src 'none'"
    );
    assert_eq!(
        to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
        b"hello"
    );
    let tag = headers[header::ETAG].clone();
    let cached = Request::get(format!("/api/v1/docs/attachments/{id}/content"))
        .header(header::IF_NONE_MATCH, tag)
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        db.respond(user(BO, &RW), cached).await.status(),
        StatusCode::NOT_MODIFIED
    );
    let image_id = image["id"].as_str().unwrap();
    let inline = db
        .respond(
            user(BO, &RW),
            get(&format!("/api/v1/docs/attachments/{image_id}/content")),
        )
        .await;
    assert!(
        inline.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("inline;")
    );
    let forced = db
        .respond(
            user(BO, &RW),
            get(&format!(
                "/api/v1/docs/attachments/{image_id}/content?download=true"
            )),
        )
        .await;
    assert!(
        forced.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("attachment;")
    );
    let blob = image["blob_id"].as_str().unwrap();
    let by_file = db
        .respond(
            user(BO, &RW),
            get(&format!("/api/v1/docs/pages/{page}/files/{blob}")),
        )
        .await;
    assert_eq!(by_file.status(), StatusCode::OK);
    let other = db.page(&eng, "Other", "").await;
    let (status, _) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{other}/files/{blob}"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = db
        .get(
            user(CHEN, &RW),
            &format!("/api/v1/docs/attachments/{id}/content"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .get(
            user(CHEN, &RW),
            &format!("/api/v1/docs/pages/{page}/files/{blob}"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/attachments/{}/content", Uuid::nil()),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .get(
            user(BO, &[]),
            &format!("/api/v1/docs/attachments/{id}/content"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, listed) = db
        .get(
            user(BO, &RW),
            &format!("/api/v1/docs/pages/{page}/attachments?limit=2"),
        )
        .await;
    assert_eq!(
        (status, listed["items"].as_array().unwrap().len()),
        (StatusCode::OK, 2)
    );
    assert_eq!(listed["items"][0]["id"], svg["id"]);
    let (_, rest) = db
        .get(
            user(BO, &RW),
            &format!(
                "/api/v1/docs/pages/{page}/attachments?cursor={}",
                listed["next_cursor"].as_str().unwrap()
            ),
        )
        .await;
    assert_eq!(
        (rest["items"][0]["id"].clone(), rest["next_cursor"].clone()),
        (json!(id), Value::Null)
    );
    let (status, _) = db
        .get(
            user(CHEN, &RW),
            &format!("/api/v1/docs/pages/{page}/attachments"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    db.close().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn editors_upload_and_delete_and_deleted_bytes_come_back() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let page = db.page(&eng, "Plan", "").await;
    let (status, _) = db
        .call(user(BO, &RW), form(page, "a.txt", "text/plain", b"x"))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = db
        .call(user(CHEN, &RW), form(page, "a.txt", "text/plain", b"x"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = db
        .call(
            user(ANA, &["docs:read"]),
            form(page, "a.txt", "text/plain", b"x"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let empty = Request::post(format!("/api/v1/docs/pages/{page}/attachments"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .body(Body::from(format!("--{BOUNDARY}--\r\n")))
        .unwrap();
    let (status, body) = db.call(user(ANA, &RW), empty).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("docs_upload_invalid"))
    );
    let (_, made) = db
        .call(user(ANA, &RW), form(page, "a.txt", "text/plain", b"x"))
        .await;
    let id = made["id"].as_str().unwrap().to_owned();
    let delete = |who| {
        db.call(
            user(who, &RW),
            Request::delete(format!("/api/v1/docs/attachments/{id}"))
                .body(Body::empty())
                .unwrap(),
        )
    };
    assert_eq!(delete(BO).await.0, StatusCode::FORBIDDEN);
    assert_eq!(delete(CHEN).await.0, StatusCode::NOT_FOUND);
    assert_eq!(delete(ANA).await.0, StatusCode::NO_CONTENT);
    assert_eq!(delete(ANA).await.0, StatusCode::NOT_FOUND);
    let (status, _) = db
        .get(
            user(ANA, &RW),
            &format!("/api/v1/docs/attachments/{id}/content"),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, back) = db
        .call(user(ANA, &RW), form(page, "b.txt", "text/plain", b"x"))
        .await;
    assert_eq!((status, back["id"].clone()), (StatusCode::OK, json!(id)));
    let actions: Vec<String> =
        sqlx::query_scalar("SELECT action FROM omz.audit_log WHERE target = $1 ORDER BY id")
            .bind(format!("attachment:{id}"))
            .fetch_all(&db.pool())
            .await
            .unwrap();
    assert_eq!(
        actions,
        [
            "docs.attachment_created",
            "docs.attachment_deleted",
            "docs.attachment_restored"
        ]
    );
    db.exec(&format!(
        "UPDATE omz.docs_spaces SET archived_at = now() WHERE id = '{}'",
        eng.id
    ))
    .await;
    let (status, _) = db
        .call(user(ANA, &RW), form(page, "c.txt", "text/plain", b"y"))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    db.close().await;
}

#[tokio::test]
async fn uploads_stop_at_sixty_four_mebibytes() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let page = db.page(&eng, "Plan", "").await;
    let big = vec![b'a'; MAX_UPLOAD_BYTES + 1];
    let (status, body) = db
        .call(
            user(ANA, &RW),
            form(page, "big.bin", "application/octet-stream", &big),
        )
        .await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (
            StatusCode::PAYLOAD_TOO_LARGE,
            json!("docs_upload_too_large")
        )
    );
    let ana = db.caller(ANA, &RW).await;
    let upload = Upload {
        filename: None,
        content_type: None,
        bytes: big,
    };
    assert_eq!(
        insert(&db.state, &ana, page, upload)
            .await
            .unwrap_err()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    let fits = Upload {
        filename: None,
        content_type: None,
        bytes: vec![b'b'; MAX_UPLOAD_BYTES],
    };
    let (created, attachment) = insert(&db.state, &ana, page, fits).await.unwrap();
    assert!(created);
    assert_eq!(
        (attachment.size, attachment.filename),
        (i64::try_from(MAX_UPLOAD_BYTES).unwrap(), "file".to_owned())
    );
    db.close().await;
}

#[tokio::test]
async fn the_sweep_deletes_only_old_unnamed_files_and_bytes() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let page = db.page(&eng, "Plan", "").await;
    let doomed = db.page(&eng, "Doomed", "").await;
    let ana = db.caller(ANA, &RW).await;
    let upload = |bytes: &[u8]| Upload {
        filename: Some("f".to_owned()),
        content_type: None,
        bytes: bytes.to_vec(),
    };
    insert(&db.state, &ana, page, upload(b"kept"))
        .await
        .unwrap();
    insert(&db.state, &ana, doomed, upload(b"shared"))
        .await
        .unwrap();
    insert(&db.state, &ana, page, upload(b"shared"))
        .await
        .unwrap();
    insert(&db.state, &ana, doomed, upload(b"lonely"))
        .await
        .unwrap();
    db.exec(&format!("DELETE FROM omz.docs_pages WHERE id = '{doomed}'"))
        .await;
    assert_eq!(
        sweep(&db.state, Duration::from_secs(3600)).await.unwrap(),
        Swept::default()
    );
    db.exec(
        "UPDATE omz.docs_files SET created_at = now() - interval '2 hours'; \
             UPDATE omz.docs_blobs SET created_at = now() - interval '2 hours';",
    )
    .await;
    let swept = sweep(&db.state, Duration::from_secs(3600)).await.unwrap();
    assert_eq!((swept.files, swept.blobs), (2, 1));
    let left: Vec<String> =
        sqlx::query_scalar("SELECT convert_from(bytes, 'UTF8') FROM omz.docs_blobs ORDER BY 1")
            .fetch_all(&db.pool())
            .await
            .unwrap();
    assert_eq!(left, ["kept", "shared"]);
    assert_eq!(
        sweep(&db.state, Duration::ZERO).await.unwrap(),
        Swept::default()
    );
    db.close().await;
}

#[tokio::test]
async fn the_upload_form_is_multipart_in_the_spec() {
    let doc = (crate::spec().openapi)();
    let spec = serde_json::to_value(doc).unwrap();
    let post = &spec["paths"]["/api/v1/docs/pages/{id}/attachments"]["post"];
    assert_eq!(post["operationId"], "docs.attachment_upload");
    assert!(post["requestBody"]["content"]["multipart/form-data"].is_object());
}

#[tokio::test]
async fn the_disk_sweep_keeps_named_young_and_foreign_files() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let (named, lonely) = ("aa".repeat(32), "bb".repeat(32));
    let shard = dir.path().join("aa");
    create_dir(&shard).unwrap();
    for name in [named.as_str(), lonely.as_str(), "notes.txt"] {
        write(shard.join(name), b"x").unwrap();
    }
    write(dir.path().join("stray"), b"x").unwrap();
    db.exec(&format!(
        "INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store) \
         VALUES ('\\x{named}', 1, 'a', 'fs'), ('\\x{lonely}', 1, 'a', 'pg')"
    ))
    .await;
    let mut conn = db.pool().acquire().await.unwrap();
    let hour = Duration::from_secs(3600);
    assert_eq!(sweep_dir(&mut conn, dir.path(), hour).await.unwrap(), 0);
    assert_eq!(
        sweep_dir(&mut conn, dir.path(), Duration::ZERO)
            .await
            .unwrap(),
        1
    );
    assert!(shard.join(&named).exists());
    assert!(!shard.join(&lonely).exists());
    assert!(shard.join("notes.txt").exists());
    assert!(dir.path().join("stray").exists());
    let missing = dir.path().join("missing");
    assert_eq!(
        sweep_dir(&mut conn, &missing, Duration::ZERO)
            .await
            .unwrap(),
        0
    );
    drop(conn);
    db.close().await;
}

#[tokio::test]
async fn a_v1_attachment_link_still_serves_the_bytes_to_readers_only() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let page = db.page(&eng, "Plan", "").await;
    let (_, made) = db
        .call(user(ANA, &RW), form(page, "pic.png", "image/png", PNG_1X2))
        .await;
    let id = made["id"].as_str().unwrap();
    let old = format!("/api/v1/docs/attachments/{id}");
    let response = db.respond(user(BO, &RW), get(&old)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
    assert_eq!(
        to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
        PNG_1X2
    );
    let (status, _) = db.get(user(CHEN, &RW), &old).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    db.close().await;
}
