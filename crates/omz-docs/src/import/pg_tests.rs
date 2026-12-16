use std::env;
use std::str::FromStr;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use omz_core::actor::{Membership, MembershipFuture};
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db, ModuleSpec};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use uuid::Uuid;

const ADA: Uuid = Uuid::from_u128(0xa1);
const BOB: Uuid = Uuid::from_u128(0xb2);
const KEY: Uuid = Uuid::from_u128(0xb3);
const GONE: Uuid = Uuid::from_u128(0xdead);

fn modules() -> Vec<ModuleSpec> {
    vec![omz_identity::spec(), omz_people::spec(), crate::spec()]
}

fn membership(_: &AppState, _: Uuid) -> MembershipFuture<'_> {
    Box::pin(async move {
        Ok(Membership {
            email: String::new(),
            groups: Vec::new(),
        })
    })
}

fn person(id: Uuid, extra: &str) -> Actor {
    Actor::User {
        id,
        email: String::new(),
        roles: ["docs:read", "docs:write", extra]
            .into_iter()
            .filter(|r| !r.is_empty())
            .map(str::to_owned)
            .collect(),
    }
}

async fn call(
    router: &Router,
    actor: Option<Actor>,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    if body.is_some() {
        request = request.header(header::CONTENT_TYPE, "application/json");
    }
    let mut request = request
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    if let Some(actor) = actor {
        request.extensions_mut().insert(actor);
    }
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn map(pool: &PgPool, kind: &str, source_id: &str, target: Uuid, version: Option<i32>) {
    sqlx::query(
        "INSERT INTO omz.docs_import_map (source, source_kind, source_id, target_id, source_version) \
         VALUES ('confluence', $1, $2, $3, $4)",
    )
    .bind(kind)
    .bind(source_id)
    .bind(target)
    .bind(version)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "one walk through every answer")]
