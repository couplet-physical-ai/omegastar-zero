//! The base layout, org / audience / person overlays and the resolved layout per caller.
use axum::http::StatusCode;
use omz_core::Actor;
use serde_json::{Value, json};

use crate::apis::{pair, seeded};
use crate::harness::{App, TempDb, ada, ada_key, app, user};

const LAYOUT: &str = "/api/v1/platform/layout";
const BASE: &str = "/api/v1/platform/layout/base";
const OVERLAYS: &str = "/api/v1/platform/layout/overlays";
const ME: &str = "/api/v1/platform/layout/me";

fn base() -> Value {
    json!({
        "spaces": [
            {"id": "ops", "title": "Ops", "nav": [{"id": "tasks", "page": "tasks"}, {"id": "board", "page": "board"}]},
            {"id": "sales", "title": "Sales"}
        ],
        "pages": {
            "tasks": {"id": "tasks", "title": "Tasks", "sections": [
                {"id": "list", "component": "os.table", "props": {"api": "parts", "fields": ["name", "qty"]}}
            ]},
            "board": {"id": "board", "title": "Board"}
        }
    })
}

fn overlay(scope: &str, priority: i32, audience: &Value, ops: &Value) -> Value {
    json!({"name": "An overlay", "scope": scope, "priority": priority, "audience": audience, "ops": ops})
}

fn ids(list: &Value) -> Vec<&str> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect()
}

async fn with_base(app: &App, admin: &Actor) {
    seeded(app, admin).await;
    app.ok(admin, "PUT", BASE, Some(base())).await;
}

#[tokio::test]
async fn the_base_round_trips_and_its_views_name_real_apis() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let member = user(&["member"]);
    let empty = app.get(&member, BASE).await;
    assert_eq!(
        (&empty["schema"], &empty["base"], &empty["spaces"]),
        (&json!("omegastar-layout/1"), &json!("empty"), &json!([]))
    );
    seeded(&app, &admin).await;
    let saved = app.ok(&admin, "PUT", BASE, Some(base())).await;
    let head = (&saved["schema"], &saved["revision"], &saved["base"]);
    assert_eq!(
        head,
        (
            &json!("omegastar-layout/1"),
            &json!("1"),
            &json!("stored-1")
        )
    );
    assert_eq!(
        saved["pages"]["tasks"]["sections"][0]["props"]["fields"],
        json!(["name", "qty"])
    );
    let mut warned = base();
    warned["schema"] = json!("other/9");
    warned["warnings"] =
        json!([{"overlay": "x", "op": 0, "code": "kind_mismatch", "target": "space"}]);
    let again = app.ok(&admin, "PUT", BASE, Some(warned)).await;
    assert_eq!(
        (&again["warnings"], &again["schema"]),
        (&json!([]), &head.0.clone())
    );
    assert_eq!(app.get(&member, BASE).await, again);
    assert_eq!(again["base"], json!("stored-2"));
    assert_eq!(
        app.status(&member, "PUT", BASE, Some(base())).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.status(&Actor::Anonymous, "GET", BASE, None).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.actions("platform/layout/%").await,
        ["platform.layout.base", "platform.layout.base"]
    );
    temp.drop().await;
}

