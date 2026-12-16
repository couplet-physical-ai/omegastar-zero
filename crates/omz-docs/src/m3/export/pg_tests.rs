use std::io::{Cursor, Read as _};

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use uuid::Uuid;
use zip::ZipArchive;

use super::MAX_PAGES;
use crate::m3::search::fixture::{ANA, BO, CHEN, RW, TestDb, person, user};

const HIDDEN: &str = "Secret plans";

async fn export(db: &TestDb, who: Uuid, page: Uuid, query: &str) -> Response {
    db.respond(
        user(who, &RW),
        Request::get(format!("/api/v1/docs/pages/{page}/export?{query}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await
}

async fn text(response: Response) -> String {
    String::from_utf8(
        to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap()
}

fn header_of(response: &Response, name: header::HeaderName) -> String {
    response.headers()[name].to_str().unwrap().to_owned()
}

async fn files(response: Response) -> Vec<(String, String)> {
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let mut archive = ZipArchive::new(Cursor::new(bytes.to_vec())).unwrap();
    let mut out = Vec::new();
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).unwrap();
        let mut body = String::new();
        file.read_to_string(&mut body).unwrap();
        out.push((file.name().unwrap().to_string(), body));
    }
    out.sort();
    out
}

async fn set_content(db: &TestDb, page: Uuid, json: &str) {
    db.exec(&format!(
        "UPDATE omz.docs_pages SET content_json = '{json}'::jsonb WHERE id = '{page}'"
    ))
    .await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One database per scenario: its setup and every check against it stay together."
)]
async fn single_pages_export_as_markdown_html_and_print() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 4), (&person(BO), 1)])
        .await;
    let ana_only = db.acl(&[(&person(ANA), 4)]).await;
    let secret = db.page_in(&eng, ana_only, None, (HIDDEN, "")).await;
    let page = db.page(&eng, "Launch Plan", "").await;
    set_content(
        &db,
        page,
        &format!(
            r#"{{"type":"doc","content":[{{"type":"paragraph","attrs":{{"blockId":"para-one"}},"content":[
                {{"type":"text","text":"See "}},
                {{"type":"pageLink","attrs":{{"pageId":"{secret}"}}}}]}}]}}"#
        ),
    )
    .await;
    let md = export(&db, BO, page, "format=markdown").await;
    assert_eq!(md.status(), StatusCode::OK);
    assert_eq!(
        header_of(&md, header::CONTENT_TYPE),
        "text/markdown; charset=utf-8"
    );
    assert_eq!(
        header_of(&md, header::CONTENT_DISPOSITION),
        "attachment; filename=\"launch-plan.md\"; filename*=UTF-8''launch-plan.md"
    );
    assert_eq!(header_of(&md, header::CACHE_CONTROL), "private, no-store");
    assert_eq!(header_of(&md, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
    assert_eq!(md.headers()["x-docs-export-cut"], "false");
    assert!(!md.headers().contains_key(header::CONTENT_SECURITY_POLICY));
    let body = text(md).await;
    assert!(body.starts_with("# Launch Plan\n\nSee "), "{body}");
    assert!(!body.contains("b:para-one"), "{body}");
    assert!(!body.contains(HIDDEN), "titles follow the reader: {body}");
    assert_eq!(
        text(export(&db, BO, page, "").await).await,
        body,
        "markdown is the default"
    );
    assert!(
        text(export(&db, ANA, page, "format=markdown").await)
            .await
            .contains(HIDDEN)
    );

    let html = export(&db, BO, page, "format=html").await;
    assert_eq!(
        header_of(&html, header::CONTENT_TYPE),
        "text/html; charset=utf-8"
    );
    assert!(header_of(&html, header::CONTENT_SECURITY_POLICY).starts_with("sandbox;"));
    assert!(header_of(&html, header::CONTENT_DISPOSITION).contains("launch-plan.html"));
    let html = text(html).await;
    assert!(
        html.contains("<h1 class=\"os-export-title\">Launch Plan</h1>"),
        "{html}"
    );
    assert!(!html.contains("@page"));
    let print = export(&db, BO, page, "format=print").await;
    assert!(header_of(&print, header::CONTENT_DISPOSITION).contains("launch-plan.print.html"));
    assert!(text(print).await.contains("@page{"));
    assert_eq!(
        export(&db, BO, page, "format=pdf").await.status(),
        StatusCode::BAD_REQUEST
    );

    db.exec(&format!(
        "UPDATE omz.docs_pages SET damage = '{{\"blocks\":[],\"elements\":9,\"cut\":\"elements\"}}' WHERE id = '{page}'"
    ))
    .await;
    let cut = export(&db, BO, page, "format=markdown").await;
    assert_eq!(cut.headers()["x-docs-export-cut"], "true");
    assert!(
        text(cut)
            .await
            .contains("> **This export stops at the page limits.**")
    );

    assert_eq!(
        export(&db, CHEN, page, "").await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        export(&db, BO, secret, "").await.status(),
        StatusCode::NOT_FOUND
    );
    let no_scope = db
        .respond(
            user(BO, &[]),
            Request::get(format!("/api/v1/docs/pages/{page}/export"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(no_scope.status(), StatusCode::FORBIDDEN);
    db.exec(&format!(
        "UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = '{page}'"
    ))
    .await;
    assert_eq!(
        export(&db, BO, page, "").await.status(),
        StatusCode::NOT_FOUND
    );
    let audits: i64 =
        sqlx::query_scalar("SELECT count(*) FROM omz.audit_log WHERE action LIKE '%export%'")
            .fetch_one(&db.pool())
            .await
            .unwrap();
    assert_eq!(audits, 0, "exports are reads");
    db.close().await;
}

#[tokio::test]
async fn subtrees_export_as_a_zip_without_hidden_branches() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 4), (&person(BO), 1)])
        .await;
    let ana_only = db.acl(&[(&person(ANA), 4)]).await;
    let root = db.page(&eng, "Root", "").await;
    let child = db.page_in(&eng, eng.acl, Some(root), ("Child", "")).await;
    let hidden = db.page_in(&eng, ana_only, Some(root), (HIDDEN, "")).await;
    db.page_in(&eng, eng.acl, Some(hidden), ("Under hidden", ""))
        .await;
    let grandchild = db
        .page_in(&eng, eng.acl, Some(child), ("Grandchild", ""))
        .await;
    let short = |id: Uuid| id.simple().to_string().split_off(24);

    let zip = export(&db, BO, root, "format=zip").await;
    assert_eq!(zip.status(), StatusCode::OK);
    assert_eq!(header_of(&zip, header::CONTENT_TYPE), "application/zip");
    assert!(header_of(&zip, header::CONTENT_DISPOSITION).contains("filename=\"root.zip\""));
    let names: Vec<String> = files(zip).await.into_iter().map(|(name, _)| name).collect();
    let root_dir = format!("root-{}", short(root));
    let child_dir = format!("{root_dir}/child-{}", short(child));
    assert_eq!(names.len(), 3, "{names:?}");
    assert!(
        names.contains(&format!(
            "{child_dir}/grandchild-{}/index.md",
            short(grandchild)
        )),
        "{names:?}"
    );
    assert!(
        names.contains(&format!("{child_dir}/index.md")),
        "{names:?}"
    );
    assert!(names.contains(&format!("{root_dir}/index.md")), "{names:?}");

    let html = files(export(&db, BO, root, "format=html&children=true").await).await;
    assert!(
        html.iter()
            .all(|(name, body)| name.ends_with("/index.html") && body.contains("<!doctype html")),
        "{html:?}"
    );
    let all = files(export(&db, ANA, root, "children=true").await).await;
    assert_eq!(all.len(), 5);
    assert!(
        all.iter()
            .any(|(_, body)| body.starts_with(&format!("# {HIDDEN}")))
    );
    let one = export(&db, BO, child, "children=false").await;
    assert!(text(one).await.starts_with("# Child"));
    db.close().await;
}

