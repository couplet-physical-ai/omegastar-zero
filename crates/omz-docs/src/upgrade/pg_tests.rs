use std::env;
use std::iter;
use std::ptr;
use std::str::FromStr;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use omz_core::actor::{Membership, MembershipFuture};
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db, ModuleSpec, run_migrations, settings};
use serde_json::{Value, json};
use sqlx::migrate::Migrator;
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::time;
use tower::ServiceExt;
use uuid::Uuid;
use yrs::Transact;
use yrs::updates::decoder::Decode;

use super::{DONE, Report, from_v1, run, spawn};

const ANA: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_00a1);
const BO: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_00b2);
const CHEN: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_00c3);
const DAN: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_00d4);
const BO2: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_00b9);
const GONE: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_00e5);

const S_ENG: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_1001);
const S_OPS: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_1002);
const S_TWIN: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_1003);

const P_RICH: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2001);
const P_FIRST: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2002);
const P_CHILD: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2003);
const P_BIN: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2004);
const P_BIN_KID: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2005);
const P_BROKEN: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2006);
const P_OPS: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_2007);

const C_ANA: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_3001);
const C_GONE: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_3002);
const A_PNG: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_4001);
const A_TXT: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_4002);
const T_ENG: Uuid = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_5001);

struct TestDb {
    admin: PgPool,
    name: String,
    url: String,
}

impl TestDb {
    async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_docs_upgrade_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy()
            .to_string();
        Some(Self { admin, name, url })
    }

    async fn close(self) {
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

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

/// A database migrated the way a v0.1.1 install left it, with `seed` written into the v0.1 tables.
async fn v1_database(test_db: &TestDb, seed: &str) {
    let db = Db::connect(&test_db.url).await.unwrap();
    let specs = modules();
    let docs = crate::spec().migrator.unwrap();
    let v1 = Migrator::with_migrations(docs.iter().filter(|m| m.version < 8002).cloned().collect());
    let first: Vec<&Migrator> = iter::once(&omz_core::MIGRATOR)
        .chain(
            specs
                .iter()
                .filter_map(|s| s.migrator)
                .filter(|m| !ptr::eq(*m, docs)),
        )
        .chain(iter::once(&v1))
        .collect();
    run_migrations(&db, &first).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(seed.to_owned()))
        .execute(db.pool())
        .await
        .unwrap();
    db.pool().close().await;
}

/// The v0.2 server state over that database: attaching it runs the v0.2 migrations.
async fn upgraded(test_db: &TestDb) -> (AppState, PgPool) {
    let state = AppState::new(Config::default(), modules(), setup_authenticator).unwrap();
    state
        .attach_db(Db::connect(&test_db.url).await.unwrap())
        .await
        .unwrap();
    state.set_membership(membership).unwrap();
    let pool = state.db().unwrap().pool().clone();
    (state, pool)
}

fn people_sql() -> String {
    format!(
        "INSERT INTO omz.people (id, email, name, active) VALUES \
           ('{ANA}', 'ana@example.org', 'Ana Diaz', true), ('{BO}', 'bo@example.org', 'Bo Li', true), \
           ('{CHEN}', 'chen@example.org', 'Chen Wu', false), ('{DAN}', 'dan@example.org', 'Dan Ito', true), \
           ('{BO2}', 'bo@elsewhere.org', 'Bo Two', true);"
    )
}