#[tokio::test]
async fn bases_with_bad_ids_or_views_are_refused() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let broken = |pointer: &str, value: Value| {
        let mut layout = base();
        *layout.pointer_mut(pointer).unwrap() = value;
        layout
    };
    let cases = [
        (
            broken("/pages/tasks/sections/0/props/api", json!("nope")),
            "pages.tasks.sections[0].props.api: must name a live config API",
        ),
        (
            broken("/pages/tasks/sections/0/props/fields", json!(["nope"])),
            "pages.tasks.sections[0].props.fields: must list fields of the API",
        ),
        (
            broken("/pages/tasks/sections/0/props/fields", json!([1])),
            "pages.tasks.sections[0].props.fields: must list fields of the API",
        ),
        (
            broken("/spaces/0/nav/1/id", json!("Board")),
            "spaces[0].nav[1].id: must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$",
        ),
    ];
    for (layout, message) in cases {
        let (status, error) = app.send(&admin, "PUT", BASE, Some(layout)).await;
        assert_eq!(
            (status, &error["error"]["message"]),
            (StatusCode::BAD_REQUEST, &json!(message))
        );
    }
    let global = json!({"global": [{"id": "x", "children": [{"id": "Y"}]}]});
    let (_, error) = app.send(&admin, "PUT", BASE, Some(global)).await;
    assert_eq!(
        error["error"]["message"],
        json!("global[0].children[0].id: must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$")
    );
    assert_eq!(app.get(&admin, BASE).await["base"], json!("empty"));
    temp.drop().await;
}

async fn put_overlay(app: &App, admin: &Actor, slug: &str, body: Value) -> Value {
    app.ok(admin, "PUT", &format!("{OVERLAYS}/{slug}"), Some(body))
        .await
}

fn none() -> Value {
    json!({})
}

#[tokio::test]
async fn overlays_are_saved_and_listed_in_order() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    with_base(&app, &admin).await;
    let hide = json!([{"op": "hide", "target": "space:sales"}]);
    let first = put_overlay(&app, &admin, "policy", overlay("org", 5, &none(), &hide)).await;
    assert_eq!(
        (&first["revision"], &first["enabled"], &first["locked"]),
        (&json!(1), &json!(true), &json!(false))
    );
    let second = put_overlay(&app, &admin, "policy", overlay("org", 0, &none(), &hide)).await;
    assert_eq!((&second["revision"], &second["ops"]), (&json!(2), &hide));
    let builders = json!({"roles": ["builder"]});
    for (slug, scope, priority) in [
        ("team-b", "audience", 0),
        ("team-a", "audience", 2),
        ("defaults", "org", 1),
    ] {
        put_overlay(
            &app,
            &admin,
            slug,
            overlay(scope, priority, &builders, &json!([])),
        )
        .await;
    }
    let reader = user(&["platform:read"]);
    let listed = app.get(&reader, OVERLAYS).await;
    assert_eq!(listed["next_cursor"], json!(null));
    let slugs: Vec<&str> = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["slug"].as_str().unwrap())
        .collect();
    assert_eq!(slugs, ["policy", "defaults", "team-b", "team-a"]);
    assert_eq!(
        app.get(&reader, &format!("{OVERLAYS}/team-a")).await["audience"]["roles"],
        json!(["builder"])
    );
    assert_eq!(
        app.status(&user(&["member"]), "GET", OVERLAYS, None).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.status(&admin, "DELETE", &format!("{OVERLAYS}/team-a"), None)
            .await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        app.status(&admin, "DELETE", &format!("{OVERLAYS}/team-a"), None)
            .await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.status(&admin, "GET", &format!("{OVERLAYS}/team-a"), None)
            .await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.status(&reader, "DELETE", &format!("{OVERLAYS}/team-b"), None)
            .await,
        StatusCode::FORBIDDEN
    );
    let actions = app.actions("platform/layout/overlays/%").await;
    assert_eq!(
        actions
            .iter()
            .filter(|a| *a == "platform.layout.overlay_put")
            .count(),
        5
    );
    assert_eq!(
        actions.last().map(String::as_str),
        Some("platform.layout.overlay_delete")
    );
    temp.drop().await;
}

