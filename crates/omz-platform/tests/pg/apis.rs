//! Config APIs: specs, generated tables, records, queries, batches, documents and settings.
use axum::http::StatusCode;
use omz_core::Actor;
use omz_platform::ApiSpec;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::harness::{API, App, TempDb, X, app, user};

pub(crate) fn parts_spec() -> Value {
    json!({
        "title": "Parts",
        "fields": {
            "name": {"type": "string", "required": true, "max": 40},
            "qty": {"type": "integer", "min": 0, "default": 0},
            "kind": {"type": "enum", "values": ["raw", "made", "gone"], "default": "raw"},
            "code": {"type": "string", "sequence": {"format": "P-{n}", "pad": 3}},
            "owner": {"type": "person", "default": "$actor"},
            "due": {"type": "date"}
        },
        "rules": {
            "unique": [{"name": "by_name", "fields": ["name"]}],
            "immutable": ["name"],
            "transitions": {"kind": {"initial": ["raw"], "allowed": {"raw": ["made"], "made": ["gone"]}}}
        }
    })
}

/// `parts_spec` with `name` renamed to `title`, `due` removed and `color` added.
fn renamed_spec() -> Value {
    let mut spec = parts_spec();
    let fields = spec["fields"].as_object_mut().unwrap();
    let mut title = fields.remove("name").unwrap();
    title["from"] = json!("name");
    fields.insert("title".into(), title);
    fields.remove("due");
    fields.insert(
        "color".into(),
        json!({"type": "enum", "values": ["red", "blue"]}),
    );
    spec["rules"]["unique"] = json!([{"name": "by_name", "fields": ["title"]}]);
    spec["rules"]["immutable"] = json!(["title"]);
    spec
}

pub(crate) async fn seeded(app: &App, admin: &Actor) {
    let body = json!({"slug": "parts", "spec": parts_spec()});
    app.ok(admin, "POST", API, Some(body)).await;
    for (name, qty) in [("bolt", 3), ("nut", 1), ("washer", 7), ("bolt cap", 5)] {
        app.ok(admin, "POST", X, Some(json!({"name": name, "qty": qty})))
            .await;
    }
}

fn names(page: &Value) -> Vec<&str> {
    let items = page["items"].as_array().unwrap();
    items.iter().map(|i| i["name"].as_str().unwrap()).collect()
}

pub(crate) fn pair(status: StatusCode, code: &str) -> (StatusCode, String) {
    (status, code.to_owned())
}

#[tokio::test]
async fn creating_an_api_makes_its_table() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let body = json!({"slug": "parts", "spec": parts_spec()});
    let (status, saved) = app.send(&admin, "POST", API, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{saved}");
    assert_eq!(saved["api"]["revision"], json!(1));
    let columns = app.columns("x_parts").await;
    let names: Vec<&str> = columns.iter().map(|(n, _)| n.as_str()).collect();
    let meta = ["id", "created_at", "updated_at", "created_by", "updated_by"];
    let fields = ["code", "due", "kind", "name", "owner", "qty"];
    assert_eq!(names, [meta.as_slice(), fields.as_slice()].concat());
    assert!(columns.contains(&("qty".to_owned(), "bigint".to_owned())));
    assert!(columns.contains(&("due".to_owned(), "date".to_owned())));
    let stored = app.get(&admin, &format!("{API}/parts")).await;
    let want: ApiSpec = serde_json::from_value(parts_spec()).unwrap();
    assert_eq!(
        serde_json::from_value::<ApiSpec>(stored["spec"].clone()).unwrap(),
        want
    );
    assert_eq!(
        app.actions("platform/apis/%").await,
        ["platform.api.create"]
    );
    temp.drop().await;
}

