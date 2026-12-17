use std::env;
use std::fmt::Debug;
use std::str::FromStr;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use omz_core::actor::{Membership, MembershipFuture};
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db, ListQuery, ModuleSpec, Result};
use omz_docmodel::{Doc, from_markdown};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use uuid::Uuid;

use crate::caller::{Caller, Level, Origin};
use crate::db::{self, acl, grants};
use crate::m3::access_requests::{self, AskIn};
use crate::m3::comment_reads::{self, CommentFilter};
use crate::m3::comments::{self, Comment, CommentKind, NewComment};
use crate::m3::reactions::{self, Change, ReactionIn, TargetKind};
use crate::m3::{self, mentions, notify};
use crate::principals::person_key;
use crate::{share, watch};

/// Admin of the space.
pub(super) const ADA: Uuid = Uuid::from_u128(0xa1);
/// May comment.
pub(super) const BOB: Uuid = Uuid::from_u128(0xb2);
/// No access.
const CAROL: Uuid = Uuid::from_u128(0xc3);
/// Inactive.
const GONE: Uuid = Uuid::from_u128(0xe5);
const RW: [&str; 2] = ["docs:read", "docs:write"];

pub(super) struct Fixture {
    admin: PgPool,
    name: String,
    pub(super) state: AppState,
    pub(super) page: Uuid,
}

impl Fixture {
    pub(super) async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_docs_m3_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy()
            .to_string();
        let modules: Vec<ModuleSpec> = vec![
            omz_identity::spec(),
            omz_people::spec(),
            omz_notify::spec(),
            crate::spec(),
        ];
        let state = AppState::new(Config::default(), modules, setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(&url).await.unwrap())
            .await
            .unwrap();
        state.set_membership(membership).unwrap();
        let pool = state.db().unwrap().pool().clone();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name, active) \
             SELECT id, lower(name) || '@example.org', name, active \
             FROM unnest($1::uuid[], $2::text[], $3::bool[]) AS t(id, name, active)",
        )
        .bind(vec![ADA, BOB, CAROL, GONE])
        .bind(vec!["Ada", "Bob", "Carol", "Gone"])
        .bind(vec![true, true, true, false])
        .execute(&pool)
        .await
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let space_acl = grants::new_acl(
            &mut conn,
            &[
                (person_key(ADA), Level::Admin),
                (person_key(BOB), Level::Comment),
            ],
            None,
        )
        .await
        .unwrap();
        let page = sqlx::query_scalar(
            "WITH s AS (INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('ENG', 'Eng', 'team', $1) \
                        RETURNING id) \
             INSERT INTO omz.docs_pages (space_id, position, acl_id, title) SELECT s.id, 'a', $1, 'Plan' FROM s \
             RETURNING id",
        )
        .bind(space_acl)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        Some(Self {
            admin,
            name,
            state,
            page,
        })
    }

    pub(super) async fn caller(&self, id: Uuid) -> Caller {
        Caller::resolve(&self.state, &user(id), Origin::Direct)
            .await
            .unwrap()
    }

    /// The inbox items of `person` of `kind`, oldest first: (title, data).
    async fn inbox(&self, person: Uuid, kind: &str) -> Vec<(String, Value)> {
        sqlx::query_as(
            "SELECT title, data FROM omz.notify_inbox WHERE person_id = $1 AND kind = $2 ORDER BY created_at, id",
        )
        .bind(person)
        .bind(kind)
        .fetch_all(self.state.db().unwrap().pool())
        .await
        .unwrap()
    }

    async fn bodies(&self, person: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT body FROM omz.notify_inbox WHERE person_id = $1 ORDER BY created_at, id",
        )
        .bind(person)
        .fetch_all(self.state.db().unwrap().pool())
        .await
        .unwrap()
    }

    async fn audits(&self, action: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM omz.audit_log WHERE action = $1")
            .bind(action)
            .fetch_one(self.state.db().unwrap().pool())
            .await
            .unwrap()
    }

    async fn inbox_total(&self, person: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1")
            .bind(person)
            .fetch_one(self.state.db().unwrap().pool())
            .await
            .unwrap()
    }

    async fn sent_audits(&self) -> Vec<Value> {
        sqlx::query_scalar("SELECT data FROM omz.audit_log WHERE action = $1 ORDER BY id")
            .bind(notify::SENT)
            .fetch_all(self.state.db().unwrap().pool())
            .await
            .unwrap()
    }

    pub(super) async fn close(self) {
        drop(self.state);
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

fn user(id: Uuid) -> Actor {
    Actor::User {
        id,
        email: String::new(),
        roles: RW.iter().map(|role| (*role).to_owned()).collect(),
    }
}

fn membership(_: &AppState, _: Uuid) -> MembershipFuture<'_> {
    Box::pin(async move {
        Ok(Membership {
            email: String::new(),
            groups: Vec::new(),
        })
    })
}

fn mention(id: Uuid, name: &str) -> String {
    format!("@[{name}](person:{id})")
}

pub(super) fn page_comment(body: String) -> NewComment {
    NewComment {
        id: None,
        kind: Some(CommentKind::Page),
        body: Value::String(body),
        parent_id: None,
        anchor: None,
    }
}

pub(super) fn code<T: Debug>(result: Result<T>) -> String {
    result.unwrap_err().body().error.code
}

const NONE: [(String, Value); 0] = [];

fn reply_to(parent: Uuid, body: String) -> NewComment {
    NewComment {
        kind: None,
        parent_id: Some(parent),
        ..page_comment(body)
    }
}