fn seed() -> String {
    let rich = json!({"type":"doc","content":[
        {"type":"heading","attrs":{"level":1},"content":[{"type":"text","text":"Release checklist"}]},
        {"type":"paragraph","content":[
            {"type":"text","text":"Ask "},
            {"type":"text","text":"@Bo Li","marks":[{"type":"link","attrs":{"href":format!("person:{BO}")}}]},
            {"type":"text","text":" and read "},
            {"type":"text","text":"notes","marks":[{"type":"link","attrs":{"href":format!("/api/v1/docs/attachments/{A_TXT}")}}]},
            {"type":"text","text":" with "},
            {"type":"text","text":"care","marks":[{"type":"bold"},{"type":"italic"}]},
            {"type":"hardBreak"},
            {"type":"text","text":"x = 1","marks":[{"type":"code"}]},
            {"type":"text","text":" cc @ana and @ghost, @bo or @bo@example.org."}]},
        {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"tag the build"}]}]}]},
        {"type":"orderedList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"ship it"}]}]}]},
        {"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":true},"content":[{"type":"paragraph","content":[{"type":"text","text":"tests green"}]}]}]},
        {"type":"blockquote","content":[{"type":"paragraph","content":[{"type":"text","text":"quoted wisdom"}]}]},
        {"type":"codeBlock","attrs":{"language":null},"content":[{"type":"text","text":"make release"}]},
        {"type":"horizontalRule"},
        {"type":"table","content":[
            {"type":"tableRow","content":[{"type":"tableHeader","content":[{"type":"paragraph","content":[{"type":"text","text":"Owner"}]}]}]},
            {"type":"tableRow","content":[{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"platform"}]}]}]}]},
        {"type":"image","attrs":{"src":format!("/api/v1/docs/attachments/{A_PNG}"),"alt":"diagram.png","title":"diagram.png"}}
    ]});
    let simple = |text: &str| json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]});
    let first = simple("first page body");
    let child = simple("child body");
    let bin = simple("trashed body");
    let ops = simple("secret ops plan for @dan and @bo");
    let rev1 = simple("draft one");
    format!(
        "{people}
        INSERT INTO omz.docs_spaces (id, key, name, description, icon, visibility, created_by, created_at) VALUES
          ('{S_ENG}', 'eng-docs', 'Engineering', 'How we build', '📘', 'everyone', '{ANA}', '2026-01-01T00:00:00Z'),
          ('{S_OPS}', 'ops', 'Operations', '', NULL, 'members', '{BO}', '2026-01-02T00:00:00Z'),
          ('{S_TWIN}', 'engdocs', 'Twin', '', '', 'members', '{GONE}', '2026-01-03T00:00:00Z');
        INSERT INTO omz.docs_space_members (space_id, person_id, level) VALUES
          ('{S_OPS}', '{ANA}', 'read'), ('{S_OPS}', '{GONE}', 'write'), ('{S_OPS}', '{BO}', 'read');
        INSERT INTO omz.docs_space_groups (space_id, group_key, level) VALUES
          ('{S_OPS}', 'Eng-Leads', 'read'), ('{S_OPS}', 'writers', 'write'), ('{S_OPS}', 'bad key', 'write');
        INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by,
                                    updated_by, updated_at, version, deleted_at) VALUES
          ('{P_RICH}', '{S_ENG}', NULL, 2048, 'Release', '{rich}', 'Release checklist', '{ANA}', '{BO}',
           '2026-02-01T00:00:00Z', 3, NULL),
          ('{P_FIRST}', '{S_ENG}', NULL, 1024, 'First', '{first}', 'first page body', '{ANA}', '{ANA}',
           '2026-02-02T00:00:00Z', 1, NULL),
          ('{P_CHILD}', '{S_ENG}', '{P_RICH}', 1024, 'Child', '{child}', 'child body', '{GONE}', '{GONE}',
           '2026-02-03T00:00:00Z', 1, NULL),
          ('{P_BIN}', '{S_ENG}', '{P_RICH}', 2048, 'Binned', '{bin}', 'trashed body', '{ANA}', '{ANA}',
           '2026-02-04T00:00:00Z', 1, '2026-03-01T00:00:00Z'),
          ('{P_BIN_KID}', '{S_ENG}', '{P_BIN}', 1024, 'Binned kid', '{bin}', 'trashed body', '{ANA}', '{ANA}',
           '2026-02-05T00:00:00Z', 1, '2026-03-01T00:00:00Z'),
          ('{P_BROKEN}', '{S_ENG}', NULL, 4096, 'Broken', '\"not a document\"', 'legacy words here', '{ANA}',
           '{ANA}', '2026-02-06T00:00:00Z', 1, NULL),
          ('{P_OPS}', '{S_OPS}', NULL, 1024, 'Ops plan', '{ops}', 'secret ops plan', '{BO}', '{BO}',
           '2026-02-07T00:00:00Z', 1, NULL);
        INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id, created_at) VALUES
          ('{P_RICH}', 1, 'Draft', '{rev1}', '{ANA}', '2026-01-10T00:00:00Z'),
          ('{P_RICH}', 2, 'Release', '{rich}', '{GONE}', '2026-01-11T00:00:00Z');
        INSERT INTO omz.docs_comments (id, page_id, anchor_text, body, author_id, resolved, created_at) VALUES
          ('{C_ANA}', '{P_RICH}', 'the build', 'Can you check this, [@Bo Li](person:{BO})?', '{ANA}', true,
           '2026-02-10T00:00:00Z'),
          ('{C_GONE}', '{P_RICH}', NULL, 'old **note** for @Dan', '{GONE}', false, '2026-02-11T00:00:00Z');
        INSERT INTO omz.docs_favorites (page_id, person_id) VALUES ('{P_RICH}', '{ANA}'), ('{P_RICH}', '{GONE}');
        INSERT INTO omz.docs_recent_views (page_id, person_id, viewed_at) VALUES
          ('{P_FIRST}', '{ANA}', '2026-02-20T00:00:00Z');
        INSERT INTO omz.docs_templates (id, space_id, title, description, content, created_by) VALUES
          ('{T_ENG}', '{S_ENG}', 'Runbook', 'Steps', '{first}', '{ANA}');
        INSERT INTO omz.docs_attachments (id, page_id, file_name, content_type, bytes, uploaded_by, created_at) VALUES
          ('{A_PNG}', '{P_RICH}', 'diagram.png', 'image/png', '\\x89504e47', '{ANA}', '2026-01-05T00:00:00Z'),
          ('{A_TXT}', '{P_RICH}', 'notes.txt', 'text/plain', '\\x6e6f746573', '{GONE}', '2026-01-06T00:00:00Z');",
        people = people_sql(),
    )
}