#[tokio::test]
async fn records_get_defaults_sequences_and_ids() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let body = json!({"name": "gear", "due": "2026-05-01"});
    let (status, made) = app.send(&admin, "POST", X, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["code"], json!("P-005"));
    assert_eq!((&made["qty"], &made["kind"]), (&json!(0), &json!("raw")));
    let me = json!(admin.person().unwrap());
    assert_eq!((&made["owner"], &made["created_by"]), (&me, &me));
    let id = made["id"].as_str().unwrap();
    assert_eq!(app.get(&admin, &format!("{X}/{id}")).await, made);
    let chosen = Uuid::now_v7();
    let made = app
        .ok(
            &admin,
            "POST",
            X,
            Some(json!({"id": chosen, "name": "cog"})),
        )
        .await;
    assert_eq!(made["id"], json!(chosen));
    let again = json!({"id": chosen, "name": "axle"});
    assert_eq!(
        app.refusal(&admin, "POST", X, again).await,
        pair(StatusCode::CONFLICT, "conflict")
    );
    let v4 = json!({"id": Uuid::max(), "name": "axle"});
    assert_eq!(
        app.refusal(&admin, "POST", X, v4).await,
        pair(StatusCode::BAD_REQUEST, "invalid_id")
    );
    let bad = app
        .status(&admin, "GET", &format!("{X}/not-a-uuid"), None)
        .await;
    assert_eq!(bad, StatusCode::BAD_REQUEST);
    temp.drop().await;
}

#[tokio::test]
async fn rules_refuse_bad_writes_and_good_ones_are_audited() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let (status, dup) = app
        .send(&admin, "POST", X, Some(json!({"name": "bolt"})))
        .await;
    assert_eq!(
        (status, &dup["error"]["code"]),
        (StatusCode::CONFLICT, &json!("conflict"))
    );
    assert!(
        dup["error"]["message"]
            .as_str()
            .unwrap()
            .contains("by_name"),
        "{dup}"
    );
    let posts = [
        (
            json!({"name": "x", "qty": -1}),
            pair(StatusCode::BAD_REQUEST, "invalid_input"),
        ),
        (
            json!({"name": "x", "kind": "made"}),
            pair(StatusCode::CONFLICT, "invalid_transition"),
        ),
    ];
    for (body, refused) in posts {
        assert_eq!(app.refusal(&admin, "POST", X, body).await, refused);
    }
    let made = app
        .ok(&admin, "POST", X, Some(json!({"name": "gear"})))
        .await;
    let id = made["id"].as_str().unwrap();
    let uri = format!("{X}/{id}");
    let moved = app
        .ok(
            &admin,
            "PATCH",
            &uri,
            Some(json!({"kind": "made", "qty": 2})),
        )
        .await;
    assert_eq!((&moved["kind"], &moved["qty"]), (&json!("made"), &json!(2)));
    let patches = [
        (json!({"kind": "raw"}), "invalid_transition"),
        (json!({"name": "screw"}), "immutable"),
        (json!({"code": "P-9"}), "immutable"),
    ];
    for (body, code) in patches {
        assert_eq!(
            app.refusal(&admin, "PATCH", &uri, body).await,
            pair(StatusCode::CONFLICT, code)
        );
    }
    let actions = app.actions(&format!("x/parts/{id}")).await;
    assert_eq!(actions, ["x.parts.create", "x.parts.update"]);
    assert_eq!(
        app.status(&admin, "DELETE", &uri, None).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        app.status(&admin, "GET", &uri, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(app.actions(&format!("x/parts/{id}")).await.len(), 3);
    temp.drop().await;
}

#[tokio::test]
async fn lists_filter_sort_search_and_page() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let cases = [
        ("", vec!["bolt cap", "washer", "nut", "bolt"]),
        ("?sort=qty", vec!["nut", "bolt", "bolt cap", "washer"]),
        ("?qty=7", vec!["washer"]),
        ("?q=BOLT&sort=-qty", vec!["bolt cap", "bolt"]),
    ];
    for (query, want) in cases {
        assert_eq!(
            names(&app.get(&admin, &format!("{X}{query}")).await),
            want,
            "{query}"
        );
    }
    let mut seen = Vec::new();
    let mut uri = format!("{X}?sort=-qty&limit=1");
    loop {
        let page = app.get(&admin, &uri).await;
        seen.extend(names(&page).into_iter().map(str::to_owned));
        let Some(cursor) = page["next_cursor"].as_str() else {
            break;
        };
        uri = format!("{X}?sort=-qty&limit=1&cursor={cursor}");
    }
    assert_eq!(seen, ["washer", "bolt cap", "bolt", "nut"]);
    assert_eq!(
        app.status(&admin, "GET", &format!("{X}?qty=many"), None)
            .await,
        StatusCode::BAD_REQUEST
    );
    temp.drop().await;
}