/// Ada's inline thread on the page with Bob's reply.
async fn thread(fx: &Fixture) -> (Comment, Comment) {
    let anchor = json!({"start": {"type": null, "tname": null, "item": {"client": 4, "clock": 9, "x": 0},
                                  "assoc": 0}, "end": null, "quote": "Plan", "blockId": "blk_001"});
    let inline = NewComment {
        kind: Some(CommentKind::Inline),
        anchor: Some(anchor),
        ..page_comment("about this".to_owned())
    };
    let root = comments::create(&fx.state, &fx.caller(ADA).await, fx.page, inline)
        .await
        .unwrap();
    let reply = reply_to(root.id, "agreed".to_owned());
    let reply = comments::create(&fx.state, &fx.caller(BOB).await, fx.page, reply)
        .await
        .unwrap();
    (root, reply)
}

async fn pending(fx: &Fixture) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT id FROM omz.docs_access_requests WHERE status = 'pending' ORDER BY id",
    )
    .fetch_all(fx.state.db().unwrap().pool())
    .await
    .unwrap()
}

#[tokio::test]
async fn comment_mentions_reach_readers_once_and_never_the_writer() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (ada, bob) = (fx.caller(ADA).await, fx.caller(BOB).await);
    let text = format!(
        "{} and {} and {} and {}, please look",
        mention(BOB, "Bob"),
        mention(CAROL, "Carol"),
        mention(ADA, "Ada"),
        mention(GONE, "Gone")
    );
    let root = comments::create(&fx.state, &ada, fx.page, page_comment(text.clone()))
        .await
        .unwrap();
    assert!(
        root.markdown.contains(&mention(BOB, "Bob")),
        "{}",
        root.markdown
    );
    let told = fx.inbox(BOB, "docs.mention").await;
    assert_eq!(told.len(), 1);
    let (title, data) = told.first().unwrap();
    assert_eq!(title, "Ada mentioned you in a comment on Plan");
    assert_eq!(data["page_id"], json!(fx.page));
    assert_eq!(data["space_key"], "ENG");
    assert_eq!(data["comment_id"], json!(root.id));
    assert_eq!(data["thread_id"], json!(root.id));
    assert_eq!(fx.inbox_total(CAROL).await, 0, "Carol cannot view the page");
    assert_eq!(fx.inbox_total(ADA).await, 0, "the writer is never told");
    assert_eq!(fx.inbox_total(GONE).await, 0);
    assert_eq!(
        fx.sent_audits().await,
        vec![json!({"count": 1, "kinds": ["mention"]})]
    );
    let edited = comments::update(&fx.state, &ada, root.id, &Value::String(format!("{text}!")))
        .await
        .unwrap();
    assert!(edited.edited_at.is_some());
    assert_eq!(
        fx.inbox(BOB, "docs.mention").await.len(),
        1,
        "a kept mention is not sent again"
    );
    assert_eq!(fx.sent_audits().await.len(), 1);
    let refused = comments::update(&fx.state, &bob, root.id, &json!("mine now")).await;
    assert_eq!(code(refused), "docs_comment_author_only");
    assert_eq!(fx.audits("doc_comment.created").await, 1);
    assert_eq!(fx.audits("doc_comment.updated").await, 1);
    let carol = fx.caller(CAROL).await;
    let hidden = comments::create(&fx.state, &carol, fx.page, page_comment("hi".to_owned())).await;
    assert_eq!(code(hidden), "not_found");
    fx.close().await;
}

#[tokio::test]
async fn a_comment_address_is_stored_as_the_id() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let mention = |email: &str| {
        json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "see "},
            {"type": "mention", "attrs": {"id": null, "email": email, "label": "Someone"}}]}]})
    };
    let sent = NewComment {
        body: mention(" BOB@example.org "),
        ..page_comment(String::new())
    };
    let made = comments::create(&fx.state, &ada, fx.page, sent)
        .await
        .unwrap();
    assert!(
        !made.body.to_string().contains("example.org"),
        "{}",
        made.body
    );
    assert!(
        made.markdown.contains(&format!("person:{BOB}")),
        "{}",
        made.markdown
    );
    assert_eq!(fx.inbox(BOB, "docs.mention").await.len(), 1);
    let gone = NewComment {
        body: mention("gone@example.org"),
        ..page_comment(String::new())
    };
    let kept = comments::create(&fx.state, &ada, fx.page, gone)
        .await
        .unwrap();
    assert!(
        !kept.body.to_string().contains("example.org"),
        "{}",
        kept.body
    );
    assert_eq!(
        fx.inbox_total(GONE).await,
        0,
        "an inactive holder is nobody"
    );
    let stored: Vec<String> =
        sqlx::query_scalar("SELECT body_json::text FROM omz.docs_comments ORDER BY id")
            .fetch_all(fx.state.db().unwrap().pool())
            .await
            .unwrap();
    assert!(
        stored.iter().all(|body| !body.contains("example.org")),
        "{stored:?}"
    );
    fx.close().await;
}

