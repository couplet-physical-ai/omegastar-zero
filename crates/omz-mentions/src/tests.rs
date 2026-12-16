use std::env;
use std::mem::take;
use std::str::FromStr;
use std::sync::Mutex;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use omz_core::auth::setup_authenticator;
use omz_core::{Actor, AppState, Config, Db, ModuleSpec, ModuleState};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use crate::handlers::routes;
use crate::hooks::{self, HookFuture, HookHit, HookQuery, SearchHook};
use crate::spec;

fn operation_ids(doc: &OpenApi) -> Vec<String> {
    doc.paths
        .paths
        .values()
        .flat_map(|path| [path.get.as_ref(), path.post.as_ref()])
        .flatten()
        .filter_map(|operation| operation.operation_id.clone())
        .collect()
}

#[test]
fn operations_keep_their_ids_for_agents() {
    let mut ids = operation_ids(&(spec().openapi)());
    ids.sort();
    assert_eq!(ids, ["mentions.notify", "mentions.search"]);
}

/// A module with tables made by hand, so search sees it as installed.
fn stub(id: &'static str, state: ModuleState) -> ModuleSpec {
    ModuleSpec {
        id,
        name: id,
        default_enabled: state.is_enabled(),
        migrator: None,
        routes: |_| Router::new(),
        openapi: OpenApi::default,
    }
}

const TABLES: &str = "
CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL, title text,
  active boolean NOT NULL DEFAULT true);
CREATE TABLE omz.docs_spaces (id uuid PRIMARY KEY, key text NOT NULL, name text NOT NULL,
  visibility text NOT NULL, created_by uuid NOT NULL);