#[tokio::test]
async fn queries_combine_conditions() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let query = format!("{X}/_query");
    let cases = [
        (
            json!([{"field": "qty", "op": "gte", "value": 3}, {"field": "name", "op": "in", "value": ["bolt", "washer", "nut"]}]),
            vec!["bolt", "washer"],
        ),
        (
            json!([{"field": "name", "op": "starts_with", "value": "w"}, {"field": "due", "op": "is_null"}]),
            vec!["washer"],
        ),
        (
            json!([{"field": "name", "op": "contains", "value": "OLT"}, {"field": "qty", "op": "lt", "value": 5}]),
            vec!["bolt"],
        ),
        (
            json!([{"field": "qty", "op": "ne", "value": 1}, {"field": "kind", "op": "eq", "value": "raw"}]),
            vec!["bolt", "bolt cap", "washer"],
        ),
    ];
    for (conditions, want) in cases {
        let body = json!({"where": conditions, "sort": "name"});
        assert_eq!(
            names(&app.ok(&admin, "POST", &query, Some(body)).await),
            want,
            "{conditions}"
        );
    }
    let unknown = json!({"where": [{"field": "nope", "op": "eq", "value": 1}]});
    let (status, bad) = app.send(&admin, "POST", &query, Some(unknown)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        bad["error"]["message"],
        json!("where[0].field: is not a field of this API")
    );
    temp.drop().await;
}

#[tokio::test]
async fn batches_are_all_or_nothing() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let nut = app.get(&admin, &format!("{X}?qty=1")).await["items"][0]["id"].clone();
    let batch = format!("{X}/_batch");
    let body = json!({"note": "restock", "ops": [
        {"op": "create", "ref": "new", "data": {"name": "pin", "qty": 9}},
        {"op": "update", "id": nut, "expect": {"qty": 1, "due": null}, "patch": {"qty": 2}},
        {"op": "delete", "id": "$ref:new"}
    ]});
    let result = app.ok(&admin, "POST", &batch, Some(body)).await;
    let results = result["results"].as_array().unwrap();
    let ops: Vec<&str> = results.iter().map(|r| r["op"].as_str().unwrap()).collect();
    assert_eq!(ops, ["create", "update", "delete"]);
    assert_eq!(
        (&results[1]["item"]["qty"], &results[2]["item"]),
        (&json!(2), &Value::Null)
    );
    let failing = json!({"ops": [
        {"op": "create", "data": {"name": "rivet"}},
        {"op": "update", "id": nut, "expect": {"qty": 1}, "patch": {"qty": 3}}
    ]});
    let (status, error) = app.send(&admin, "POST", &batch, Some(failing)).await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::CONFLICT, &json!("precondition_failed"))
    );
    assert!(
        error["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("ops[1]: "),
        "{error}"
    );
    let all = app.get(&admin, X).await;
    assert_eq!(names(&all), ["bolt cap", "washer", "nut", "bolt"]);
    let empty = app
        .status(&admin, "POST", &batch, Some(json!({"ops": []})))
        .await;
    assert_eq!(empty, StatusCode::BAD_REQUEST);
    assert_eq!(app.actions("x/parts").await, ["x.parts.batch"]);
    temp.drop().await;
}

#[tokio::test]
async fn unsafe_or_stale_spec_saves_are_refused() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let uri = format!("{API}/parts");
    let (status, refused) = app
        .send(&admin, "PUT", &uri, Some(json!({"spec": renamed_spec()})))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let message = refused["error"]["message"].as_str().unwrap();
    assert!(message.contains("fields.due: was removed"), "{refused}");
    let stale = json!({"spec": renamed_spec(), "drop": ["due"], "revision": 7});
    assert_eq!(
        app.refusal(&admin, "PUT", &uri, stale).await,
        pair(StatusCode::CONFLICT, "stale_revision")
    );
    let mut dup = parts_spec();
    dup["rules"]["unique"] = json!([{"name": "by_kind", "fields": ["kind"]}]);
    let (status, refused) = app
        .send(&admin, "PUT", &uri, Some(json!({"spec": dup})))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let message = refused["error"]["message"].as_str().unwrap();
    assert!(message.starts_with("rules.unique.by_kind"), "{refused}");
    let missing = json!({"spec": parts_spec()});
    assert_eq!(
        app.status(&admin, "PUT", &format!("{API}/nope"), Some(missing))
            .await,
        StatusCode::NOT_FOUND
    );
    temp.drop().await;
}