#[tokio::test]
async fn replies_tell_the_thread_and_a_mention_wins() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (ada, bob) = (fx.caller(ADA).await, fx.caller(BOB).await);
    let root = comments::create(&fx.state, &ada, fx.page, page_comment("start".to_owned()))
        .await
        .unwrap();
    let reply = reply_to(root.id, format!("Done, {}", mention(ADA, "Ada")));
    let reply = comments::create(&fx.state, &bob, fx.page, reply)
        .await
        .unwrap();
    assert_eq!(reply.thread_id, root.id);
    assert_eq!(reply.kind, "page");
    assert_eq!(
        fx.inbox(ADA, "docs.mention").await.len(),
        1,
        "a mention beats the reply notice"
    );
    assert_eq!(fx.inbox(ADA, "docs.comment").await, NONE);
    comments::create(
        &fx.state,
        &bob,
        fx.page,
        reply_to(reply.id, "one more".to_owned()),
    )
    .await
    .unwrap();
    let replies = fx.inbox(ADA, "docs.comment").await;
    assert_eq!(replies.len(), 1);
    assert_eq!(replies.first().unwrap().0, "Bob replied on Plan");
    assert_eq!(replies.first().unwrap().1["docs_kind"], "reply");
    assert_eq!(fx.inbox_total(BOB).await, 0);
    fx.close().await;
}

async fn saved(fx: &Fixture, who: Uuid, doc: &Doc) -> usize {
    mentions::body_saved(&fx.state, &fx.caller(who).await, fx.page, doc)
        .await
        .unwrap()
}

#[tokio::test]
async fn page_body_mentions_tell_people_newly_named_who_can_view() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let both = from_markdown(&format!(
        "Plan for {} and {}",
        mention(BOB, "Bob"),
        mention(CAROL, "Carol")
    ));
    assert_eq!(saved(&fx, ADA, &both).await, 1);
    assert_eq!(
        fx.inbox(BOB, "docs.mention").await.first().unwrap().0,
        "Ada mentioned you in Plan"
    );
    assert_eq!(
        fx.bodies(BOB).await,
        vec!["Plan for @Bob and @Carol".to_owned()]
    );
    assert_eq!(fx.inbox_total(CAROL).await, 0, "Carol cannot view the page");
    assert_eq!(saved(&fx, ADA, &both).await, 0, "a re-save");
    assert_eq!(fx.inbox(BOB, "docs.mention").await.len(), 1);
    let pool = fx.state.db().unwrap().pool().clone();
    let rows = || {
        sqlx::query_scalar::<_, Uuid>(
            "SELECT person_id FROM omz.docs_mentions WHERE comment_id IS NULL ORDER BY person_id",
        )
        .fetch_all(&pool)
    };
    assert_eq!(rows().await.unwrap(), vec![BOB, CAROL]);
    let none = from_markdown("Plan for nobody");
    assert_eq!(saved(&fx, ADA, &none).await, 0);
    assert_eq!(rows().await.unwrap(), Vec::<Uuid>::new());
    assert_eq!(saved(&fx, ADA, &both).await, 0, "a retype in the hour");
    assert_eq!(rows().await.unwrap(), vec![BOB, CAROL]);
    sqlx::query("UPDATE omz.notify_inbox SET created_at = now() - interval '61 minutes'")
        .execute(&pool)
        .await
        .unwrap();
    saved(&fx, ADA, &none).await;
    assert_eq!(saved(&fx, ADA, &both).await, 1);
    assert_eq!(
        fx.inbox(BOB, "docs.mention").await.len(),
        2,
        "named again after the hour"
    );
    let refused = mentions::body_saved(&fx.state, &fx.caller(CAROL).await, fx.page, &both).await;
    assert_eq!(code(refused), "not_found");
    assert_eq!(saved(&fx, BOB, &both).await, 0);
    fx.close().await;
}

#[tokio::test]
async fn shares_reach_people_newly_granted_and_only_once() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let pool = fx.state.db().unwrap().pool().clone();
    let acl: Uuid = sqlx::query_scalar("SELECT acl_id FROM omz.docs_pages WHERE id = $1")
        .bind(fx.page)
        .fetch_one(&pool)
        .await
        .unwrap();
    let before = vec![
        (person_key(ADA), Level::Admin),
        (person_key(BOB), Level::Comment),
    ];
    let mut after = before.clone();
    after.push((person_key(CAROL), Level::Edit));
    after.push((person_key(GONE), Level::View));
    let plan = share::plan(&fx.state, &ada, fx.page, &share::added(&before, &after))
        .await
        .unwrap();
    assert_eq!(plan.items().len(), 1, "inactive people are dropped");
    let mut tx = db::begin(&fx.state).await.unwrap();
    grants::replace(&mut tx, acl, &after, Some(ADA))
        .await
        .unwrap();
    let sent = share::insert_in(&mut tx, &ada, &plan).await.unwrap();
    tx.commit().await.unwrap();
    notify::announce(&fx.state, ADA, &sent).await;
    let told = fx.inbox(CAROL, "docs.share").await;
    assert_eq!(told.len(), 1);
    assert_eq!(told.first().unwrap().0, "Ada shared Plan with you");
    assert_eq!(told.first().unwrap().1["level"], "edit");
    assert_eq!(
        share::shared(&fx.state, &ada, fx.page, &after, &after)
            .await
            .unwrap(),
        0
    );
    let only_ada = vec![(person_key(ADA), Level::Admin)];
    grants::replace(
        &mut pool.acquire().await.unwrap(),
        acl,
        &only_ada,
        Some(ADA),
    )
    .await
    .unwrap();
    let late = share::plan(&fx.state, &ada, fx.page, &[(CAROL, Level::View)])
        .await
        .unwrap();
    let mut tx = db::begin(&fx.state).await.unwrap();
    assert_eq!(
        share::insert_in(&mut tx, &ada, &late).await.unwrap(),
        Vec::new(),
        "no view, no share"
    );
    tx.commit().await.unwrap();
    assert_eq!(
        share::shared(&fx.state, &ada, fx.page, &only_ada, &after)
            .await
            .unwrap(),
        0
    );
    assert_eq!(fx.inbox(CAROL, "docs.share").await.len(), 1);
    fx.close().await;
}