CREATE TABLE omz.docs_space_members (space_id uuid NOT NULL, person_id uuid NOT NULL);
CREATE TABLE omz.docs_space_groups (space_id uuid NOT NULL, group_key text NOT NULL);
CREATE TABLE omz.docs_pages (id uuid PRIMARY KEY, space_id uuid NOT NULL, title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
";

struct Fixture {
    router: Router,
    state: AppState,
    admin: PgPool,
    name: String,
}

impl Fixture {
    async fn new(docs: ModuleState) -> Option<Self> {
        Self::with(docs, None).await
    }

    /// With the module `notes` too, in `notes` state, when given.
    async fn with(docs: ModuleState, notes: Option<ModuleState>) -> Option<Self> {
        let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_mentions_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy();
        let mut specs = vec![
            spec(),
            omz_notify::spec(),
            stub("people", ModuleState::Enabled),
            stub("docs", docs),
        ];
        specs.extend(notes.map(|notes| stub("notes", notes)));
        let state = AppState::new(Config::default(), specs, setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        sqlx::raw_sql(TABLES)
            .execute(state.db().unwrap().pool())
            .await
            .unwrap();
        Some(Self {
            router: routes(state.clone()),
            state,
            admin,
            name,
        })
    }

    fn pool(&self) -> &PgPool {
        self.state.db().unwrap().pool()
    }

    async fn person(&self, name: &str, email: &str) -> Uuid {
        let id = Uuid::now_v7();
        sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(email)
            .bind(name)
            .execute(self.pool())
            .await
            .unwrap();
        id
    }

    async fn space(&self, name: &str, visibility: &str, by: Uuid) -> Uuid {
        let id = Uuid::now_v7();
        sqlx::query("INSERT INTO omz.docs_spaces (id, key, name, visibility, created_by) VALUES ($1, $2, $2, $3, $4)")
            .bind(id)
            .bind(name)
            .bind(visibility)
            .bind(by)
            .execute(self.pool())
            .await
            .unwrap();
        id
    }

    /// A page in `space`, `age` minutes old.
    async fn page(&self, space: Uuid, title: &str, age: i32) -> Uuid {
        let id = Uuid::now_v7();
        sqlx::query("INSERT INTO omz.docs_pages (id, space_id, title, updated_at) VALUES ($1, $2, $3, now() - make_interval(mins => $4))")
            .bind(id)
            .bind(space)
            .bind(title)
            .bind(age)
            .execute(self.pool())
            .await
            .unwrap();
        id
    }

    async fn sql(&self, statement: &str, id: Uuid) {
        sqlx::query(AssertSqlSafe(statement.to_owned()))
            .bind(id)
            .execute(self.pool())
            .await
            .unwrap();
    }

    async fn call(
        &self,
        actor: &Actor,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json")
            .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string())))
            .unwrap();
        request.extensions_mut().insert(actor.clone());
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// The labels found for `query`, and the next cursor.
    async fn labels(&self, actor: &Actor, query: &str) -> (Vec<String>, Option<String>) {
        let (status, page) = self
            .call(
                actor,
                "GET",
                &format!("/api/v1/mentions/search?{query}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{query}: {page}");
        let labels = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["label"].as_str().unwrap().to_owned())
            .collect();
        (labels, page["next_cursor"].as_str().map(str::to_owned))
    }

    async fn inbox(&self) -> Vec<(Uuid, String, String, String, String, Option<Uuid>, Value)> {
        sqlx::query_as("SELECT person_id, kind, title, body, url, actor_id, data FROM omz.notify_inbox ORDER BY id")
            .fetch_all(self.pool())
            .await
            .unwrap()
    }

    async fn drop(self) {
        drop(self.router);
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

fn user(id: Uuid, roles: &[&str]) -> Actor {
    Actor::User {
        id,
        email: "someone@example.com".to_owned(),
        roles: roles.iter().map(|role| (*role).to_owned()).collect(),
    }
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

#[tokio::test]
async fn people_come_best_match_first_and_only_when_every_word_matches() {
    let Some(fx) = Fixture::new(ModuleState::Enabled).await else {
        return;
    };
    let mara = fx.person("Mara Ada", "mara@example.com").await;
    fx.person("Ada Zed", "zed@example.com").await;
    fx.person("Bea", "ada.b@example.com").await;
    fx.person("Axb Ann", "axb@example.com").await;
    let gone = fx.person("Ada Gone", "gone@example.com").await;
    fx.sql("UPDATE omz.people SET active = false WHERE id = $1", gone)
        .await;
    fx.sql(
        "UPDATE omz.people SET title = 'Data lead' WHERE id = $1",
        mara,
    )
    .await;
    let reader = user(mara, &["people:read"]);
    assert_eq!(
        fx.labels(&reader, "q=ADA").await,
        (strings(&["Ada Zed", "Bea", "Mara Ada"]), None)
    );
    assert_eq!(
        fx.labels(&reader, "q=ada%20%20mar").await,
        (strings(&["Mara Ada"]), None)
    );
    assert_eq!(
        fx.labels(&reader, "q=lead").await,
        (strings(&["Mara Ada"]), None)
    );
    assert_eq!(fx.labels(&reader, "q=a_b").await, (vec![], None));
    assert_eq!(fx.labels(&reader, "q=a%25b").await, (vec![], None));
    let (status, page) = fx
        .call(&reader, "GET", "/api/v1/mentions/search?q=zed", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let item = &page["items"][0];
    let id = item["id"].as_str().unwrap();
    assert_eq!(
        item,
        &json!({"kind": "person", "id": id, "label": "Ada Zed", "detail": "zed@example.com",
            "url": format!("/people/{id}"), "markup": format!("@[Ada Zed](person:{id})")})
    );
    fx.drop().await;
}

#[tokio::test]
async fn pages_come_from_spaces_the_caller_may_read() {
    let Some(fx) = Fixture::new(ModuleState::Enabled).await else {
        return;
    };
    let ada = fx.person("Ada", "ada@example.com").await;
    let mara = fx.person("Mara", "mara@example.com").await;
    let open = fx.space("Team", "everyone", ada).await;
    let closed = fx.space("Board", "members", ada).await;
    let shared = fx.space("Ops", "members", ada).await;
    fx.page(open, "Plan [v2]", 5).await;
    fx.page(open, "Old plan", 1).await;
    let gone = fx.page(open, "Plan gone", 0).await;
    fx.sql(
        "UPDATE omz.docs_pages SET deleted_at = now() WHERE id = $1",
        gone,
    )
    .await;
    fx.page(closed, "Plan secret", 0).await;
    fx.page(shared, "Plan ops", 9).await;
    fx.sql(
        "INSERT INTO omz.docs_space_groups VALUES ($1, 'ops')",
        shared,
    )
    .await;
    let reader = |roles: &[&str]| user(mara, roles);
    let docs = "kinds=doc&q=plan";
    assert_eq!(
        fx.labels(&reader(&["docs:read"]), docs).await.0,
        ["Plan [v2]", "Old plan"]
    );
    assert_eq!(
        fx.labels(&reader(&["docs:write", "ops"]), docs).await.0,
        ["Plan [v2]", "Plan ops", "Old plan"]
    );
    assert_eq!(
        fx.labels(&user(ada, &["docs:read"]), docs).await.0,
        ["Plan secret", "Plan [v2]", "Plan ops", "Old plan"]
    );
    assert_eq!(
        fx.labels(&reader(&["docs:admin"]), docs).await.0,
        ["Plan secret", "Plan [v2]", "Plan ops", "Old plan"]
    );
    fx.sql(
        &format!("INSERT INTO omz.docs_space_members VALUES ('{closed}', $1)"),
        mara,
    )
    .await;
    assert_eq!(
        fx.labels(&reader(&["docs:read"]), docs).await.0,
        ["Plan secret", "Plan [v2]", "Old plan"]
    );
    let (_, page) = fx
        .call(
            &reader(&["docs:read"]),
            "GET",
            "/api/v1/mentions/search?kinds=doc&q=v2",
            None,
        )
        .await;
    let item = &page["items"][0];
    let id = item["id"].as_str().unwrap();
    assert_eq!(
        item,
        &json!({"kind": "doc", "id": id, "label": "Plan [v2]", "detail": "Team",
            "url": format!("/docs/pages/{id}"), "markup": format!("@[Plan [v2\\]](doc:{id})")})
    );
    fx.drop().await;
}

#[tokio::test]
async fn pages_continue_across_kinds_with_the_cursor() {
    let Some(fx) = Fixture::new(ModuleState::Enabled).await else {
        return;
    };
    let ada = fx.person("Ann A", "a@example.com").await;
    fx.person("Ann B", "b@example.com").await;
    fx.person("Ann C", "c@example.com").await;
    let team = fx.space("Team", "everyone", ada).await;
    fx.page(team, "Ann notes", 0).await;
    fx.page(team, "Ann plan", 1).await;
    let both = user(ada, &["people:read", "docs:read"]);
    let (first, cursor) = fx.labels(&both, "q=ann&limit=2").await;
    assert_eq!(first, ["Ann A", "Ann B"]);
    let (second, cursor) = fx
        .labels(&both, &format!("q=ann&limit=2&cursor={}", cursor.unwrap()))
        .await;
    assert_eq!(second, ["Ann C", "Ann notes"]);
    let (third, cursor) = fx
        .labels(&both, &format!("q=ann&limit=2&cursor={}", cursor.unwrap()))
        .await;
    assert_eq!((third, cursor), (strings(&["Ann plan"]), None));
    assert_eq!(
        fx.labels(&both, "q=ann&limit=3&kinds=person").await,
        (strings(&["Ann A", "Ann B", "Ann C"]), None)
    );
    let (people_first, cursor) = fx.labels(&both, "q=ann&limit=4&kinds=doc,person,doc").await;
    assert_eq!(people_first, ["Ann notes", "Ann plan", "Ann A", "Ann B"]);
    let rest = fx
        .labels(
            &both,
            &format!(
                "q=ann&limit=4&kinds=doc,person,doc&cursor={}",
                cursor.unwrap()
            ),
        )
        .await;
    assert_eq!(rest, (strings(&["Ann C"]), None));
    let (status, _) = fx
        .call(
            &both,
            "GET",
            "/api/v1/mentions/search?cursor=nonsense",
            None,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    fx.drop().await;
}

#[tokio::test]
async fn kinds_follow_what_the_caller_may_read() {
    let Some(fx) = Fixture::new(ModuleState::Enabled).await else {
        return;
    };
    let ada = fx.person("Ada", "ada@example.com").await;
    let team = fx.space("Team", "everyone", ada).await;
    fx.page(team, "Ada notes", 0).await;
    let both = ["Ada", "Ada notes"];
    assert_eq!(
        fx.labels(&user(ada, &["people:read", "docs:read"]), "q=ada")
            .await
            .0,
        both
    );
    assert_eq!(
        fx.labels(&user(ada, &["people:read"]), "q=ada").await.0,
        ["Ada"]
    );
    assert_eq!(
        fx.labels(&user(ada, &["docs:read"]), "q=ada").await.0,
        ["Ada notes"]
    );
    assert_eq!(
        fx.labels(&user(ada, &["admin"]), "q=ada&kinds=person,,person,")
            .await
            .0,
        ["Ada"]
    );
    let cases = [
        (
            user(ada, &["people:read"]),
            "kinds=doc",
            StatusCode::FORBIDDEN,
        ),
        (
            user(ada, &["docs:read"]),
            "kinds=person",
            StatusCode::FORBIDDEN,
        ),
        (user(ada, &["chat:read"]), "q=ada", StatusCode::FORBIDDEN),
        (Actor::Anonymous, "q=ada", StatusCode::UNAUTHORIZED),
        (user(ada, &["admin"]), "kinds=task", StatusCode::BAD_REQUEST),
    ];
    for (actor, query, expected) in cases {
        let (status, _) = fx
            .call(
                &actor,
                "GET",
                &format!("/api/v1/mentions/search?{query}"),
                None,
            )
            .await;
        assert_eq!(status, expected, "{query}");
    }
    fx.drop().await;
}

#[tokio::test]
async fn a_disabled_module_adds_nothing() {
    let Some(fx) = Fixture::new(ModuleState::Disabled).await else {
        return;
    };
    let ada = fx.person("Ada", "ada@example.com").await;
    let team = fx.space("Team", "everyone", ada).await;
    fx.page(team, "Ada notes", 0).await;
    assert_eq!(
        fx.labels(&user(ada, &["admin"]), "q=ada").await,
        (strings(&["Ada"]), None)
    );
    fx.drop().await;
}

/// The kind `note` of a module `notes`, which finds its notes by a word in the title.
/// It keeps who asked it what, and fails on `q=broken`.
#[derive(Debug)]
struct Notes {
    asked: Mutex<Vec<(Option<Uuid>, HookQuery)>>,
}

static NOTES: Notes = Notes {
    asked: Mutex::new(Vec::new()),
};

const NOTE_TITLES: [&str; 3] = ["Ann one", "Ann two", "Ann three"];

impl SearchHook for Notes {
    fn kind(&self) -> &'static str {
        "note"
    }

    fn module(&self) -> &'static str {
        "notes"
    }

    fn permission(&self) -> &'static str {
        "notes:read"
    }

    fn readable_by(&self, actor: &Actor) -> bool {
        actor.can("notes:read") || actor.can("notes:write")
    }

    fn search<'a>(
        &'a self,
        _state: &'a AppState,
        actor: &'a Actor,
        query: &'a HookQuery,
    ) -> HookFuture<'a> {
        Box::pin(async move {
            self.asked
                .lock()
                .unwrap()
                .push((actor.person(), query.clone()));
            if query.q == "broken" {
                return Err(omz_core::Error::Unauthorized);
            }
            let words: Vec<String> = query.q.split(' ').map(str::to_lowercase).collect();
            Ok(NOTE_TITLES
                .iter()
                .enumerate()
                .filter(|(_, title)| {
                    words
                        .iter()
                        .all(|word| title.to_lowercase().contains(word.as_str()))
                })
                .skip(query.offset)
                .map(|(index, title)| HookHit {
                    id: format!("n{index}"),
                    label: (*title).to_owned(),
                    detail: format!("note {index}"),
                    url: format!("/notes/n{index}"),
                })
                .collect())
        })
    }
}