#[tokio::test]
async fn zips_stop_at_the_page_limit_and_on_cycles() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db.space("ENG", &[(&person(ANA), 4)]).await;
    let root = db.page(&eng, "Root", "").await;
    db.exec(&format!(
        "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) \
         SELECT '{}', '{root}', 'b' || n, 'P' || n, '{}' FROM generate_series(1, {}) n",
        eng.id,
        eng.acl,
        MAX_PAGES - 1
    ))
    .await;
    assert_eq!(
        export(&db, ANA, root, "format=zip").await.status(),
        StatusCode::OK
    );
    db.exec(&format!(
        "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) VALUES ('{}', '{root}', 'c', 'One more', '{}')",
        eng.id, eng.acl
    ))
    .await;
    let big = export(&db, ANA, root, "format=zip").await;
    assert_eq!(big.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(text(big).await.contains("docs_too_large"));
    assert_eq!(export(&db, ANA, root, "").await.status(), StatusCode::OK);

    let a = db.page(&eng, "A", "").await;
    let b = db.page_in(&eng, eng.acl, Some(a), ("B", "")).await;
    db.exec(&format!(
        "UPDATE omz.docs_pages SET parent_id = '{b}' WHERE id = '{a}'"
    ))
    .await;
    let cycle = export(&db, ANA, a, "format=zip").await;
    assert_eq!(cycle.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(text(cycle).await.contains("docs_tree_inconsistent"));
    db.close().await;
}