#[tokio::test]
async fn shared_tells_only_once_the_grant_is_in() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let pool = fx.state.db().unwrap().pool().clone();
    let acl: Uuid = sqlx::query_scalar("SELECT acl_id FROM omz.docs_pages WHERE id = $1")
        .bind(fx.page)
        .fetch_one(&pool)
        .await
        .unwrap();
    let only_ada = [(person_key(ADA), Level::Admin)];
    grants::replace(
        &mut pool.acquire().await.unwrap(),
        acl,
        &only_ada,
        Some(ADA),
    )
    .await
    .unwrap();
    let bob_added = [
        (person_key(ADA), Level::Admin),
        (person_key(BOB), Level::View),
    ];
    let told = share::shared(&fx.state, &ada, fx.page, &only_ada, &bob_added).await;
    assert_eq!(told.unwrap(), 0, "Bob cannot view the page yet");
    grants::replace(
        &mut pool.acquire().await.unwrap(),
        acl,
        &bob_added,
        Some(ADA),
    )
    .await
    .unwrap();
    let told = share::shared(&fx.state, &ada, fx.page, &only_ada, &bob_added).await;
    assert_eq!(told.unwrap(), 1);
    assert_eq!(
        fx.inbox(BOB, "docs.share").await.first().unwrap().1["level"],
        "view"
    );
    fx.close().await;
}

#[tokio::test]
async fn asking_tells_the_admins_and_keeps_one_pending_request() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (bob, carol) = (fx.caller(BOB).await, fx.caller(CAROL).await);
    let ask = |level| AskIn {
        level,
        message: "  for the review  ".to_owned(),
    };
    access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Edit))
        .await
        .unwrap();
    access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Comment))
        .await
        .unwrap();
    access_requests::ask(&fx.state, &carol, Uuid::now_v7(), &ask(Level::View))
        .await
        .unwrap();
    access_requests::ask(&fx.state, &bob, fx.page, &ask(Level::View))
        .await
        .unwrap();
    let refused = access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Admin)).await;
    assert_eq!(code(refused), "bad_request");
    let full = AskIn {
        level: Level::View,
        message: "x".repeat(access_requests::MAX_MESSAGE_CHARS),
    };
    access_requests::ask(&fx.state, &bob, fx.page, &full)
        .await
        .unwrap();
    let long = AskIn {
        level: Level::View,
        message: "x".repeat(access_requests::MAX_MESSAGE_CHARS + 1),
    };
    assert_eq!(
        code(access_requests::ask(&fx.state, &carol, fx.page, &long).await),
        "bad_request"
    );
    let asked = fx.inbox(ADA, "docs.access_request").await;
    assert_eq!(asked.len(), 2, "each ask tells the admins");
    assert_eq!(
        asked.first().unwrap().0,
        "Carol asks for edit access to Plan"
    );
    assert_eq!(asked.first().unwrap().1["level"], "edit");
    assert_eq!(fx.inbox_total(BOB).await, 0, "only admins hear");
    let rows: Vec<(i16, String, String)> =
        sqlx::query_as("SELECT level, message, status FROM omz.docs_access_requests")
            .fetch_all(fx.state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(
        rows,
        vec![(2, "for the review".to_owned(), "pending".to_owned())]
    );
    fx.close().await;
}

#[tokio::test]
async fn admins_list_the_requests_of_their_pages() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ask = |level| AskIn {
        level,
        message: String::new(),
    };
    let carol = fx.caller(CAROL).await;
    access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Edit))
        .await
        .unwrap();
    access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Comment))
        .await
        .unwrap();
    let app = router(&fx.state);
    let listed = call(
        &app,
        ADA,
        "GET",
        "/api/v1/docs/access-requests",
        Value::Null,
    )
    .await;
    assert_eq!(listed.0, StatusCode::OK);
    assert_eq!(listed.1["items"][0]["level"], "comment");
    assert_eq!(listed.1["items"][0]["person"]["name"], "Carol");
    assert_eq!(listed.1["items"][0]["space_key"], "ENG");
    let none = call(
        &app,
        BOB,
        "GET",
        "/api/v1/docs/access-requests",
        Value::Null,
    )
    .await;
    assert_eq!(none.1["items"], json!([]));
    let bad = call(
        &app,
        ADA,
        "GET",
        "/api/v1/docs/access-requests?status=old",
        Value::Null,
    )
    .await;
    assert_eq!(bad.0, StatusCode::BAD_REQUEST);
    fx.close().await;
}

