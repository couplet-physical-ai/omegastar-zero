//! Plugins: registering, versions from bundles and URLs, serving bundle files, audiences and layout inputs.
use std::io::{Cursor, Write};

use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router, serve};
use flate2::Compression;
use flate2::write::GzEncoder;
use omz_core::Actor;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use zip::write::SimpleFileOptions;

use crate::apis::pair;
use crate::harness::{App, TempDb, ada, ada_key, app, user};

const PLUGINS: &str = "/api/v1/platform/plugins";
const BOARD: &str = "/api/v1/platform/plugins/acme.board";
const VERSIONS: &str = "/api/v1/platform/plugins/acme.board/versions";

fn manifest() -> Value {
    json!({
        "version": "1.0.0",
        "remote": {"name": "acme_board"},
        "exposes": {"./Board": {"kind": "page"}},
        "contributes": {
            "spaces": [{"id": "acme", "name": "Acme", "home": "main"}],
            "pages": [{"id": "main", "title": "Board", "component": "./Board"}],
            "nav": [{"space": "acme", "page": "main", "label": "Board"}]
        }
    })
}

fn tgz(files: &[(&str, Vec<u8>)]) -> Vec<u8> {
    let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
    for (path, bytes) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(u64::try_from(bytes.len()).unwrap());
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, path, bytes.as_slice())
            .unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, bytes) in files {
        writer
            .start_file(*path, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

/// A `multipart/form-data` body holding `bytes` in the field `field`.
fn form(field: &str, bytes: &[u8]) -> (&'static str, Vec<u8>) {
    let mut body = format!(
        "--b0undary\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"bundle.zip\"\r\n\
         Content-Type: application/zip\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(bytes);
    body.extend_from_slice(b"\r\n--b0undary--\r\n");
    ("multipart/form-data; boundary=b0undary", body)
}

async fn upload(app: &App, who: &Actor, body: (&str, Vec<u8>)) -> (StatusCode, Value) {
    let (status, _, bytes) = app.raw(who, "POST", VERSIONS, Some(body)).await;
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn file_status(app: &App, who: &Actor, path: &str) -> StatusCode {
    app.raw(who, "GET", &format!("/plugins/acme.board/{path}"), None)
        .await
        .0
}

fn first_bundle() -> Vec<u8> {
    let manifest = serde_json::to_vec(&manifest()).unwrap();
    tgz(&[
        ("dist/omegastar-plugin.json", manifest),
        ("dist/remoteEntry.js", b"export const x = 1;".to_vec()),
    ])
}

async fn registered(app: &App, admin: &Actor) {
    let made = app
        .ok(admin, "PUT", BOARD, Some(json!({"name": "Board"})))
        .await;
    assert_eq!(
        (
            &made["enabled"],
            &made["current_version"],
            &made["versions"]
        ),
        (&json!(false), &Value::Null, &json!([]))
    );
}

#[tokio::test]
async fn bundles_are_versioned() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    registered(&app, &admin).await;
    let refused = app
        .refusal(&admin, "PATCH", BOARD, json!({"enabled": true}))
        .await;
    assert_eq!(refused, pair(StatusCode::CONFLICT, "no_version"));
    let (status, first) = upload(&app, &admin, ("application/gzip", first_bundle())).await;
    assert_eq!(
        (status, &first["version"], &first["warnings"]),
        (StatusCode::CREATED, &json!("1.0.0"), &json!([]))
    );
    let (status, again) = upload(&app, &admin, ("application/gzip", first_bundle())).await;
    assert_eq!(
        (status, &again["error"]["code"]),
        (StatusCode::CONFLICT, &json!("version_exists"))
    );
    let bare = zip(&[("main.js", b"1")]);
    let (status, second) = upload(&app, &admin, form("bundle", &bare)).await;
    assert_eq!(
        (status, &second["version"]),
        (StatusCode::CREATED, &json!("r2"))
    );
    let warnings: Vec<&str> = second["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w.as_str().unwrap())
        .collect();
    assert!(
        warnings[0].contains("no remoteEntry.js") && warnings[1].starts_with("no exposes"),
        "{second}"
    );
    let shown = app.get(&admin, BOARD).await;
    let versions: Vec<&str> = shown["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["version"].as_str().unwrap())
        .collect();
    assert_eq!(
        (versions, &shown["current_version"]),
        (vec!["r2", "1.0.0"], &json!("r2"))
    );
    assert_eq!(
        (&shown["versions"][0]["source"], &shown["contributes"]),
        (&json!({"kind": "upload"}), &json!({}))
    );
    let patch =
        json!({"enabled": true, "current_version": "1.0.0", "audience": {"roles": ["builder"]}});
    let patched = app.ok(&admin, "PATCH", BOARD, Some(patch)).await;
    assert_eq!(
        (
            &patched["enabled"],
            &patched["contributes"]["pages"][0]["id"]
        ),
        (&json!(true), &json!("main"))
    );
    let unknown = json!({"current_version": "9"});
    assert_eq!(
        app.refusal(&admin, "PATCH", BOARD, unknown).await,
        pair(StatusCode::BAD_REQUEST, "invalid_input")
    );
    assert_eq!(
        app.get(&admin, BOARD).await["current_version"],
        json!("1.0.0")
    );
    let actions = app.actions("platform/plugins/%").await;
    let want = [
        "platform.plugin.put",
        "platform.plugin.version_add",
        "platform.plugin.version_add",
        "platform.plugin.update",
    ];
    assert_eq!(actions, want);
    temp.drop().await;
}

#[tokio::test]
async fn only_a_version_that_is_not_current_is_deleted() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    registered(&app, &admin).await;
    let (status, _) = upload(&app, &admin, ("application/gzip", first_bundle())).await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = upload(&app, &admin, form("bundle", &zip(&[("main.js", b"1")]))).await;
    assert_eq!(status, StatusCode::CREATED);
    let patch = json!({"current_version": "1.0.0"});
    app.ok(&admin, "PATCH", BOARD, Some(patch)).await;
    let current = app
        .refusal(&admin, "DELETE", &format!("{VERSIONS}/1.0.0"), Value::Null)
        .await;
    assert_eq!(current, pair(StatusCode::CONFLICT, "version_current"));
    let member = user(&["member"]);
    let (status, _, _) = app
        .raw(&member, "DELETE", &format!("{VERSIONS}/r2"), None)
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = app
        .raw(&admin, "DELETE", &format!("{VERSIONS}/r2"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = app
        .raw(&admin, "DELETE", &format!("{VERSIONS}/r2"), None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let left = app.get(&admin, BOARD).await;
    assert_eq!(
        (
            &left["versions"][0]["version"],
            left["versions"].as_array().map(Vec::len)
        ),
        (&json!("1.0.0"), Some(1))
    );
    let files: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.platform_plugin_files WHERE plugin_id = 'acme.board' AND version = 'r2'",
    )
    .fetch_one(app.state.db().unwrap().pool())
    .await
    .unwrap();
    assert_eq!(files, 0);
    let actions = app.actions("platform/plugins/%").await;
    assert_eq!(
        actions.last().map(String::as_str),
        Some("platform.plugin.version_delete")
    );
    temp.drop().await;
}

/// `acme.board` at version 1.0.0, enabled for the `builder` role; its ingest answer.
async fn published(app: &App, admin: &Actor) -> Value {
    registered(app, admin).await;
    let (status, ingest) = upload(app, admin, ("application/gzip", first_bundle())).await;
    assert_eq!(status, StatusCode::CREATED);
    let patch = json!({"enabled": true, "audience": {"roles": ["builder"]}});
    app.ok(admin, "PATCH", BOARD, Some(patch)).await;
    ingest
}

#[tokio::test]
async fn a_plugin_reaches_only_people_with_the_permissions_it_requires() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    registered(&app, &admin).await;
    let mut needs = manifest();
    needs["requires"] = json!(["x.tasks:read", "x.tasks:write"]);
    let bundle = tgz(&[
        ("omegastar-plugin.json", serde_json::to_vec(&needs).unwrap()),
        ("remoteEntry.js", b"export const x = 1;".to_vec()),
    ]);
    let (status, _) = upload(&app, &admin, ("application/gzip", bundle)).await;
    assert_eq!(status, StatusCode::CREATED);
    let patch = json!({"enabled": true, "audience": {"everyone": true}});
    app.ok(&admin, "PATCH", BOARD, Some(patch)).await;
    let plugins_for = |roles: &'static [&'static str]| {
        let app = &app;
        async move {
            app.get(&user(roles), "/api/v1/platform/layout").await["plugins"]
                .as_array()
                .unwrap()
                .len()
        }
    };
    assert_eq!(plugins_for(&["member"]).await, 0);
    assert_eq!(plugins_for(&["member", "x.tasks:read"]).await, 0);
    assert_eq!(
        plugins_for(&["member", "x.tasks:read", "x.tasks:write"]).await,
        1
    );
    assert_eq!(plugins_for(&["admin"]).await, 1);
    temp.drop().await;
}

#[tokio::test]
async fn bundle_files_are_served_to_the_plugins_audience() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    published(&app, &admin).await;
    let builder = user(&["builder"]);
    let (status, headers, body) = app
        .raw(&builder, "GET", "/plugins/acme.board/remoteEntry.js", None)
        .await;
    assert_eq!(
        (status, body.as_slice()),
        (StatusCode::OK, b"export const x = 1;".as_slice())
    );
    assert_eq!(headers["content-type"], "text/javascript; charset=utf-8");
    let member = user(&["member"]);
    assert_eq!(
        file_status(&app, &member, "remoteEntry.js").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        file_status(&app, &admin, "main.js").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        file_status(&app, &admin, "omegastar-plugin.json").await,
        StatusCode::OK
    );
    let bare = zip(&[("main.js", b"1")]);
    upload(&app, &admin, form("file", &bare)).await;
    assert_eq!(file_status(&app, &builder, "main.js").await, StatusCode::OK);
    assert_eq!(
        file_status(&app, &builder, "remoteEntry.js").await,
        StatusCode::NOT_FOUND
    );
    app.ok(&admin, "PATCH", BOARD, Some(json!({"enabled": false})))
        .await;
    assert_eq!(
        file_status(&app, &builder, "main.js").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(file_status(&app, &admin, "main.js").await, StatusCode::OK);
    assert_eq!(
        app.status(&admin, "DELETE", BOARD, None).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        file_status(&app, &admin, "main.js").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.status(&admin, "DELETE", BOARD, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.actions("platform/plugins/%")
            .await
            .last()
            .map(String::as_str),
        Some("platform.plugin.delete")
    );
    temp.drop().await;
}

#[tokio::test]
async fn enabled_plugins_join_the_layout_of_people_they_reach() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let ingest = published(&app, &admin).await;
    let builder = user(&["builder"]);
    let inputs = app.get(&builder, "/api/v1/platform/layout").await;
    let plugin = &inputs["plugins"][0];
    let digest = ingest["digest"].as_str().unwrap();
    let short: String = digest.chars().take(12).collect();
    let entry = format!("/plugins/acme.board/remoteEntry.js?v={short}");
    assert_eq!(
        plugin["remote"],
        json!({"name": "acme_board", "entry": entry})
    );
    assert_eq!(
        (&plugin["version"], &plugin["status"], &plugin["digest"]),
        (&json!("1.0.0"), &json!("installed"), &json!(digest))
    );
    assert_eq!(plugin["exposes"], manifest()["exposes"]);
    let resolved = app.get(&builder, "/api/v1/platform/layout/resolved").await;
    assert_eq!(
        resolved["spaces"][0]["home"],
        json!("plugin:acme.board/main")
    );
    assert_eq!(
        resolved["pages"]["plugin:acme.board/main"]["component"],
        json!("plugin:acme.board/Board")
    );
    let member = user(&["member"]);
    assert_eq!(
        app.get(&member, "/api/v1/platform/layout").await["plugins"],
        json!([])
    );
    assert_eq!(
        app.get(&member, PLUGINS).await,
        json!({"items": [], "next_cursor": null})
    );
    assert_eq!(
        app.status(&member, "GET", BOARD, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.get(&builder, PLUGINS).await["items"][0]["id"],
        json!("acme.board")
    );
    assert_eq!(
        app.get(&builder, BOARD).await["current_version"],
        json!("1.0.0")
    );
    let all = app.get(&admin, PLUGINS).await;
    assert_eq!(all["items"].as_array().unwrap().len(), 1);
    let renamed = json!({"remote": {"entry": "x/remote.js"}, "exposes": {}});
    let bundle = tgz(&[
        (
            "omegastar-plugin.json",
            serde_json::to_vec(&renamed).unwrap(),
        ),
        ("x/remote.js", b"1".to_vec()),
    ]);
    let (_, second) = upload(&app, &admin, ("application/gzip", bundle)).await;
    let plugin = &app.get(&builder, "/api/v1/platform/layout").await["plugins"][0];
    assert_eq!(plugin["remote"]["name"], json!("acme_board"));
    assert!(
        plugin["remote"]["entry"]
            .as_str()
            .unwrap()
            .starts_with("/plugins/acme.board/x/remote.js?v=")
    );
    assert_eq!(
        (
            &plugin["version"],
            &second["warnings"].as_array().unwrap().len()
        ),
        (&json!("r2"), &1)
    );
    temp.drop().await;
}

#[tokio::test]
async fn plugin_ids_names_and_admin_rights_are_checked() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    let names = [
        ("Acme", "Board"),
        ("acme", "Board"),
        ("acme.b.c.d.e", "Board"),
        ("acme.board", " "),
    ];
    for (id, name) in names {
        let refused = app
            .refusal(
                &admin,
                "PUT",
                &format!("{PLUGINS}/{id}"),
                json!({"name": name}),
            )
            .await;
        assert_eq!(
            refused,
            pair(StatusCode::BAD_REQUEST, "invalid_spec"),
            "{id}"
        );
    }
    let builder = user(&["builder", "platform:write"]);
    assert_eq!(
        app.status(&builder, "PUT", BOARD, Some(json!({"name": "B"})))
            .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        upload(&app, &admin, ("application/gzip", first_bundle()))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.status(&admin, "PATCH", BOARD, Some(json!({}))).await,
        StatusCode::NOT_FOUND
    );
    registered(&app, &admin).await;
    let renamed = app
        .ok(
            &admin,
            "PUT",
            BOARD,
            Some(json!({"name": "Big board", "icon": "grid"})),
        )
        .await;
    assert_eq!(
        (&renamed["name"], &renamed["icon"]),
        (&json!("Big board"), &json!("grid"))
    );
    assert_eq!(
        upload(&app, &builder, ("application/gzip", first_bundle()))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.status(&builder, "PATCH", BOARD, Some(json!({"enabled": false})))
            .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.status(&builder, "DELETE", BOARD, None).await,
        StatusCode::FORBIDDEN
    );
    for uri in [PLUGINS, BOARD] {
        let status = app.status(&Actor::Anonymous, "GET", uri, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(
        file_status(&app, &Actor::Anonymous, "remoteEntry.js").await,
        StatusCode::NOT_FOUND
    );
    temp.drop().await;
}

#[tokio::test]
async fn bad_uploads_are_refused_and_store_nothing() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    registered(&app, &admin).await;
    let bad_manifest = tgz(&[("omegastar-plugin.json", b"{\"version\": 1}".to_vec())]);
    let bad_version = tgz(&[("omegastar-plugin.json", br#"{"version": "../1"}"#.to_vec())]);
    let uploads = [
        (
            ("application/octet-stream", b"not an archive".to_vec()),
            "invalid_spec",
        ),
        (("application/gzip", bad_manifest), "invalid_spec"),
        (("application/gzip", bad_version), "invalid_spec"),
        (form("other", b"x"), "invalid_input"),
        (
            ("multipart/form-data; boundary=zz", b"garbage".to_vec()),
            "invalid_input",
        ),
    ];
    for (body, code) in uploads {
        let (status, error) = upload(&app, &admin, body).await;
        assert_eq!(
            (status, &error["error"]["code"]),
            (StatusCode::BAD_REQUEST, &json!(code)),
            "{error}"
        );
    }
    let big = tgz(&[("a.js", vec![7; 1_100_000])]);
    app.ok(
        &admin,
        "PUT",
        "/api/v1/platform/settings/plugins.max_bundle_mb",
        Some(json!({"value": 1})),
    )
    .await;
    let (status, error) = upload(&app, &admin, ("application/gzip", big)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        error["error"]["message"]
            .as_str()
            .unwrap()
            .contains("max_bundle_mb"),
        "{error}"
    );
    assert_eq!(app.get(&admin, BOARD).await["versions"], json!([]));
    assert_eq!(
        app.actions("platform/plugins/%").await,
        ["platform.plugin.put"]
    );
    temp.drop().await;
}

#[tokio::test]
async fn remote_urls_follow_the_host_setting() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    registered(&app, &admin).await;
    let url = "https://cdn.example.com/acme/remoteEntry.js";
    let with_manifest = json!({"url": url, "manifest": manifest()});
    let added = app.ok(&admin, "POST", VERSIONS, Some(with_manifest)).await;
    assert_eq!(
        (&added["version"], &added["warnings"]),
        (&json!("1.0.0"), &json!([]))
    );
    app.ok(
        &admin,
        "PATCH",
        BOARD,
        Some(json!({"enabled": true, "audience": {"everyone": true}})),
    )
    .await;
    let plugin = &app.get(&user(&[]), "/api/v1/platform/layout").await["plugins"][0];
    assert_eq!(
        (
            &plugin["remote"]["entry"],
            &plugin["exposes"]["./Board"]["kind"]
        ),
        (&json!(url), &json!("page"))
    );
    let shown = app.get(&admin, BOARD).await;
    assert_eq!(
        shown["versions"][0]["source"],
        json!({"kind": "url", "url": url})
    );
    let hosts = json!({"value": ["plugins.example.org", "127.0.0.1"]});
    app.ok(
        &admin,
        "PUT",
        "/api/v1/platform/settings/plugins.url_hosts",
        Some(hosts),
    )
    .await;
    let refusals = [
        json!({"url": url}),
        json!({"url": "ftp://plugins.example.org/x.js"}),
        json!({"url": "https:///x.js"}),
    ];
    for body in refusals {
        assert_eq!(
            app.refusal(&admin, "POST", VERSIONS, body.clone()).await,
            pair(StatusCode::BAD_REQUEST, "invalid_input"),
            "{body}"
        );
    }
    let unreachable = json!({"url": "http://127.0.0.1:9/acme/remoteEntry.js"});
    let fetched = app.ok(&admin, "POST", VERSIONS, Some(unreachable)).await;
    assert_eq!(fetched["version"], json!("r2"));
    assert!(
        fetched["warnings"][0]
            .as_str()
            .unwrap()
            .starts_with("no manifest read next to the entry"),
        "{fetched}"
    );
    let current = app.get(&admin, BOARD).await;
    assert_eq!(
        (&current["current_version"], &current["contributes"]),
        (&json!("r2"), &json!({}))
    );
    temp.drop().await;
}

#[tokio::test]
async fn manifests_are_read_next_to_a_remote_entry() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = Router::new().route(
        "/acme/omegastar-plugin.json",
        get(|| async { Json(manifest()) }),
    );
    tokio::spawn(async move { serve(listener, served).await.unwrap() });
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    registered(&app, &admin).await;
    let read = json!({"url": format!("http://127.0.0.1:{port}/acme/remoteEntry.js")});
    let added = app.ok(&admin, "POST", VERSIONS, Some(read)).await;
    assert_eq!(
        (&added["version"], &added["warnings"]),
        (&json!("1.0.0"), &json!([]))
    );
    assert_eq!(
        app.get(&admin, BOARD).await["contributes"],
        manifest()["contributes"]
    );
    let missing = json!({"url": format!("http://127.0.0.1:{port}/other/remoteEntry.js")});
    let fallback = app.ok(&admin, "POST", VERSIONS, Some(missing)).await;
    assert_eq!(fallback["version"], json!("r2"));
    let warning = fallback["warnings"][0].as_str().unwrap();
    assert!(warning.contains("HTTP 404"), "{warning}");
    temp.drop().await;
}

#[tokio::test]
async fn a_group_audience_reaches_its_members_and_their_keys() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let admin = user(&["admin"]);
    published(&app, &admin).await;
    let patch = json!({"audience": {"groups": ["/departments/engineering"]}});
    app.ok(&admin, "PATCH", BOARD, Some(patch)).await;
    for actor in [ada(), ada_key()] {
        let listed = app.get(&actor, PLUGINS).await;
        assert_eq!(listed["items"][0]["id"], json!("acme.board"), "{actor:?}");
        assert_eq!(app.status(&actor, "GET", BOARD, None).await, StatusCode::OK);
        assert_eq!(
            file_status(&app, &actor, "remoteEntry.js").await,
            StatusCode::OK
        );
        let inputs = app.get(&actor, "/api/v1/platform/layout").await;
        assert_eq!(inputs["plugins"][0]["id"], json!("acme.board"), "{actor:?}");
    }
    let builder = user(&["builder"]);
    assert_eq!(
        app.get(&builder, PLUGINS).await,
        json!({"items": [], "next_cursor": null})
    );
    assert_eq!(
        app.status(&builder, "GET", BOARD, None).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.get(&builder, "/api/v1/platform/layout").await["plugins"],
        json!([])
    );
    temp.drop().await;
}

#[tokio::test]
async fn hosted_plugins_register_switch_and_go() {
    let Some(temp) = TempDb::create().await else {
        return;
    };
    let app = app(&temp.url).await;
    let hosted = |version: &str| omz_platform::HostedPlugin {
        id: "service.hello".into(),
        name: "Hello".into(),
        description: "A service module".into(),
        entry: format!("/modules/hello/ui/remoteEntry.js?v={version}"),
        version: version.into(),
        manifest: serde_json::from_value(manifest()).unwrap(),
        audience: omz_platform::Audience {
            roles: vec!["hello:read".into()],
            ..omz_platform::Audience::default()
        },
    };
    omz_platform::register_hosted(&app.state, &hosted("1.0.0"))
        .await
        .unwrap();
    omz_platform::register_hosted(&app.state, &hosted("1.0.0"))
        .await
        .unwrap();
    omz_platform::register_hosted(&app.state, &hosted("1.1.0"))
        .await
        .unwrap();
    let reader = user(&["hello:read"]);
    let inputs = app.get(&reader, "/api/v1/platform/layout").await;
    assert_eq!(
        inputs["plugins"][0]["remote"]["entry"],
        json!("/modules/hello/ui/remoteEntry.js?v=1.1.0")
    );
    assert_eq!(inputs["plugins"][0]["version"], json!("1.1.0"));
    let other = user(&["people:read"]);
    let none = app.get(&other, "/api/v1/platform/layout").await;
    assert_eq!(none["plugins"], json!([]));
    let admin = user(&["admin"]);
    let listed = app
        .get(&admin, "/api/v1/platform/plugins/service.hello")
        .await;
    assert_eq!(listed["enabled"], json!(true));
    assert_eq!(listed["description"], json!("A service module"));
    assert_eq!(listed["versions"].as_array().unwrap().len(), 2);
    omz_platform::set_hosted_state(&app.state, "service.hello", omz_core::ModuleState::Disabled)
        .await
        .unwrap();
    let off = app.get(&reader, "/api/v1/platform/layout").await;
    assert_eq!(off["plugins"], json!([]));
    omz_platform::set_hosted_state(&app.state, "service.hello", omz_core::ModuleState::Enabled)
        .await
        .unwrap();
    let on = app.get(&reader, "/api/v1/platform/layout").await;
    assert_eq!(on["plugins"][0]["id"], json!("service.hello"));
    omz_platform::remove_hosted(&app.state, "service.hello")
        .await
        .unwrap();
    assert_eq!(
        app.status(
            &admin,
            "GET",
            "/api/v1/platform/plugins/service.hello",
            None
        )
        .await,
        StatusCode::NOT_FOUND
    );
    temp.drop().await;
}