/// A second hook of the kind `note`, which finds nothing.
#[derive(Debug)]
struct NoNotes;

impl SearchHook for NoNotes {
    fn kind(&self) -> &'static str {
        "note"
    }

    fn module(&self) -> &'static str {
        "notes"
    }

    fn permission(&self) -> &'static str {
        "notes:read"
    }

    fn readable_by(&self, _actor: &Actor) -> bool {
        true
    }

    fn search<'a>(
        &'a self,
        _state: &'a AppState,
        _actor: &'a Actor,
        _query: &'a HookQuery,
    ) -> HookFuture<'a> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

static NO_NOTES: NoNotes = NoNotes;

/// Takes what `NOTES` was asked since the last call.
fn asked() -> Vec<(Option<Uuid>, HookQuery)> {
    take(&mut *NOTES.asked.lock().unwrap())
}

/// The kind comes after people and pages, in the hook's order, and asks as the caller.
async fn hook_hits_come_last(fx: &Fixture, ada: Uuid, all: &Actor) {
    asked();
    assert_eq!(
        fx.labels(all, "q=%20ann%20%20").await,
        (
            strings(&["Ann A", "Ann notes", "Ann one", "Ann two", "Ann three"]),
            None
        )
    );
    let query = HookQuery {
        q: "ann".to_owned(),
        offset: 0,
        take: 21,
    };
    assert_eq!(asked(), [(Some(ada), query)]);
    let (status, page) = fx
        .call(all, "GET", "/api/v1/mentions/search?q=two&kinds=note", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        page,
        json!({"items": [{"kind": "note", "id": "n1", "label": "Ann two", "detail": "note 1",
            "url": "/notes/n1", "markup": "@[Ann two](note:n1)"}], "next_cursor": null})
    );
}