#[tokio::test]
async fn a_grant_lands_once_and_tells_the_requester() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (ada, carol) = (fx.caller(ADA).await, fx.caller(CAROL).await);
    let ask = |level| AskIn {
        level,
        message: String::new(),
    };
    access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Comment))
        .await
        .unwrap();
    let id = *pending(&fx).await.first().unwrap();
    let app = router(&fx.state);
    let path = format!("/api/v1/docs/access-requests/{id}/grant");
    assert_eq!(
        call(&app, BOB, "POST", &path, json!({})).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&app, CAROL, "POST", &path, json!({})).await.0,
        StatusCode::NOT_FOUND
    );
    let granted = call(&app, ADA, "POST", &path, json!({"level": "view"})).await;
    assert_eq!(granted.0, StatusCode::OK, "{}", granted.1);
    assert_eq!(granted.1["status"], "granted");
    assert_eq!(granted.1["level"], "view");
    assert_eq!(granted.1["decided_by"]["name"], "Ada");
    let told = fx.inbox(CAROL, "docs.share").await;
    assert_eq!(told.len(), 1);
    assert_eq!(told.first().unwrap().0, "Ada gave you view access to Plan");
    assert_eq!(told.first().unwrap().1["docs_kind"], "access_granted");
    let seen = acl::page(&fx.state, &fx.caller(CAROL).await, fx.page)
        .await
        .unwrap();
    assert_eq!(seen.level, Level::View);
    assert_eq!(
        code(access_requests::grant(&fx.state, &ada, id, None).await),
        "docs_request_decided"
    );
    access_requests::ask(&fx.state, &carol, fx.page, &ask(Level::Edit))
        .await
        .unwrap();
    let second = *pending(&fx).await.first().unwrap();
    let refused = access_requests::grant(&fx.state, &ada, second, Some(Level::Admin)).await;
    assert_eq!(code(refused), "bad_request");
    let denied = access_requests::deny(&fx.state, &ada, second)
        .await
        .unwrap();
    assert_eq!(denied.status, "denied");
    assert_eq!(
        code(access_requests::deny(&fx.state, &ada, second).await),
        "docs_request_decided"
    );
    assert_eq!(
        fx.inbox(CAROL, "docs.share").await.len(),
        1,
        "a denial tells nobody"
    );
    assert_eq!(fx.audits("doc_access_request.created").await, 2);
    assert_eq!(fx.audits("doc_access_request.granted").await, 1);
    assert_eq!(fx.audits("doc_access_request.denied").await, 1);
    let all = call(
        &app,
        ADA,
        "GET",
        "/api/v1/docs/access-requests?status=all",
        Value::Null,
    )
    .await;
    assert_eq!(all.1["items"].as_array().map(Vec::len), Some(2));
    fx.close().await;
}

#[tokio::test]
async fn a_request_from_someone_who_left_is_stale() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let pool = fx.state.db().unwrap().pool().clone();
    sqlx::query(
        "INSERT INTO omz.docs_access_requests (page_id, space_id, person_id, level) \
         SELECT id, space_id, $2, 3 FROM omz.docs_pages WHERE id = $1",
    )
    .bind(fx.page)
    .bind(GONE)
    .execute(&pool)
    .await
    .unwrap();
    let id = *pending(&fx).await.first().unwrap();
    let stale = access_requests::grant(&fx.state, &ada, id, None)
        .await
        .unwrap_err();
    assert_eq!(stale.body().error.code, "docs_request_stale");
    assert_eq!(stale.body().error.hint, access_requests::STALE_INACTIVE);
    assert_eq!(pending(&fx).await, vec![id], "nothing changed");
    let bob = fx.caller(BOB).await;
    assert_eq!(
        code(access_requests::grant(&fx.state, &bob, id, None).await),
        "docs_level_required"
    );
    assert_eq!(
        code(access_requests::deny(&fx.state, &bob, id).await),
        "docs_level_required"
    );
    fx.close().await;
}

