use std::env;
use std::str::FromStr;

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

use crate::layout::{Layout, Source, effective};
use crate::spec;

fn layout(pinned: &[&str], more: &[&str]) -> Layout {
    Layout {
        pinned: pinned.iter().map(|id| (*id).to_owned()).collect(),
        more: more.iter().map(|id| (*id).to_owned()).collect(),
    }
}

#[test]
fn operations_keep_their_ids_for_agents() {
    let doc = (spec().openapi)();
    let mut ids: Vec<String> = doc
        .paths
        .paths
        .values()
        .flat_map(|path| [path.get.as_ref(), path.put.as_ref(), path.delete.as_ref()])
        .flatten()
        .filter_map(|operation| operation.operation_id.clone())
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        [
            "ui.sidebar_default_get",
            "ui.sidebar_default_put",
            "ui.sidebar_get",
            "ui.sidebar_personal_delete",
            "ui.sidebar_personal_get",
            "ui.sidebar_personal_put",
        ]
    );
}

#[test]
fn without_saved_layouts_tasks_chat_and_docs_are_pinned() {
    assert_eq!(
        effective(None, None),
        (Source::BuiltIn, layout(&["tasks", "chat", "docs"], &[]))
    );
    let default = layout(&["chat"], &["docs", "tasks"]);
    assert_eq!(
        effective(None, Some(&default)),
        (Source::Default, default.clone())
    );
}

#[test]
fn the_personal_layout_wins_and_new_modules_take_the_default_place() {
    let default = layout(&["chat", "proxmox"], &["docs", "erp"]);
    let own = layout(&["docs", "erp"], &["chat"]);
    assert_eq!(
        effective(Some(&own), Some(&default)),
        (
            Source::Personal,
            layout(&["docs", "erp", "proxmox"], &["chat"])
        )
    );
    assert_eq!(
        effective(Some(&own), None).1,
        layout(&["docs", "erp", "tasks"], &["chat"])
    );
}

#[test]
fn layouts_name_each_module_once_by_id() {
    assert!(
        layout(&["tasks", "x-assets_2"], &["chat"])
            .validate()
            .is_ok()
    );
    for bad in [
        layout(&["chat"], &["chat"]),
        layout(&["Chat"], &[]),
        layout(&[""], &[]),
        layout(&["2fa"], &[]),
        layout(&["a b"], &[]),
        layout(&[&"a".repeat(65)], &[]),
    ] {
        assert!(bad.validate().is_err(), "{bad:?}");
    }
    assert!(layout(&[&"a".repeat(64)], &[]).validate().is_ok());
    let many: Vec<String> = (0..=200).map(|n| format!("m{n}")).collect();
    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
    assert!(layout(&refs, &[]).validate().is_err());
    assert!(layout(&refs[..200], &[]).validate().is_ok());
}

#[test]
fn only_keeps_the_modules_asked_for() {
    let kept = layout(&["chat", "erp"], &["docs", "meet"]).only(|id| id != "erp" && id != "meet");
    assert_eq!(kept, layout(&["chat"], &["docs"]));
}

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

struct Fixture {
    router: Router,
    state: AppState,
    admin: PgPool,
    name: String,
}