/// Its hits page on with the cursor; the hook gets the offset.
async fn hook_hits_page_on(fx: &Fixture, all: &Actor) {
    asked();
    let (first, cursor) = fx.labels(all, "q=ann&limit=3").await;
    assert_eq!(first, ["Ann A", "Ann notes", "Ann one"]);
    let (second, cursor) = fx
        .labels(all, &format!("q=ann&limit=3&cursor={}", cursor.unwrap()))
        .await;
    assert_eq!((second, cursor), (strings(&["Ann two", "Ann three"]), None));
    let offsets: Vec<(usize, usize)> = asked()
        .into_iter()
        .map(|(_, query)| (query.offset, query.take))
        .collect();
    assert_eq!(offsets, [(0, 4), (1, 4)]);
}

/// Without the permission the kind is left out, and asking for it is refused.
async fn hook_refusals(fx: &Fixture, ada: Uuid) {
    asked();
    let reader = user(ada, &["people:read"]);
    assert_eq!(fx.labels(&reader, "q=ann").await.0, ["Ann A"]);
    assert_eq!(asked(), []);
    let (status, _) = fx
        .call(&reader, "GET", "/api/v1/mentions/search?kinds=note", None)
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let notes_only = user(ada, &["notes:read"]);
    assert_eq!(fx.labels(&notes_only, "q=one").await.0, ["Ann one"]);
    let writer = user(ada, &["notes:write"]);
    assert_eq!(fx.labels(&writer, "q=two&kinds=note").await.0, ["Ann two"]);
    assert_eq!(asked().len(), 2);
}