#[tokio::test]
async fn a_requester_withdraws_only_their_own_pending_request() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (ada, carol) = (fx.caller(ADA).await, fx.caller(CAROL).await);
    let ask = AskIn {
        level: Level::Edit,
        message: String::new(),
    };
    access_requests::ask(&fx.state, &carol, fx.page, &ask)
        .await
        .unwrap();
    let app = router(&fx.state);
    let path = format!("/api/v1/docs/pages/{}/access-requests", fx.page);
    let by_admin = call(&app, ADA, "DELETE", &path, Value::Null).await;
    assert_eq!(by_admin.0, StatusCode::NO_CONTENT);
    assert_eq!(pending(&fx).await.len(), 1, "only the requester withdraws");
    let unknown = format!("/api/v1/docs/pages/{}/access-requests", Uuid::now_v7());
    assert_eq!(
        call(&app, CAROL, "DELETE", &unknown, Value::Null).await.0,
        StatusCode::NO_CONTENT,
        "an unknown page answers the same"
    );
    assert_eq!(pending(&fx).await.len(), 1);
    let withdrawn = call(&app, CAROL, "DELETE", &path, Value::Null).await;
    assert_eq!(withdrawn.0, StatusCode::NO_CONTENT);
    assert_eq!(pending(&fx).await, Vec::<Uuid>::new());
    assert_eq!(fx.audits("doc_access_request.withdrawn").await, 1);
    access_requests::ask(&fx.state, &carol, fx.page, &ask)
        .await
        .unwrap();
    let id = *pending(&fx).await.first().unwrap();
    access_requests::deny(&fx.state, &ada, id).await.unwrap();
    assert!(
        !access_requests::withdraw(&fx.state, &carol, fx.page)
            .await
            .unwrap()
    );
    let status: String =
        sqlx::query_scalar("SELECT status FROM omz.docs_access_requests WHERE id = $1")
            .bind(id)
            .fetch_one(fx.state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(status, "denied", "a decided request stays");
    assert_eq!(
        call(
            &app,
            ADA,
            "POST",
            &format!("/api/v1/docs/access-requests/{id}/grant"),
            json!({})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(fx.audits("doc_access_request.withdrawn").await, 1);
    fx.close().await;
}

#[tokio::test]
async fn watchers_hear_of_new_threads_and_edits_once_while_unread() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let app = router(&fx.state);
    let watch_path = format!("/api/v1/docs/pages/{}/watch", fx.page);
    assert_eq!(
        call(&app, CAROL, "PUT", &watch_path, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    let watching = call(&app, BOB, "PUT", &watch_path, Value::Null).await;
    assert_eq!(watching.1, json!({"watching": true}));
    assert_eq!(
        call(&app, BOB, "PUT", &watch_path, Value::Null).await.1,
        json!({"watching": true})
    );
    let (root, _) = thread(&fx).await;
    assert_eq!(
        root.anchor.as_ref().unwrap()["start"]["item"],
        json!({"client": 4, "clock": 9})
    );
    let heard = fx.inbox(BOB, "docs.comment").await;
    assert_eq!(
        heard.len(),
        1,
        "a watcher hears about a new thread, not their own reply"
    );
    assert_eq!(heard.first().unwrap().0, "Ada commented on Plan");
    assert_eq!(
        watch::page_edited(&fx.state, &ada, fx.page).await.unwrap(),
        1
    );
    assert_eq!(
        watch::page_edited(&fx.state, &ada, fx.page).await.unwrap(),
        0,
        "coalesced while unread"
    );
    assert_eq!(
        fx.inbox(BOB, "docs.watch").await.first().unwrap().0,
        "Ada edited Plan"
    );
    sqlx::query("UPDATE omz.notify_inbox SET read_at = now() WHERE person_id = $1")
        .bind(BOB)
        .execute(fx.state.db().unwrap().pool())
        .await
        .unwrap();
    assert_eq!(
        watch::page_edited(&fx.state, &ada, fx.page).await.unwrap(),
        1,
        "told again once read"
    );
    fx.close().await;
}

#[tokio::test]
async fn pages_and_spaces_are_watched_and_unwatched() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let app = router(&fx.state);
    let watch_path = format!("/api/v1/docs/pages/{}/watch", fx.page);
    call(&app, BOB, "PUT", &watch_path, Value::Null).await;
    assert_eq!(fx.audits("doc_watch.added").await, 1);
    call(&app, BOB, "PUT", &watch_path, Value::Null).await;
    assert_eq!(
        fx.audits("doc_watch.added").await,
        1,
        "a repeat writes nothing"
    );
    let off = call(&app, BOB, "DELETE", &watch_path, Value::Null).await;
    assert_eq!(off.1, json!({"watching": false}));
    assert_eq!(fx.audits("doc_watch.removed").await, 1);
    call(&app, BOB, "DELETE", &watch_path, Value::Null).await;
    assert_eq!(fx.audits("doc_watch.removed").await, 1);
    let space = call(
        &app,
        BOB,
        "PUT",
        "/api/v1/docs/spaces/ENG/watch",
        Value::Null,
    )
    .await;
    assert_eq!(space.1, json!({"watching": true}));
    assert_eq!(
        watch::page_watchers(&fx.state, fx.page).await.unwrap(),
        vec![BOB]
    );
    let unspace = call(
        &app,
        BOB,
        "DELETE",
        "/api/v1/docs/spaces/ENG/watch",
        Value::Null,
    )
    .await;
    assert_eq!(unspace.1, json!({"watching": false}));
    assert_eq!(
        watch::page_watchers(&fx.state, fx.page).await.unwrap(),
        Vec::<Uuid>::new()
    );
    let hidden = call(
        &app,
        CAROL,
        "PUT",
        "/api/v1/docs/spaces/NOPE/watch",
        Value::Null,
    )
    .await;
    assert_eq!(hidden.0, StatusCode::NOT_FOUND);
    fx.close().await;
}

#[tokio::test]
async fn threads_resolve_reopen_and_list_by_state() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (ada, bob) = (fx.caller(ADA).await, fx.caller(BOB).await);
    let (root, reply) = thread(&fx).await;
    assert_eq!(reply.kind, "inline");
    assert!(reply.anchor.is_none());
    let no_anchor = NewComment {
        kind: Some(CommentKind::Inline),
        ..page_comment("x".to_owned())
    };
    assert_eq!(
        code(comments::create(&fx.state, &ada, fx.page, no_anchor).await),
        "bad_request"
    );
    let app = router(&fx.state);
    let resolve = format!("/api/v1/docs/comments/{}/resolve", reply.id);
    assert_eq!(
        call(&app, ADA, "POST", &resolve, Value::Null).await.0,
        StatusCode::BAD_REQUEST
    );
    let resolved = comments::resolve(&fx.state, &bob, root.id).await.unwrap();
    assert_eq!(
        resolved
            .resolved
            .as_ref()
            .and_then(|r| r.by.as_ref())
            .map(|p| p.id),
        Some(BOB)
    );
    let first = resolved.resolved.unwrap().at;
    assert_eq!(fx.audits("doc_comment.resolved").await, 1);
    let twice = comments::resolve(&fx.state, &ada, root.id).await.unwrap();
    assert_eq!(
        twice.resolved.map(|r| r.at),
        Some(first),
        "a repeat keeps the first resolve"
    );
    assert_eq!(fx.audits("doc_comment.resolved").await, 1);
    let query = ListQuery::default();
    let open = CommentFilter::parse(None, Some("false")).unwrap();
    let listed = comment_reads::list(&fx.state, &bob, fx.page, &query, open)
        .await
        .unwrap();
    assert_eq!(listed.items.len(), 0);
    let listed = comment_reads::list(&fx.state, &bob, fx.page, &query, CommentFilter::default())
        .await
        .unwrap();
    assert_eq!(listed.items.len(), 1);
    let shown = listed.items.first().unwrap();
    assert_eq!(shown.reply_count, Some(1));
    assert_eq!(
        shown
            .replies
            .as_ref()
            .map(|r| r.iter().map(|c| c.id).collect::<Vec<_>>()),
        Some(vec![reply.id])
    );
    let reopened = comments::reopen(&fx.state, &bob, root.id).await.unwrap();
    assert!(reopened.resolved.is_none());
    assert_eq!(fx.audits("doc_comment.reopened").await, 1);
    comments::reopen(&fx.state, &bob, root.id).await.unwrap();
    assert_eq!(fx.audits("doc_comment.reopened").await, 1);
    let open = comment_reads::list(&fx.state, &bob, fx.page, &query, open)
        .await
        .unwrap();
    assert_eq!(open.items.len(), 1);
    let one = comment_reads::one(&fx.state, &bob, reply.id).await.unwrap();
    assert_eq!(one.body_text, "agreed");
    assert_eq!(
        code(comment_reads::one(&fx.state, &fx.caller(CAROL).await, reply.id).await),
        "not_found"
    );
    fx.close().await;
}

#[tokio::test]
async fn reactions_count_once_per_person_and_follow_access() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let (ada, bob) = (fx.caller(ADA).await, fx.caller(BOB).await);
    let (_, reply) = thread(&fx).await;
    let react = |emoji: &str| ReactionIn {
        target_kind: TargetKind::Comment,
        target_id: reply.id,
        emoji: emoji.to_owned(),
    };
    reactions::change(&fx.state, &ada, &react("👍"), Change::Add)
        .await
        .unwrap();
    let both = reactions::change(&fx.state, &bob, &react("👍"), Change::Add)
        .await
        .unwrap();
    let again = reactions::change(&fx.state, &bob, &react("👍"), Change::Add)
        .await
        .unwrap();
    assert_eq!(both, again);
    assert_eq!(
        both.reactions.first().map(|r| (r.count, r.mine)),
        Some((2, true))
    );
    let gone = reactions::change(&fx.state, &bob, &react("👍"), Change::Remove)
        .await
        .unwrap();
    assert_eq!(
        gone.reactions.first().map(|r| (r.count, r.mine)),
        Some((1, false))
    );
    assert_eq!(
        fx.audits("doc_reaction.added").await,
        2,
        "a repeat writes nothing"
    );
    assert_eq!(fx.audits("doc_reaction.removed").await, 1);
    assert_eq!(
        code(reactions::change(&fx.state, &bob, &react("a b"), Change::Add).await),
        "bad_request"
    );
    let app = router(&fx.state);
    let body = json!({"target_kind": "page", "target_id": fx.page, "emoji": "🎉"});
    let on_page = call(&app, BOB, "PUT", "/api/v1/docs/reactions", body).await;
    assert_eq!(on_page.1["reactions"][0]["count"], 1);
    let page_react = ReactionIn {
        target_kind: TargetKind::Page,
        target_id: fx.page,
        emoji: "🎉".to_owned(),
    };
    let off = reactions::change(&fx.state, &bob, &page_react, Change::Remove)
        .await
        .unwrap();
    assert_eq!(off.reactions, Vec::new());
    let carol = fx.caller(CAROL).await;
    assert_eq!(
        code(reactions::change(&fx.state, &carol, &page_react, Change::Add).await),
        "not_found"
    );
    let listed = comment_reads::list(
        &fx.state,
        &bob,
        fx.page,
        &ListQuery::default(),
        CommentFilter::default(),
    )
    .await
    .unwrap();
    let replies = listed
        .items
        .first()
        .and_then(|root| root.replies.clone())
        .unwrap();
    assert_eq!(replies.first().map(|c| c.reactions.len()), Some(1));
    fx.close().await;
}