#[tokio::test]
async fn renames_drops_and_adds_migrate_the_table_and_keep_records() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let body = json!({"spec": renamed_spec(), "drop": ["due"], "revision": 1, "note": "rename"});
    let saved = app
        .ok(&admin, "PUT", &format!("{API}/parts"), Some(body))
        .await;
    assert_eq!(saved["api"]["revision"], json!(2));
    let changes = saved["changes"].as_array().unwrap();
    let ops: Vec<&str> = changes.iter().map(|c| c["op"].as_str().unwrap()).collect();
    assert_eq!(ops, ["rename_column", "drop_column", "add_column"]);
    let columns: Vec<String> = app
        .columns("x_parts")
        .await
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    assert!(columns.contains(&"title".to_owned()) && columns.contains(&"color".to_owned()));
    assert!(!columns.contains(&"name".to_owned()) && !columns.contains(&"due".to_owned()));
    let kept = app.get(&admin, &format!("{X}?sort=title")).await;
    let titles: Vec<&str> = kept["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["bolt", "bolt cap", "nut", "washer"]);
    assert_eq!(
        app.status(&admin, "POST", X, Some(json!({"title": "bolt"})))
            .await,
        StatusCode::CONFLICT
    );
    let made = app
        .ok(
            &admin,
            "POST",
            X,
            Some(json!({"title": "gear", "color": "red"})),
        )
        .await;
    assert_eq!(made["code"], json!("P-005"));
    let revisions = app
        .get(&admin, &format!("{API}/parts/revisions?limit=1"))
        .await;
    assert_eq!(
        (
            &revisions["items"][0]["revision"],
            &revisions["items"][0]["note"]
        ),
        (&json!(2), &json!("rename"))
    );
    let cursor = revisions["next_cursor"].as_str().unwrap();
    let rest = app
        .get(&admin, &format!("{API}/parts/revisions?cursor={cursor}"))
        .await;
    assert_eq!(rest["items"][0]["revision"], json!(1));
    assert_eq!(rest["next_cursor"], Value::Null);
    temp.drop().await;
}

#[tokio::test]
async fn documents_follow_the_spec() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let body = json!({"spec": renamed_spec(), "drop": ["due"]});
    app.ok(&admin, "PUT", &format!("{API}/parts"), Some(body))
        .await;
    let doc = app.get(&admin, &format!("{API}/parts/openapi.json")).await;
    let item = &doc["components"]["schemas"]["XParts"]["properties"];
    assert_eq!(item["color"]["enum"], json!(["red", "blue"]));
    assert!(item.get("name").is_none() && item.get("title").is_some());
    let dynamic =
        serde_json::to_value(omz_platform::dynamic_openapi(&app.state).await.unwrap()).unwrap();
    assert_eq!(
        dynamic["paths"][X]["get"]["operationId"],
        json!("x.parts.list")
    );
    assert!(dynamic["components"]["schemas"]["XParts"]["properties"]["color"].is_object());
    let (status, ts) = app
        .send(&admin, "GET", &format!("{API}/parts/types.ts"), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        ts.as_str()
            .unwrap()
            .contains("color: \"red\" | \"blue\" | null;"),
        "{ts}"
    );
    app.ok(&admin, "DELETE", &format!("{API}/parts"), None)
        .await;
    let dynamic =
        serde_json::to_value(omz_platform::dynamic_openapi(&app.state).await.unwrap()).unwrap();
    assert!(dynamic["paths"].get(X).is_none());
    temp.drop().await;
}