#[tokio::test]
async fn bad_overlays_are_refused() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    with_base(&app, &admin).await;
    let empty = json!([]);
    let bad_view = json!([{"op": "add", "parent": "page:tasks", "node": {"id": "t", "component": "os.form", "props": {"api": "nope"}}}]);
    let refusals = [
        ("Bad", overlay("org", 0, &none(), &empty)),
        ("person-x", overlay("org", 0, &none(), &empty)),
        ("mine", overlay("person", 0, &none(), &empty)),
        ("views", overlay("org", 0, &none(), &bad_view)),
    ];
    for (slug, body) in refusals {
        let refused = app
            .refusal(&admin, "PUT", &format!("{OVERLAYS}/{slug}"), body)
            .await;
        assert_eq!(
            refused,
            pair(StatusCode::BAD_REQUEST, "invalid_spec"),
            "{slug}"
        );
    }
    let unknown = json!({"name": "x", "scope": "org", "ops": [{"op": "explode"}]});
    let refused = app
        .refusal(&admin, "PUT", &format!("{OVERLAYS}/x"), unknown)
        .await;
    assert_eq!(refused, pair(StatusCode::BAD_REQUEST, "invalid_body"));
    let writer = user(&["platform:write"]);
    let denied = app
        .status(
            &writer,
            "PUT",
            &format!("{OVERLAYS}/x"),
            Some(overlay("org", 0, &none(), &empty)),
        )
        .await;
    assert_eq!(denied, StatusCode::FORBIDDEN);
    assert_eq!(
        app.get(&admin, OVERLAYS).await,
        json!({"items": [], "next_cursor": null})
    );
    assert_eq!(
        app.actions("platform/layout/overlays/%").await,
        Vec::<String>::new()
    );
    temp.drop().await;
}

/// A locked org overlay hiding sales, an audience overlay adding a nav entry for builders, and a disabled one.
async fn overlays_for_reach(app: &App, admin: &Actor) {
    with_base(app, admin).await;
    let policy = json!({"name": "Policy", "scope": "org", "locked": true, "ops": [{"op": "hide", "target": "space:sales"}]});
    put_overlay(app, admin, "policy", policy).await;
    let add = json!([{"op": "add", "parent": "space:ops", "node": {"id": "parts", "label": "Parts", "page": "tasks"}, "index": 0}]);
    put_overlay(
        app,
        admin,
        "builders",
        overlay("audience", 0, &json!({"roles": ["builder"]}), &add),
    )
    .await;
    let off = json!({"name": "Off", "scope": "org", "enabled": false, "ops": [{"op": "hide", "target": "space:ops"}]});
    put_overlay(app, admin, "off", off).await;
}

fn my_ops() -> Value {
    json!({"ops": [{"op": "show", "target": "space:sales"}, {"op": "hide", "target": "space:ops/nav:board"}]})
}