#[tokio::test]
async fn deletes_leave_tombstones_until_the_thread_is_empty() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let bob = fx.caller(BOB).await;
    let (root, reply) = thread(&fx).await;
    let app = router(&fx.state);
    let path = format!("/api/v1/docs/comments/{}", root.id);
    assert_eq!(
        call(&app, BOB, "DELETE", &path, Value::Null).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&app, ADA, "DELETE", &path, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    let query = ListQuery::default();
    let kept = comment_reads::list(&fx.state, &bob, fx.page, &query, CommentFilter::default())
        .await
        .unwrap();
    let tomb = kept.items.first().unwrap();
    assert!(tomb.deleted);
    assert_eq!((tomb.body_text.as_str(), tomb.markdown.as_str()), ("", ""));
    assert_eq!(
        tomb.replies.as_ref().map(Vec::len),
        Some(1),
        "replies keep their thread"
    );
    comments::delete(&fx.state, &bob, reply.id).await.unwrap();
    assert_eq!(fx.audits("doc_comment.deleted").await, 2);
    let empty = comment_reads::list(&fx.state, &bob, fx.page, &query, CommentFilter::default())
        .await
        .unwrap();
    assert_eq!(empty.items.len(), 0, "a dead thread leaves the list");
    assert_eq!(
        code(comments::delete(&fx.state, &bob, reply.id).await),
        "not_found"
    );
    let listed = call(
        &app,
        CAROL,
        "GET",
        &format!("/api/v1/docs/pages/{}/comments", fx.page),
        Value::Null,
    )
    .await;
    assert_eq!(listed.0, StatusCode::NOT_FOUND);
    fx.close().await;
}