async fn the_map_answers_importers_only_and_says_where_each_record_landed() {
    let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
        eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
        return;
    };
    let admin = PgPool::connect(&base).await.unwrap();
    let name = format!("omz_docs_import_{}", Uuid::now_v7().simple());
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
        .execute(&admin)
        .await
        .unwrap();
    let url = PgConnectOptions::from_str(&base)
        .unwrap()
        .database(&name)
        .to_url_lossy()
        .to_string();
    let state = AppState::new(Config::default(), modules(), setup_authenticator).unwrap();
    state
        .attach_db(Db::connect(&url).await.unwrap())
        .await
        .unwrap();
    state.set_membership(membership).unwrap();
    let pool = state.db().unwrap().pool().clone();
    sqlx::query(
        "INSERT INTO omz.people (id, email, name, active) VALUES \
         ($1, 'ada@example.org', 'Ada', true), ($2, 'bob@example.org', 'Bob', true), ($3, 'kim@example.org', 'Kim', true)",
    )
    .bind(ADA)
    .bind(BOB)
    .bind(KEY)
    .execute(&pool)
    .await
    .unwrap();
    let router = (crate::spec().routes)(state.clone());
    let importer = Some(person(BOB, "docs:admin"));
    let ada = Some(person(ADA, ""));

    let (_, space) = call(
        &router,
        ada.clone(),
        Method::POST,
        "/api/v1/docs/spaces",
        Some(json!({"key": "ENG", "name": "Engineering"})),
    )
    .await;
    let space_id: Uuid = serde_json::from_value(space["id"].clone()).unwrap();
    let page = |title: &str| json!({"space_key": "ENG", "title": title, "format": "markdown", "content": title});
    let (_, live) = call(
        &router,
        ada.clone(),
        Method::POST,
        "/api/v1/docs/pages",
        Some(page("live")),
    )
    .await;
    let live: Uuid = serde_json::from_value(live["id"].clone()).unwrap();
    let (_, binned) = call(
        &router,
        ada.clone(),
        Method::POST,
        "/api/v1/docs/pages",
        Some(page("binned")),
    )
    .await;
    let binned: Uuid = serde_json::from_value(binned["id"].clone()).unwrap();
    let (status, _) = call(
        &router,
        ada.clone(),
        Method::DELETE,
        &format!("/api/v1/docs/pages/{binned}"),
        None,
    )
    .await;
    assert!(status.is_success());
    let (_, me) = call(&router, ada.clone(), Method::GET, "/api/v1/docs/me", None).await;
    let own: Uuid = serde_json::from_value(me["personal_space"]["id"].clone()).unwrap();
    let own_key = me["personal_space"]["key"].as_str().unwrap().to_owned();

    map(&pool, "page", "100", live, Some(4)).await;
    map(&pool, "page", "101", binned, Some(1)).await;
    map(&pool, "page", "102", GONE, None).await;
    map(&pool, "space", "100", space_id, None).await;
    map(&pool, "space", "~ada", own, None).await;
    map(&pool, "comment", "100", KEY, None).await;
    map(&pool, "attachment", "100", KEY, None).await;
    map(&pool, "attachment", "200", KEY, None).await;
    map(&pool, "comment", "200", GONE, None).await;

    let get = |q: &str, who: Option<Actor>| {
        let router = router.clone();
        let uri = format!("/api/v1/docs/import/map?{q}");
        async move { call(&router, who, Method::GET, &uri, None).await }
    };
    for who in [
        None,
        ada.clone(),
        Some(Actor::Setup),
        Some(Actor::ApiKey {
            key_id: Uuid::nil(),
            owner: BOB,
            scopes: vec!["docs:read".into(), "docs:write".into()],
        }),
    ] {
        let (status, _) = get("nonsense", who).await;
        assert!(
            matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED),
            "{status}"
        );
    }
    let (status, _) = get("source=confluence&source_id=100", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, body) = get("source=confluence&source_id=100", importer.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({"target_id": live, "kind": "page", "source_version": 4})
    );
    let (_, body) = get(
        "source=confluence&source_id=100&kind=space",
        importer.clone(),
    )
    .await;
    assert_eq!(
        body,
        json!({"target_id": space_id, "kind": "space", "source_version": null, "key": "ENG", "handed_over": false})
    );
    let (_, body) = get("source=confluence&source_id=~ada", importer.clone()).await;
    assert_eq!(
        body,
        json!({"target_id": own, "kind": "space", "source_version": null, "key": own_key, "handed_over": true})
    );
    let (_, body) = get("source=confluence&source_id=101", importer.clone()).await;
    assert_eq!(body["deleted"], "trash");
    let (_, body) = get("source=confluence&source_id=102", importer.clone()).await;
    assert_eq!(
        body,
        json!({"target_id": GONE, "kind": "page", "source_version": null, "deleted": "purged"})
    );
    let (_, body) = get(
        "source=confluence&source_id=100&kind=comment",
        importer.clone(),
    )
    .await;
    assert_eq!(
        body,
        json!({"target_id": KEY, "kind": "comment", "source_version": null})
    );
    let (_, body) = get("source=confluence&source_id=200", importer.clone()).await;
    assert_eq!(body["kind"], "attachment");
    let (_, body) = get(
        "source=confluence&source_id=200&kind=comment",
        importer.clone(),
    )
    .await;
    assert_eq!(body["target_id"], json!(GONE));

    let (status, body) = get("source=confluence&source_id=999", importer.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _) = get("source=jira&source_id=100", importer.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get(
        "source=confluence&source_id=100&kind=label",
        importer.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, body) = get("source=confluence", importer.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["code"], "invalid_query");
    let (status, _) = get(
        "source=confluence&source_id=100",
        Some(person(ADA, "admin")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let doc = (crate::spec().openapi)();
    let op = doc.paths.paths["/api/v1/docs/import/map"]
        .get
        .as_ref()
        .unwrap();
    assert_eq!(op.operation_id.as_deref(), Some("docs.import_map"));

    drop(router);
    pool.close().await;
    sqlx::query(AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)")))
        .execute(&admin)
        .await
        .unwrap();
}