#[tokio::test]
async fn record_permissions_come_from_x_roles() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let reader = user(&["x.parts:read"]);
    assert_eq!(names(&app.get(&reader, X).await).len(), 4);
    assert_eq!(
        app.get(&reader, &format!("{API}/parts")).await["slug"],
        json!("parts")
    );
    app.get(&reader, &format!("{API}/parts/openapi.json")).await;
    let cases = [
        (&reader, "POST", X.to_owned(), StatusCode::FORBIDDEN),
        (&reader, "GET", API.to_owned(), StatusCode::FORBIDDEN),
        (
            &reader,
            "GET",
            format!("{API}/parts/revisions"),
            StatusCode::FORBIDDEN,
        ),
        (
            &Actor::Anonymous,
            "GET",
            X.to_owned(),
            StatusCode::UNAUTHORIZED,
        ),
        (
            &user(&["x.other:read"]),
            "GET",
            format!("{API}/parts/types.ts"),
            StatusCode::FORBIDDEN,
        ),
        (
            &user(&["platform:write"]),
            "DELETE",
            format!("{API}/parts?mode=purge"),
            StatusCode::FORBIDDEN,
        ),
        (
            &user(&["platform:read"]),
            "DELETE",
            format!("{API}/parts"),
            StatusCode::FORBIDDEN,
        ),
    ];
    for (who, method, uri, status) in cases {
        let body = (method == "POST").then(|| json!({"name": "x"}));
        assert_eq!(
            app.status(who, method, &uri, body).await,
            status,
            "{method} {uri}"
        );
    }
    temp.drop().await;
}

#[tokio::test]
async fn archive_hides_restore_returns_and_purge_drops() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let writer = user(&["platform:write", "x.parts:read"]);
    let uri = format!("{API}/parts");
    assert_eq!(
        app.status(&writer, "DELETE", &uri, None).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        app.status(&writer, "GET", X, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.get(&admin, API).await["items"][0]["status"],
        json!("archived")
    );
    let restored = app
        .ok(&admin, "PUT", &uri, Some(json!({"spec": parts_spec()})))
        .await;
    assert_eq!(restored["api"]["status"], json!("live"));
    assert_eq!(names(&app.get(&writer, X).await).len(), 4);
    let purge = format!("{uri}?mode=purge");
    assert_eq!(
        app.status(&admin, "DELETE", &purge, None).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(app.columns("x_parts").await, []);
    assert_eq!(
        app.status(&admin, "GET", &uri, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.status(&admin, "DELETE", &uri, None).await,
        StatusCode::NOT_FOUND
    );
    let actions = app.actions("platform/apis/%").await;
    assert_eq!(
        actions,
        [
            "platform.api.create",
            "platform.api.archive",
            "platform.api.update",
            "platform.api.purge"
        ]
    );
    temp.drop().await;
}

#[tokio::test]
async fn validate_reports_issues_and_planned_changes() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let validate = format!("{API}/_validate");
    let ok = app
        .ok(
            &admin,
            "POST",
            &validate,
            Some(json!({"slug": "parts", "spec": parts_spec()})),
        )
        .await;
    assert_eq!(
        (&ok["ok"], &ok["changes"][0]["op"]),
        (&json!(true), &json!("create_table"))
    );
    let spec = json!({"title": "T", "fields": {"a": {"type": "ref", "to": "nope"}}});
    let bad = app
        .ok(
            &admin,
            "POST",
            &validate,
            Some(json!({"slug": "Bad", "spec": spec})),
        )
        .await;
    assert_eq!(bad["ok"], json!(false));
    let paths: Vec<&str> = bad["issues"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["slug", "fields.a"]);
    let unparsed = app
        .ok(
            &admin,
            "POST",
            &validate,
            Some(json!({"slug": "x", "spec": {"title": 1}})),
        )
        .await;
    assert_eq!(
        (&unparsed["ok"], &unparsed["issues"][0]["path"]),
        (&json!(false), &json!("spec"))
    );
    let reader = user(&["platform:read"]);
    let denied = app
        .status(
            &reader,
            "POST",
            &validate,
            Some(json!({"slug": "x", "spec": {}})),
        )
        .await;
    assert_eq!(denied, StatusCode::FORBIDDEN);
    temp.drop().await;
}

#[tokio::test]
async fn creates_refuse_bad_slugs_specs_bodies_and_duplicates() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let bad_slug = json!({"slug": "Bad", "spec": parts_spec()});
    assert_eq!(
        app.refusal(&admin, "POST", API, bad_slug).await,
        pair(StatusCode::BAD_REQUEST, "invalid_spec")
    );
    let bad_spec = json!({"slug": "x", "spec": {"title": "T", "fields": {}}});
    assert_eq!(
        app.refusal(&admin, "POST", API, bad_spec).await,
        pair(StatusCode::BAD_REQUEST, "invalid_spec")
    );
    app.ok(
        &admin,
        "POST",
        API,
        Some(json!({"slug": "parts", "spec": parts_spec()})),
    )
    .await;
    let twice = json!({"slug": "parts", "spec": parts_spec()});
    assert_eq!(
        app.refusal(&admin, "POST", API, twice).await,
        pair(StatusCode::CONFLICT, "api_exists")
    );
    let unshaped = json!({"slug": "x"});
    assert_eq!(
        app.refusal(&admin, "POST", API, unshaped).await,
        pair(StatusCode::BAD_REQUEST, "invalid_body")
    );
    temp.drop().await;
}