fn actor(id: Uuid) -> Actor {
    Actor::User {
        id,
        email: String::new(),
        roles: vec!["docs:read".to_owned(), "docs:write".to_owned()],
    }
}

async fn get(router: &Router, who: Actor, uri: &str) -> (StatusCode, Value) {
    let mut request = Request::get(uri).body(Body::empty()).unwrap();
    request.extensions_mut().insert(who);
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn counts(pool: &PgPool) -> Vec<i64> {
    let tables = [
        "docs_spaces",
        "docs_acls",
        "docs_acl_grants",
        "docs_space_aliases",
        "docs_pages",
        "docs_page_state",
        "docs_page_versions",
        "docs_page_version_counters",
        "docs_comments",
        "docs_mentions",
        "docs_files",
        "docs_blobs",
        "docs_page_attachments",
        "docs_templates",
        "docs_stars",
        "docs_visits",
    ];
    let mut out = Vec::new();
    for t in tables {
        let n: i64 = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM omz.{t}")))
            .fetch_one(pool)
            .await
            .unwrap();
        out.push(n);
    }
    out
}

async fn grants(pool: &PgPool, space: Uuid) -> Vec<(String, i16)> {
    sqlx::query_as(
        "SELECT g.principal, g.level FROM omz.docs_acl_grants g JOIN omz.docs_spaces s ON s.acl_id = g.acl_id \
         WHERE s.id = $1 ORDER BY g.principal",
    )
    .bind(space)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The document the collaborative editor reads from Yjs state `state`.
fn editor_reads(state: &[u8]) -> omz_docmodel::Doc {
    let ydoc = yrs::Doc::new();
    let frag = ydoc.get_or_insert_xml_fragment(omz_docmodel::FRAGMENT);
    ydoc.transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    omz_docmodel::read_y(&ydoc.transact(), &frag)
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "one upgrade walked end to end")]
#[expect(clippy::type_complexity, reason = "rows read back as tuples")]
async fn a_v1_install_comes_up_with_every_page_readable_and_converts_once() {
    let Some(test_db) = TestDb::create().await else {
        return;
    };
    v1_database(&test_db, &seed()).await;
    let (state, pool) = upgraded(&test_db).await;

    let report = from_v1(&state).await.unwrap().unwrap();
    assert_eq!(
        report,
        Report {
            spaces: 3,
            pages: 7,
            versions: 2,
            comments: 2,
            attachments: 2,
            templates: 1,
            stars: 1,
            visits: 1,
            damaged: vec![P_BROKEN],
        }
    );
    let after_first = counts(&pool).await;
    assert_eq!(from_v1(&state).await.unwrap(), None);
    sqlx::query("DELETE FROM omz.settings WHERE key = $1")
        .bind(DONE)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(from_v1(&state).await.unwrap(), Some(Report::default()));
    assert_eq!(counts(&pool).await, after_first);

    let spaces: Vec<(Uuid, String, String, String, Option<String>, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, key, name, description, icon, kind, created_by FROM omz.docs_spaces ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        spaces,
        [
            (
                S_ENG,
                "ENGDOCS".into(),
                "Engineering".into(),
                "How we build".into(),
                Some("📘".into()),
                "team".into(),
                Some(ANA)
            ),
            (
                S_OPS,
                "OPS".into(),
                "Operations".into(),
                String::new(),
                None,
                "team".into(),
                Some(BO)
            ),
            (
                S_TWIN,
                "ENGDOCS2".into(),
                "Twin".into(),
                String::new(),
                None,
                "team".into(),
                None
            ),
        ]
    );
    let aliases: Vec<(String, Uuid)> =
        sqlx::query_as("SELECT old_key, space_id FROM omz.docs_space_aliases ORDER BY old_key")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        aliases,
        [
            ("eng-docs".into(), S_ENG),
            ("engdocs".into(), S_TWIN),
            ("ops".into(), S_OPS)
        ]
    );
    assert_eq!(
        grants(&pool, S_ENG).await,
        [("everyone".into(), 3), (format!("person:{ANA}"), 4)]
    );
    assert_eq!(
        grants(&pool, S_OPS).await,
        [
            (format!("person:{ANA}"), 1),
            (format!("person:{BO}"), 4),
            ("role:eng-leads".into(), 1),
            ("role:writers".into(), 3),
        ]
    );
    assert_eq!(grants(&pool, S_TWIN).await, Vec::<(String, i16)>::new());

    let tree: Vec<(Uuid, Option<Uuid>, String, Option<Uuid>, i64, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, parent_id, position, trash_root, content_rev, created_by, updated_by FROM omz.docs_pages ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let row = |id: Uuid| tree.iter().find(|r| r.0 == id).unwrap().clone();
    assert_eq!(row(P_CHILD).1, Some(P_RICH));
    assert_eq!(row(P_BIN_KID).1, Some(P_BIN));
    assert!(row(P_FIRST).2 < row(P_RICH).2 && row(P_RICH).2 < row(P_BROKEN).2);
    assert!(row(P_CHILD).2 < row(P_BIN).2);
    assert_eq!(row(P_BIN).3, Some(P_BIN));
    assert_eq!(row(P_BIN_KID).3, Some(P_BIN));
    assert_eq!(row(P_RICH).3, None);
    assert_eq!(
        (row(P_RICH).4, row(P_RICH).5, row(P_RICH).6),
        (3, Some(ANA), Some(BO))
    );
    assert_eq!((row(P_CHILD).5, row(P_CHILD).6), (None, None));
    let times: (String, String, String) = sqlx::query_as(
        "SELECT created_at::text, edited_at::text, (SELECT created_at::text FROM omz.docs_pages WHERE id = $2) \
         FROM omz.docs_pages WHERE id = $1",
    )
    .bind(P_RICH)
    .bind(P_FIRST)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        times,
        (
            "2026-01-10 00:00:00+00".into(),
            "2026-02-01 00:00:00+00".into(),
            "2026-02-02 00:00:00+00".into()
        )
    );

    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT omz.docs_space_key(k) FROM unnest($1::text[]) WITH ORDINALITY AS t(k, n) ORDER BY n",
    )
    .bind(&["eng-docs", "ops", "OPS", "engdocs", "nope"][..])
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(keys, ["ENGDOCS", "OPS", "OPS", "ENGDOCS2", "nope"]);

    let router = (crate::spec().routes)(state.clone());
    let (status, by_old) = get(&router, actor(ANA), "/api/v1/docs/spaces/eng-docs").await;
    assert_eq!(status, StatusCode::OK, "{by_old}");
    assert_eq!(by_old["key"], "ENGDOCS");
    let (status, tree) = get(&router, actor(ANA), "/api/v1/docs/spaces/eng-docs/tree").await;
    assert_eq!(status, StatusCode::OK, "{tree}");
    let (status, _) = get(&router, actor(ANA), "/api/v1/docs/spaces/no-such-key").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, no_home) = get(
        &router,
        actor(ANA),
        "/api/v1/docs/resolve?url=%2Fapp%2Fdocs%2Feng-docs",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{no_home}");
    assert_eq!(no_home["page"]["space_key"], "ENGDOCS", "{no_home}");
    sqlx::query("UPDATE omz.docs_spaces SET home_page_id = $1 WHERE id = $2")
        .bind(P_FIRST)
        .bind(S_ENG)
        .execute(&pool)
        .await
        .unwrap();
    let (status, resolved) = get(
        &router,
        actor(ANA),
        "/api/v1/docs/resolve?url=%2Fapp%2Fdocs%2Feng-docs",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resolved}");
    assert_eq!(resolved["page"]["id"], json!(P_FIRST.to_string()));
    assert_eq!(resolved["page"]["space_key"], "ENGDOCS");
    let (status, unknown) = get(
        &router,
        actor(ANA),
        "/api/v1/docs/resolve?url=%2Fapp%2Fdocs%2Fno-such-key",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unknown["page"], Value::Null);
    let (status, page) = get(
        &router,
        actor(BO),
        &format!("/api/v1/docs/pages/{P_RICH}?format=markdown"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{page}");
    let md = page["content"].as_str().unwrap();
    for part in [
        "# Release checklist",
        &format!("@[Bo Li](person:{BO})"),
        &format!("cc @[Ana Diaz](person:{ANA}) and @ghost, @bo or @[Bo Li](person:{BO})."),
        &format!("(/api/v1/docs/attachments/{A_TXT}/content)"),
        "**_care_**",
        "`x = 1`",
        "- tag the build",
        "1. ship it",
        "- [x] tests green",
        "> quoted wisdom",
        "make release",
        "platform",
    ] {
        assert!(md.contains(part), "{part} in {md}");
    }
    let (status, json_page) =
        get(&router, actor(ANA), &format!("/api/v1/docs/pages/{P_RICH}")).await;
    assert_eq!(status, StatusCode::OK);
    let blocks = json_page["content"]["content"].as_array().unwrap();
    assert!(
        blocks.iter().all(|b| b["attrs"]["blockId"].is_string()),
        "{blocks:?}"
    );
    let image = blocks.iter().find(|b| b["type"] == "image").unwrap();
    let png_file: Uuid =
        sqlx::query_scalar("SELECT blob_id FROM omz.docs_page_attachments WHERE id = $1")
            .bind(A_PNG)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(image["attrs"]["attachmentId"], json!(A_PNG.to_string()));
    assert_eq!(image["attrs"]["blobId"], json!(png_file.to_string()));
    assert_eq!(image["attrs"]["alt"], "diagram.png");

    for (who, id, expected) in [
        (ANA, P_OPS, StatusCode::OK),
        (BO, P_OPS, StatusCode::OK),
        (DAN, P_OPS, StatusCode::NOT_FOUND),
        (DAN, P_FIRST, StatusCode::OK),
        (DAN, P_CHILD, StatusCode::OK),
        (ANA, P_BIN, StatusCode::NOT_FOUND),
    ] {
        let (status, body) = get(
            &router,
            actor(who),
            &format!("/api/v1/docs/pages/{id}?format=text"),
        )
        .await;
        assert_eq!(status, expected, "{who} {id} {body}");
    }
    let (_, ops) = get(
        &router,
        actor(ANA),
        &format!("/api/v1/docs/pages/{P_OPS}?format=text"),
    )
    .await;
    assert!(
        ops["content"]
            .as_str()
            .unwrap()
            .contains("secret ops plan for @dan and @Bo Li"),
        "{ops}"
    );
    let (status, _) = get(
        &router,
        actor(CHEN),
        &format!("/api/v1/docs/pages/{P_FIRST}"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (_, broken) = get(
        &router,
        actor(ANA),
        &format!("/api/v1/docs/pages/{P_BROKEN}?format=text"),
    )
    .await;
    let text = broken["content"].as_str().unwrap();
    assert!(
        text.contains("legacy words here") && text.contains("could not be converted"),
        "{text}"
    );

    let bodies: Vec<(Uuid, Value, i64, Vec<u8>)> = sqlx::query_as(
        "SELECT p.id, p.content_json, s.seq, s.state FROM omz.docs_pages p \
         JOIN omz.docs_page_state s ON s.page_id = p.id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(bodies.len(), 7);
    for (id, json, seq, state) in bodies {
        assert!(omz_docmodel::validate(json.clone()).is_ok(), "{id}");
        assert_eq!(seq, 0);
        assert_eq!(editor_reads(&state).to_json(), json, "{id}");
    }
    let hits: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM omz.docs_pages WHERE search @@ websearch_to_tsquery('english', $1) ORDER BY id",
    )
    .bind("quoted wisdom")
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(hits, [P_RICH]);

    let bytes: Vec<(Uuid, String, String, i64, Vec<u8>, Option<Uuid>)> = sqlx::query_as(
        "SELECT a.id, a.filename, a.mime, a.size_bytes, b.bytes, a.created_by FROM omz.docs_page_attachments a \
         JOIN omz.docs_files f ON f.id = a.blob_id JOIN omz.docs_blobs b ON b.sha256 = f.sha256 \
         WHERE a.page_id = $1 ORDER BY a.id",
    )
    .bind(P_RICH)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        bytes,
        [
            (
                A_PNG,
                "diagram.png".into(),
                "image/png".into(),
                4,
                vec![0x89, 0x50, 0x4e, 0x47],
                Some(ANA)
            ),
            (
                A_TXT,
                "notes.txt".into(),
                "text/plain".into(),
                5,
                b"notes".to_vec(),
                None
            ),
        ]
    );

    let versions: Vec<(i32, String, String, i64, Option<Uuid>, Vec<Uuid>, String, usize)> = sqlx::query_as(
        "SELECT number, kind, title, content_rev, author_id, contributors, content_json::text, length(state) \
           FROM omz.docs_page_versions WHERE page_id = $1 ORDER BY number",
    )
    .bind(P_RICH)
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .map(|(n, k, t, r, a, c, j, l): (i32, String, String, i64, Option<Uuid>, Vec<Uuid>, String, i32)| {
        (n, k, t, r, a, c, j, usize::try_from(l).unwrap())
    })
    .collect();
    assert_eq!(versions.len(), 2);
    assert_eq!(
        (
            versions[0].0,
            versions[0].1.as_str(),
            versions[0].2.as_str(),
            versions[0].3,
            versions[0].4
        ),
        (1, "auto", "Draft", 1, Some(ANA))
    );
    assert_eq!(versions[0].5, [ANA]);
    assert!(versions[0].6.contains("draft one"));
    assert_eq!(
        (versions[1].0, versions[1].4, versions[1].5.clone()),
        (2, None, Vec::new())
    );
    assert!(versions.iter().all(|v| v.7 > 20));
    let counter: i32 =
        sqlx::query_scalar("SELECT counter FROM omz.docs_page_version_counters WHERE page_id = $1")
            .bind(P_RICH)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(counter, 2);
    let state_doc: Vec<u8> = sqlx::query_scalar(
        "SELECT state FROM omz.docs_page_versions WHERE page_id = $1 AND number = 1",
    )
    .bind(P_RICH)
    .fetch_one(&pool)
    .await
    .unwrap();
    let read = editor_reads(&state_doc);
    assert_eq!(omz_docmodel::to_text(&read).trim(), "draft one");

    let comments: Vec<(Uuid, Uuid, String, String, Option<String>, bool, Option<Uuid>, Option<Uuid>, bool)> =
        sqlx::query_as(
            "SELECT id, thread_id, kind, body_text, quote, resolved_at IS NOT NULL, resolved_by, author_id, \
               imported_from IS NOT NULL FROM omz.docs_comments ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(comments.len(), 2);
    let (id, thread, kind, body, quote, resolved, by, author, imported) = comments[0].clone();
    assert_eq!((id, thread, kind.as_str()), (C_ANA, C_ANA, "page"));
    assert!(
        body.contains("Can you check this") && body.contains("Bo Li"),
        "{body}"
    );
    assert_eq!(
        (quote.as_deref(), resolved, by, author, imported),
        (Some("the build"), true, Some(ANA), Some(ANA), false)
    );
    let gone = comments[1].clone();
    assert_eq!(
        (gone.0, gone.5, gone.6, gone.7, gone.8),
        (C_GONE, false, None, None, true)
    );
    assert!(gone.3.contains("old note for @Dan Ito"), "{}", gone.3);

    let mentions: Vec<(Option<Uuid>, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT comment_id, person_id, mentioned_by FROM omz.docs_mentions WHERE page_id = $1 ORDER BY comment_id NULLS FIRST, person_id",
    )
    .bind(P_RICH)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        mentions,
        [
            (None, ANA, Some(BO)),
            (None, BO, Some(BO)),
            (Some(C_ANA), BO, Some(ANA)),
            (Some(C_GONE), DAN, None),
        ]
    );
    let ops_mentions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM omz.docs_mentions WHERE page_id = $1")
            .bind(P_OPS)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        ops_mentions, 1,
        "bo created the ops space and is in it; dan could not read it"
    );

    let stars: Vec<(Uuid, String, Uuid)> =
        sqlx::query_as("SELECT person_id, target_kind, target_id FROM omz.docs_stars")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(stars, [(ANA, "page".into(), P_RICH)]);
    let visits: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT person_id, page_id, visited_at::text FROM omz.docs_visits WHERE visited_at < $1",
    )
    .bind(
        "2026-06-01T00:00:00Z"
            .parse::<chrono::DateTime<chrono::Utc>>()
            .unwrap(),
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(visits, [(ANA, P_FIRST, "2026-02-20 00:00:00+00".into())]);
    let template: (Uuid, Option<Uuid>, String, String, Option<Uuid>, String) = sqlx::query_as(
        "SELECT id, space_id, name, description, created_by, content_json::text FROM omz.docs_templates",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        (
            template.0,
            template.1,
            template.2.as_str(),
            template.3.as_str(),
            template.4
        ),
        (T_ENG, Some(S_ENG), "Runbook", "Steps", Some(ANA))
    );
    assert!(template.5.contains("first page body") && template.5.contains("blockId"));

    let done: Value = settings::get(&pool, DONE).await.unwrap().unwrap();
    assert_eq!(done["pages"], 0);
    let audit: Vec<(String, String, Value)> =
        sqlx::query_as("SELECT actor_kind, target, data FROM omz.audit_log WHERE action = 'docs.v1_converted' ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(audit.len(), 2);
    assert_eq!(
        (audit[0].0.as_str(), audit[0].1.as_str()),
        ("setup", "docs")
    );
    assert_eq!(audit[0].2["pages"], 7);
    assert_eq!(audit[0].2["damaged"], json!([P_BROKEN.to_string()]));
    assert!(audit[0].2["at"].is_string());
    let v1_left: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.docs_v1_pages")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(v1_left, 7);

    pool.close().await;
    test_db.close().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one interrupted upgrade walked end to end"
)]
async fn a_run_that_stopped_part_way_resumes_and_batches_large_spaces() {
    let Some(test_db) = TestDb::create().await else {
        return;
    };
    let pages: Vec<String> = (0..450_u128)
        .map(|n| {
            let id = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0001_0000 + n);
            let parent = if n == 0 {
                "NULL".to_owned()
            } else {
                format!("'{}'", Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0001_0000 + (n - 1) / 3))
            };
            format!(
                "('{id}', '{S_ENG}', {parent}, {n}, 'Page {n}', \
                 '{{\"type\":\"doc\",\"content\":[{{\"type\":\"paragraph\",\"content\":[{{\"type\":\"text\",\"text\":\"body {n}\"}}]}}]}}', \
                 'body {n}', '{ANA}', '{ANA}', 1)"
            )
        })
        .collect();
    let seed = format!(
        "{people}
         INSERT INTO omz.docs_spaces (id, key, name, visibility, created_by) VALUES
           ('{S_ENG}', 'eng', 'Engineering', 'everyone', '{ANA}');
         INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by,
                                     updated_by, version) VALUES {rows};",
        people = people_sql(),
        rows = pages.join(",\n"),
    );
    v1_database(&test_db, &seed).await;
    let (state, pool) = upgraded(&test_db).await;
    assert!(
        !run(&AppState::new(Config::default(), modules(), setup_authenticator).unwrap())
            .await
            .unwrap()
    );
    let blocker = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0001_0000 + 300);
    sqlx::query(AssertSqlSafe(format!(
        "CREATE FUNCTION omz.test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN IF NEW.id = '{blocker}'::uuid THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$"
    )))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("CREATE TRIGGER test_refuse BEFORE INSERT ON omz.docs_pages FOR EACH ROW EXECUTE FUNCTION omz.test_refuse()")
        .execute(&pool)
        .await
        .unwrap();
    assert!(from_v1(&state).await.is_err());
    let partial: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.docs_pages")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        partial, 200,
        "the first batch commits, the one holding the refused page does not"
    );
    assert!(settings::get::<Value>(&pool, DONE).await.unwrap().is_none());
    sqlx::query("DROP TRIGGER test_refuse ON omz.docs_pages")
        .execute(&pool)
        .await
        .unwrap();

    spawn(&state);
    let docs = crate::start(&state);
    let mut finished = None;
    for _ in 0..600 {
        finished = settings::get::<Value>(&pool, DONE).await.unwrap();
        if finished.is_some() {
            break;
        }
        time::sleep(Duration::from_millis(50)).await;
    }
    docs.stop().await;
    let finished = finished.expect("the background run finishes");
    assert_eq!(finished["pages"], 250);
    assert_eq!(finished["spaces"], 0);
    let pages: Vec<(Uuid, Option<Uuid>, String)> =
        sqlx::query_as("SELECT id, parent_id, content_text FROM omz.docs_pages ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(pages.len(), 450);
    for (n, (id, parent, text)) in (0_u128..).zip(&pages) {
        assert_eq!(
            *id,
            Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0001_0000 + n)
        );
        assert_eq!(text.trim(), format!("body {n}"));
        let expected = (n > 0)
            .then(|| Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0001_0000 + (n - 1) / 3));
        assert_eq!(*parent, expected);
    }
    assert!(run(&state).await.unwrap());

    pool.close().await;
    test_db.close().await;
}