#[tokio::test]
async fn thread_lists_page_by_cursor_newest_first() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let mut ids = Vec::new();
    for n in 0..3 {
        let made = comments::create(&fx.state, &ada, fx.page, page_comment(format!("note {n}")))
            .await
            .unwrap();
        ids.push(made.id);
    }
    let app = router(&fx.state);
    let path = format!("/api/v1/docs/pages/{}/comments?limit=2", fx.page);
    let first = call(&app, ADA, "GET", &path, Value::Null).await;
    let got: Vec<Value> = first.1["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].clone())
        .collect();
    assert_eq!(got, vec![json!(ids[2]), json!(ids[1])]);
    let cursor = first.1["next_cursor"].as_str().unwrap().to_owned();
    let second = call(
        &app,
        ADA,
        "GET",
        &format!("{path}&cursor={cursor}"),
        Value::Null,
    )
    .await;
    assert_eq!(second.1["items"][0]["id"], json!(ids[0]));
    assert_eq!(second.1["next_cursor"], Value::Null);
    let taken = NewComment {
        id: Some(ids[0]),
        ..page_comment("dup".to_owned())
    };
    assert_eq!(
        code(comments::create(&fx.state, &ada, fx.page, taken).await),
        "docs_id_taken"
    );
    fx.close().await;
}

#[tokio::test]
async fn a_new_thread_takes_its_kind_from_its_anchor() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let ada = fx.caller(ADA).await;
    let plain = NewComment {
        kind: None,
        ..page_comment("no kind".to_owned())
    };
    assert_eq!(
        comments::create(&fx.state, &ada, fx.page, plain)
            .await
            .unwrap()
            .kind,
        "page"
    );
    let anchored = NewComment {
        kind: None,
        anchor: Some(json!({"start": null, "end": null, "quote": ""})),
        ..page_comment("no kind".to_owned())
    };
    assert_eq!(
        comments::create(&fx.state, &ada, fx.page, anchored)
            .await
            .unwrap()
            .kind,
        "inline"
    );
    let stray = NewComment {
        kind: Some(CommentKind::Page),
        anchor: Some(json!({"start": null, "end": null, "quote": ""})),
        ..page_comment("x".to_owned())
    };
    assert_eq!(
        code(comments::create(&fx.state, &ada, fx.page, stray).await),
        "bad_request"
    );
    fx.close().await;
}

#[tokio::test]
async fn every_route_answers_through_the_router() {
    let Some(fx) = Fixture::create().await else {
        return;
    };
    let app = router(&fx.state);
    let page = fx.page;
    let created = call(
        &app,
        ADA,
        "POST",
        &format!("/api/v1/docs/pages/{page}/comments"),
        json!({"kind": "page", "body": "via"}),
    )
    .await;
    assert_eq!(created.0, StatusCode::CREATED, "{}", created.1);
    assert_eq!(created.1["body_text"], "via");
    let id = created.1["id"].as_str().unwrap().to_owned();
    let patched = call(
        &app,
        ADA,
        "PATCH",
        &format!("/api/v1/docs/comments/{id}"),
        json!({"body": "changed"}),
    )
    .await;
    assert_eq!(patched.1["body_text"], "changed");
    let resolved = call(
        &app,
        ADA,
        "POST",
        &format!("/api/v1/docs/comments/{id}/resolve"),
        Value::Null,
    )
    .await;
    assert_eq!(resolved.1["resolved"]["by"]["name"], "Ada");
    let reopened = call(
        &app,
        ADA,
        "POST",
        &format!("/api/v1/docs/comments/{id}/reopen"),
        Value::Null,
    )
    .await;
    assert_eq!(reopened.1["resolved"], Value::Null);
    let asked = call(
        &app,
        CAROL,
        "POST",
        &format!("/api/v1/docs/pages/{page}/access-requests"),
        json!({"level": "view"}),
    )
    .await;
    assert_eq!(asked, (StatusCode::ACCEPTED, json!({"requested": true})));
    let request = *pending(&fx).await.first().unwrap();
    let deny = call(
        &app,
        ADA,
        "POST",
        &format!("/api/v1/docs/access-requests/{request}/deny"),
        Value::Null,
    )
    .await;
    assert_eq!(deny.1["status"], "denied");
    let missing = Uuid::now_v7();
    let unknown = call(
        &app,
        ADA,
        "POST",
        &format!("/api/v1/docs/access-requests/{missing}/deny"),
        Value::Null,
    )
    .await;
    assert_eq!(unknown.0, StatusCode::NOT_FOUND);
    let uri = format!("/api/v1/docs/reactions?target_kind=page&target_id={page}&emoji=x");
    assert_eq!(
        call(&app, ADA, "DELETE", &uri, Value::Null).await.1["reactions"],
        json!([])
    );
    fx.close().await;
}

fn router(state: &AppState) -> Router {
    m3::routes(state.clone()).merge(m3::replaces_v1(state.clone()))
}

async fn call(
    app: &Router,
    who: Uuid,
    method: &str,
    uri: &str,
    body: Value,
) -> (StatusCode, Value) {
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body)
        .unwrap();
    request.extensions_mut().insert(user(who));
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