#[tokio::test]
async fn settings_are_typed_and_reset_to_defaults() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let member = user(&["member"]);
    let key = "/api/v1/platform/settings/apis.max_batch_ops";
    let all = app.get(&member, "/api/v1/platform/settings").await;
    let keys: Vec<&str> = all["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["key"].as_str().unwrap())
        .collect();
    assert_eq!(
        keys,
        [
            "workspace.name",
            "layout.home",
            "apis.max_batch_ops",
            "plugins.url_hosts",
            "plugins.max_bundle_mb",
            "docs.blob_store"
        ]
    );
    let set = app.ok(&admin, "PUT", key, Some(json!({"value": 2}))).await;
    assert_eq!((&set["value"], &set["default"]), (&json!(2), &json!(100)));
    assert_eq!(
        app.status(&member, "PUT", key, Some(json!({"value": 3})))
            .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.status(&member, "DELETE", key, None).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.status(&Actor::Anonymous, "GET", key, None).await,
        StatusCode::UNAUTHORIZED
    );
    for value in [json!("many"), json!(0), Value::Null] {
        let status = app
            .status(&admin, "PUT", key, Some(json!({"value": value})))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
    }
    let missing = app
        .status(&admin, "GET", "/api/v1/platform/settings/nope", None)
        .await;
    assert_eq!(missing, StatusCode::NOT_FOUND);
    seeded(&app, &admin).await;
    let create = |name: &str| json!({"op": "create", "data": {"name": name}});
    let ops = json!({"ops": [create("a"), create("b"), create("c")]});
    let batch = format!("{X}/_batch");
    assert_eq!(
        app.status(&admin, "POST", &batch, Some(ops.clone())).await,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        app.ok(&admin, "DELETE", key, None).await["value"],
        json!(100)
    );
    app.ok(&admin, "POST", &batch, Some(ops)).await;
    assert_eq!(app.get(&member, key).await["value"], json!(100));
    assert_eq!(
        app.actions("platform/settings/%").await,
        ["platform.settings.set", "platform.settings.reset"]
    );
    temp.drop().await;
}

#[tokio::test]
async fn refs_may_name_this_api_or_another_live_one() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let spec = |to: &str| json!({"title": "Orders", "fields": {"part": {"type": "ref", "to": to}, "parent": {"type": "ref", "to": "orders"}}});
    let made = app
        .ok(
            &admin,
            "POST",
            API,
            Some(json!({"slug": "orders", "spec": spec("parts")})),
        )
        .await;
    assert_eq!(made["api"]["revision"], json!(1));
    let bolt = app.get(&admin, &format!("{X}?q=bolt&sort=qty")).await["items"][0]["id"].clone();
    let order = app
        .ok(
            &admin,
            "POST",
            "/api/v1/x/orders",
            Some(json!({"part": bolt})),
        )
        .await;
    let child = json!({"part": bolt, "parent": order["id"]});
    app.ok(&admin, "POST", "/api/v1/x/orders", Some(child))
        .await;
    let stray = json!({"part": Uuid::now_v7()});
    let refused = app.refusal(&admin, "POST", "/api/v1/x/orders", stray).await;
    assert_eq!(refused, pair(StatusCode::BAD_REQUEST, "invalid_input"));
    let (status, error) = app
        .send(
            &admin,
            "POST",
            API,
            Some(json!({"slug": "lost", "spec": spec("nope")})),
        )
        .await;
    assert_eq!(
        (status, &error["error"]["message"]),
        (
            StatusCode::BAD_REQUEST,
            &json!("spec: fields.part: to: no config API has the slug nope")
        )
    );
    assert_eq!(
        app.status(&admin, "DELETE", &format!("{API}/parts"), None)
            .await,
        StatusCode::NO_CONTENT
    );
    let late = json!({"slug": "late", "spec": spec("parts")});
    assert_eq!(
        app.refusal(&admin, "POST", API, late).await,
        pair(StatusCode::BAD_REQUEST, "invalid_spec")
    );
    let purge = format!("{API}/parts?mode=purge");
    assert_eq!(
        app.status(&admin, "DELETE", &purge, None).await,
        StatusCode::NO_CONTENT
    );
    let gone = json!({"part": bolt});
    assert_eq!(
        app.refusal(&admin, "POST", "/api/v1/x/orders", gone).await,
        pair(StatusCode::BAD_REQUEST, "invalid_input")
    );
    temp.drop().await;
}