/// A hook that fails leaves its kind out; the rest still comes back. An unknown kind names the known ones.
async fn hook_failures(fx: &Fixture, all: &Actor) {
    asked();
    assert_eq!(fx.labels(all, "q=broken").await, (vec![], None));
    assert_eq!(asked().len(), 1);
    let (status, unknown) = fx
        .call(all, "GET", "/api/v1/mentions/search?kinds=memo", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        unknown["error"]["message"],
        json!("unknown kind `memo`; kinds are person, doc, note")
    );
}

/// One test runs every hook case, since the registry is the process's.
#[tokio::test]
async fn a_module_hook_adds_its_kind_after_people_and_pages_as_the_caller() {
    hooks::register(&NO_NOTES);
    hooks::register(&NOTES);
    assert_eq!(
        hooks::find("note").map(SearchHook::permission),
        Some("notes:read")
    );
    assert!(hooks::find("memo").is_none());
    let Some(fx) = Fixture::with(ModuleState::Enabled, Some(ModuleState::Enabled)).await else {
        return;
    };
    let ada = fx.person("Ann A", "a@example.com").await;
    let team = fx.space("Team", "everyone", ada).await;
    fx.page(team, "Ann notes", 0).await;
    let all = user(ada, &["people:read", "docs:read", "notes:read"]);
    hook_hits_come_last(&fx, ada, &all).await;
    hook_hits_page_on(&fx, &all).await;
    hook_refusals(&fx, ada).await;
    hook_failures(&fx, &all).await;
    fx.drop().await;

    hook_modules_off().await;
}