#[tokio::test]
async fn a_persons_own_overlay_is_theirs_to_edit() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    overlays_for_reach(&app, &admin).await;
    let builder = user(&["builder"]);
    assert_eq!(
        app.get(&builder, ME).await,
        json!({"ops": [], "revision": 0})
    );
    assert_eq!(
        app.ok(&builder, "PUT", ME, Some(my_ops())).await["revision"],
        json!(1)
    );
    let saved = app.ok(&builder, "PUT", ME, Some(my_ops())).await;
    assert_eq!(saved, json!({"ops": my_ops()["ops"], "revision": 2}));
    assert_eq!(app.get(&builder, ME).await, saved);
    assert_eq!(app.get(&user(&["builder"]), ME).await["revision"], json!(0));
    let person = app.get(&builder, LAYOUT).await["overlays"][2]["slug"].clone();
    let uri = format!("{OVERLAYS}/{}", person.as_str().unwrap());
    assert_eq!(
        app.status(&admin, "GET", &uri, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.status(&admin, "DELETE", &uri, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.get(&admin, OVERLAYS).await["items"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    let bad = json!({"ops": [{"op": "add", "parent": "page:tasks", "node": {"id": "f", "component": "os.record", "props": {}}}]});
    assert_eq!(
        app.refusal(&builder, "PUT", ME, bad).await,
        pair(StatusCode::BAD_REQUEST, "invalid_spec")
    );
    for uri in [LAYOUT, ME] {
        assert_eq!(
            app.status(&Actor::Anonymous, "GET", uri, None).await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        app.status(&Actor::Anonymous, "PUT", ME, Some(my_ops()))
            .await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.actions("platform/layout/person/%").await,
        ["platform.layout.mine", "platform.layout.mine"]
    );
    temp.drop().await;
}

#[tokio::test]
async fn each_caller_gets_the_overlays_that_reach_them() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    overlays_for_reach(&app, &admin).await;
    let builder = user(&["builder"]);
    app.ok(&builder, "PUT", ME, Some(my_ops())).await;
    let inputs = app.get(&builder, LAYOUT).await;
    let slugs: Vec<&str> = inputs["overlays"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["slug"].as_str().unwrap())
        .collect();
    assert_eq!(slugs[..2], ["policy", "builders"]);
    assert!(slugs[2].starts_with("person-"), "{inputs}");
    assert_eq!(
        (
            &inputs["overlays"][0]["locked"],
            &inputs["overlays"][2]["scope"]
        ),
        (&json!(true), &json!("person"))
    );
    assert_eq!(
        (&inputs["base_version"], &inputs["plugins"]),
        (&json!("stored-1"), &json!([]))
    );
    let resolved = app.get(&builder, &format!("{LAYOUT}/resolved")).await;
    assert_eq!(resolved["revision"], inputs["revision"]);
    let ops = &resolved["spaces"][0];
    assert_eq!(ids(&ops["nav"]), ["parts", "tasks", "board"]);
    assert_eq!(ops["nav"][2]["hidden"], json!(true));
    assert_eq!(
        (
            &resolved["spaces"][1]["hidden"],
            &resolved["spaces"][1]["locked"]
        ),
        (&json!(true), &json!(true))
    );
    let warnings = resolved["warnings"].as_array().unwrap();
    assert_eq!(
        (warnings.len(), &warnings[0]["code"], &warnings[0]["op"]),
        (1, &json!("locked"), &json!(0))
    );
    let member = user(&["member"]);
    let theirs = app.get(&member, &format!("{LAYOUT}/resolved")).await;
    assert_eq!(ids(&theirs["spaces"][0]["nav"]), ["tasks", "board"]);
    assert_eq!(
        app.get(&member, LAYOUT).await["overlays"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    app.ok(&admin, "PUT", BASE, Some(base())).await;
    assert_ne!(
        app.get(&builder, LAYOUT).await["revision"],
        inputs["revision"]
    );
    temp.drop().await;
}

#[tokio::test]
async fn group_and_email_audiences_reach_sessions_and_api_keys() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    with_base(&app, &admin).await;
    let add = |id: &str| json!([{"op": "add", "parent": "space:ops", "node": {"id": id, "label": id, "page": "tasks"}, "index": 0}]);
    let engineering = json!({"groups": ["Engineering"]});
    put_overlay(
        &app,
        &admin,
        "eng",
        overlay("audience", 0, &engineering, &add("eng")),
    )
    .await;
    let by_email = json!({"people": ["ADA@example.com"]});
    put_overlay(
        &app,
        &admin,
        "ada",
        overlay("audience", 1, &by_email, &add("mine")),
    )
    .await;
    let nav = |value: Value| -> Vec<String> {
        ids(&value["spaces"][0]["nav"])
            .into_iter()
            .map(str::to_owned)
            .collect()
    };
    let resolved = format!("{LAYOUT}/resolved");
    for actor in [ada(), ada_key()] {
        assert_eq!(
            nav(app.get(&actor, &resolved).await),
            ["mine", "eng", "tasks", "board"],
            "{actor:?}"
        );
    }
    let outsider = Actor::ApiKey {
        key_id: uuid::Uuid::now_v7(),
        owner: uuid::Uuid::now_v7(),
        scopes: vec!["member".into()],
    };
    for actor in [user(&["member"]), outsider] {
        assert_eq!(
            nav(app.get(&actor, &resolved).await),
            ["tasks", "board"],
            "{actor:?}"
        );
    }
    temp.drop().await;
}