#[tokio::test]
async fn each_setting_is_stored_apart_and_caps_batches() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    app.ok(
        &admin,
        "PUT",
        "/api/v1/platform/settings/apis.max_batch_ops",
        Some(json!({"value": 2})),
    )
    .await;
    let name = app
        .get(&admin, "/api/v1/platform/settings/workspace.name")
        .await;
    assert_eq!(name["value"], json!("Omegastar Zero"));
    let stored: Vec<(String, Value)> =
        sqlx::query_as("SELECT key, value FROM omz.settings ORDER BY key")
            .fetch_all(app.state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(
        stored,
        [("platform.apis.max_batch_ops".to_owned(), json!(2))]
    );
    let create = |name: &str| json!({"op": "create", "data": {"name": name}});
    let batch = format!("{X}/_batch");
    app.ok(
        &admin,
        "POST",
        &batch,
        Some(json!({"ops": [create("a"), create("b")]})),
    )
    .await;
    let three = json!({"ops": [create("c"), create("d"), create("e")]});
    let (status, error) = app.send(&admin, "POST", &batch, Some(three)).await;
    assert_eq!(
        (status, &error["error"]["message"]),
        (StatusCode::BAD_REQUEST, &json!("ops: must hold 1-2 ops"))
    );
    temp.drop().await;
}

#[tokio::test]
async fn queries_page_with_a_cursor_and_refuse_json_sorts() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    seeded(&app, &admin).await;
    let query = format!("{X}/_query");
    let first = app
        .ok(
            &admin,
            "POST",
            &query,
            Some(json!({"where": [], "sort": "qty", "limit": 3})),
        )
        .await;
    assert_eq!(names(&first), ["nut", "bolt", "bolt cap"]);
    let cursor = first["next_cursor"].as_str().unwrap();
    let rest = app
        .ok(
            &admin,
            "POST",
            &query,
            Some(json!({"where": [], "sort": "qty", "cursor": cursor})),
        )
        .await;
    assert_eq!(
        (names(&rest), &rest["next_cursor"]),
        (vec!["washer"], &Value::Null)
    );
    let spec = json!({"title": "Notes", "fields": {"body": {"type": "text"}, "data": {"type": "json"}, "tags": {"type": "array", "items": {"type": "string"}}}});
    app.ok(
        &admin,
        "POST",
        API,
        Some(json!({"slug": "notes", "spec": spec})),
    )
    .await;
    for sort in ["data", "-tags", "nope"] {
        let body = json!({"where": [], "sort": sort});
        let refused = app
            .refusal(&admin, "POST", "/api/v1/x/notes/_query", body)
            .await;
        assert_eq!(
            refused,
            pair(StatusCode::BAD_REQUEST, "invalid_input"),
            "{sort}"
        );
    }
    app.ok(
        &admin,
        "POST",
        "/api/v1/x/notes/_query",
        Some(json!({"where": [], "sort": "-body"})),
    )
    .await;
    temp.drop().await;
}

#[tokio::test]
async fn the_docs_blob_store_takes_pg_or_fs() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let store = "/api/v1/platform/settings/docs.blob_store";
    let fs = app
        .ok(&admin, "PUT", store, Some(json!({"value": "fs"})))
        .await;
    assert_eq!((&fs["value"], &fs["default"]), (&json!("fs"), &json!("pg")));
    let s3 = app
        .status(&admin, "PUT", store, Some(json!({"value": "s3"})))
        .await;
    assert_eq!(s3, StatusCode::BAD_REQUEST);
    let stored: Option<Value> = sqlx::query_scalar("SELECT value FROM omz.settings WHERE key = $1")
        .bind("platform.docs.blob_store")
        .fetch_optional(app.state.db().unwrap().pool())
        .await
        .unwrap();
    assert_eq!(stored, Some(json!("fs")));
    temp.drop().await;
}