impl Fixture {
    async fn new() -> Option<Self> {
        let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_ui_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let url = PgConnectOptions::from_str(&base)
            .unwrap()
            .database(&name)
            .to_url_lossy();
        let specs = vec![
            spec(),
            stub("chat", ModuleState::Enabled),
            stub("erp", ModuleState::Disabled),
        ];
        let state = AppState::new(Config::default(), specs, setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        Some(Self {
            router: (spec().routes)(state.clone()),
            state,
            admin,
            name,
        })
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

    async fn sidebar(&self, actor: &Actor) -> Value {
        let (status, body) = self.call(actor, "GET", "/api/v1/ui/sidebar", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    async fn audited(&self) -> Vec<String> {
        sqlx::query_scalar("SELECT action FROM omz.audit_log ORDER BY id")
            .fetch_all(self.state.db().unwrap().pool())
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

fn user(roles: &[&str]) -> Actor {
    Actor::User {
        id: Uuid::now_v7(),
        email: "someone@example.com".to_owned(),
        roles: roles.iter().map(|role| (*role).to_owned()).collect(),
    }
}

#[tokio::test]
async fn admins_set_the_default_and_people_override_it() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let admin = user(&["admin"]);
    let ada = user(&["member"]);
    let ben = user(&["member"]);

    let built_in = fx.sidebar(&ada).await;
    assert_eq!(
        built_in,
        json!({"source": "built_in", "pinned": ["tasks", "chat", "docs"], "more": []})
    );
    let (status, unsaved) = fx
        .call(&ada, "GET", "/api/v1/ui/sidebar/default", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unsaved["saved"], json!(false));
    assert_eq!(unsaved["pinned"], json!(["tasks", "chat", "docs"]));

    let default = json!({"pinned": ["chat", "erp", "proxmox"], "more": ["docs", "tasks"]});
    let (status, body) = fx
        .call(
            &ada,
            "PUT",
            "/api/v1/ui/sidebar/default",
            Some(default.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, saved) = fx
        .call(&admin, "PUT", "/api/v1/ui/sidebar/default", Some(default))
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["saved"], json!(true));
    assert!(saved["updated_at"].is_string());
    assert_eq!(fx.audited().await, ["ui.sidebar_default_put"]);

    // erp is off on this server, so nobody sees it; proxmox is no module here and passes through.
    assert_eq!(
        fx.sidebar(&ada).await,
        json!({"source": "default", "pinned": ["chat", "proxmox"], "more": ["docs", "tasks"]})
    );

    let own = json!({"pinned": ["docs"], "more": ["chat"]});
    let (status, mine) = fx
        .call(&ada, "PUT", "/api/v1/ui/sidebar/personal", Some(own))
        .await;
    assert_eq!(status, StatusCode::OK, "{mine}");
    assert_eq!(
        fx.sidebar(&ada).await,
        json!({"source": "personal", "pinned": ["docs", "proxmox"], "more": ["chat", "tasks"]})
    );
    assert_eq!(fx.sidebar(&ben).await["source"], json!("default"));
    let (_, read) = fx
        .call(&ada, "GET", "/api/v1/ui/sidebar/personal", None)
        .await;
    assert_eq!(
        (&read["saved"], &read["pinned"], &read["more"]),
        (&json!(true), &json!(["docs"]), &json!(["chat"]))
    );

    let (status, _) = fx
        .call(&ada, "DELETE", "/api/v1/ui/sidebar/personal", None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(fx.sidebar(&ada).await["source"], json!("default"));
    let (_, read) = fx
        .call(&ada, "GET", "/api/v1/ui/sidebar/personal", None)
        .await;
    assert_eq!(read["saved"], json!(false));
    assert_eq!(fx.audited().await, ["ui.sidebar_default_put"]);
    fx.drop().await;
}

#[tokio::test]
async fn bad_layouts_and_strangers_are_turned_away() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = user(&["member"]);
    for body in [
        json!({"pinned": ["chat"], "more": ["chat"]}),
        json!({"pinned": ["Chat"]}),
        json!({"pinned": [], "hidden": ["chat"]}),
    ] {
        let (status, answer) = fx
            .call(
                &ada,
                "PUT",
                "/api/v1/ui/sidebar/personal",
                Some(body.clone()),
            )
            .await;
        assert!(status.is_client_error(), "{body}: {answer}");
    }
    let (status, answer) = fx
        .call(
            &ada,
            "PUT",
            "/api/v1/ui/sidebar/personal",
            Some(json!({"pinned": ["chat"], "more": ["chat"]})),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(answer["error"]["code"], json!("invalid_sidebar"));
    for (method, uri) in [
        ("GET", "/api/v1/ui/sidebar"),
        ("GET", "/api/v1/ui/sidebar/default"),
        ("GET", "/api/v1/ui/sidebar/personal"),
        ("DELETE", "/api/v1/ui/sidebar/personal"),
    ] {
        let (status, _) = fx.call(&Actor::Anonymous, method, uri, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
    // Root on the machine has no person: it may set the default but keeps no layout of its own.
    let (status, _) = fx
        .call(
            &Actor::LocalRoot,
            "PUT",
            "/api/v1/ui/sidebar/default",
            Some(json!({"pinned": ["chat"]})),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        fx.sidebar(&Actor::LocalRoot).await,
        json!({"source": "default", "pinned": ["chat"], "more": []})
    );
    let (status, _) = fx
        .call(
            &Actor::LocalRoot,
            "PUT",
            "/api/v1/ui/sidebar/personal",
            Some(json!({"pinned": ["chat"]})),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    fx.drop().await;
}