/// The module turned off, or not installed, adds nothing and is not asked.
async fn hook_modules_off() {
    for notes in [Some(ModuleState::Disabled), None] {
        let Some(fx) = Fixture::with(ModuleState::Enabled, notes).await else {
            return;
        };
        let ada = fx.person("Ann A", "a@example.com").await;
        assert_eq!(
            fx.labels(&user(ada, &["people:read", "notes:read"]), "q=ann")
                .await,
            (strings(&["Ann A"]), None)
        );
        assert_eq!(asked(), []);
        fx.drop().await;
    }
}

#[tokio::test]
async fn notify_tells_each_active_person_mentioned_once_except_the_writer() {
    let Some(fx) = Fixture::new(ModuleState::Enabled).await else {
        return;
    };
    let ada = fx.person("Ada", "ada@example.com").await;
    let mara = fx.person("Mara", "mara@example.com").await;
    let carl = fx.person("Carl", "carl@example.com").await;
    fx.sql("UPDATE omz.people SET active = false WHERE id = $1", carl)
        .await;
    let stranger = Uuid::now_v7();
    let text = format!(
        "@[Mara](person:{mara}) and [@Carl](person:{carl}), see @[Plan](doc:{stranger}). \
         Me: @[Ada](person:{ada}) @[Who](person:{stranger}) @[Mara](person:{mara})"
    );
    let writer = user(ada, &["people:read"]);
    let input = json!({"text": text, "url": "/docs/pages/1", "title": " Plan "});
    let (status, told) = fx
        .call(&writer, "POST", "/api/v1/mentions/notify", Some(input))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        told,
        json!({"notified": [mara], "skipped": [carl, ada, stranger]})
    );
    let body = "@Mara and @Carl, see @Plan. Me: @Ada @Who @Mara";
    let data = json!({"sender": ada, "mention": true});
    assert_eq!(
        fx.inbox().await,
        [(
            mara,
            "module".to_owned(),
            "Ada mentioned you in Plan".to_owned(),
            body.to_owned(),
            "/docs/pages/1".to_owned(),
            Some(ada),
            data.clone()
        )]
    );
    let input = json!({"text": format!("@[Mara](person:{mara})"), "url": "/chat", "title": "  "});
    fx.call(&writer, "POST", "/api/v1/mentions/notify", Some(input))
        .await;
    assert_eq!(fx.inbox().await[1].2, "Ada mentioned you");
    fx.drop().await;
}

#[tokio::test]
async fn notify_refuses_what_it_cannot_do() {
    let Some(fx) = Fixture::new(ModuleState::Enabled).await else {
        return;
    };
    let ada = fx.person("Ada", "ada@example.com").await;
    let twenty = (0..20)
        .map(|_| format!("@[X](person:{}) ", Uuid::now_v7()))
        .collect::<Vec<_>>()
        .concat();
    let writer = user(ada, &["people:read"]);
    let cases = [
        (
            writer.clone(),
            json!({"text": twenty, "url": "/x"}),
            StatusCode::OK,
        ),
        (
            writer.clone(),
            json!({"text": format!("{twenty}@[Y](person:{ada})"), "url": "/x"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            writer.clone(),
            json!({"text": "hi", "url": "https://example.org"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            writer,
            json!({"text": "hi", "url": "/x", "extra": 1}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            user(ada, &["docs:read"]),
            json!({"text": "hi", "url": "/x"}),
            StatusCode::FORBIDDEN,
        ),
        (
            Actor::Anonymous,
            json!({"text": "hi", "url": "/x"}),
            StatusCode::UNAUTHORIZED,
        ),
    ];
    for (actor, input, expected) in cases {
        let (status, _) = fx
            .call(
                &actor,
                "POST",
                "/api/v1/mentions/notify",
                Some(input.clone()),
            )
            .await;
        assert_eq!(status, expected, "{input}");
    }
    assert_eq!(fx.inbox().await, []);
    fx.drop().await;
}
