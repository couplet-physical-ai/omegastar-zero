//! Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL` (such as `http://127.0.0.1:8180/kc`),
//! `OMZ_TEST_KEYCLOAK_ADMIN_USER`, `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set.
//! It recreates the realm `dev-identity` and deletes it at the end.
//! With `OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS` set, the realm name ends in the process id,
//! so parallel runs such as cargo-mutants jobs do not share a realm.

use std::collections::BTreeMap;
use std::env;
use std::process;

use axum::Router;
use axum::http::header::{LOCATION, SET_COOKIE};
use axum::http::{Method, StatusCode};
use omz_core::config::{Secret, Service};
use omz_core::{AppState, Config, Error, settings};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bootstrap::GOOGLE_SETTING;
use crate::kc::{
    Enabled, Keycloak, NewUser, PasswordKind, REALM_SETTING, SECRET_SETTING, UserPatch,
};
use crate::testing::{TempDb, app, call, people, state_with};
use crate::{GoogleSso, bootstrap, configure_google, reconfigure, set_public_url};

fn realm() -> String {
    if env::var_os("OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS").is_some() {
        format!("dev-identity-{}", process::id())
    } else {
        "dev-identity".to_owned()
    }
}

const PUBLIC: &str = "https://work.example.com";
const PASSWORD: &str = "correct horse battery staple";

fn config() -> Option<Config> {
    let url = env::var("OMZ_TEST_KEYCLOAK_URL").ok()?;
    let user = env::var("OMZ_TEST_KEYCLOAK_ADMIN_USER").ok()?;
    let password = env::var("OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD").ok()?;
    Some(Config {
        keycloak: Service {
            url: Some(url),
            admin_user: Some(user),
            admin_password: Some(Secret::new(password)),
        },
        ..Config::default()
    })
}

async fn drop_realm(state: &AppState) {
    let kc = Keycloak::master(state, realm()).await.unwrap();
    match kc
        .send(kc.request(Method::DELETE, kc.url(&[]).unwrap()), "realm")
        .await
    {
        Ok(_) | Err(Error::NotFound { .. }) => {}
        Err(error) => panic!("cannot delete realm {}: {error:?}", realm()),
    }
}

#[tokio::test]
async fn bootstrap_sign_in_and_access_api_against_keycloak() {
    let Some(config) = config() else {
        eprintln!("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set");
        return;
    };
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = state_with(config, &db, vec![crate::spec(), people()]).await;
    let pool = state.db().unwrap().pool();
    settings::set(pool, REALM_SETTING, &realm()).await.unwrap();
    drop_realm(&state).await;

    bootstrap(&state).await.unwrap();
    let secret: String = settings::get(pool, SECRET_SETTING).await.unwrap().unwrap();
    set_public_url(&state, &format!("{PUBLIC}/")).await.unwrap();
    add_stray_composite(&state).await;
    bootstrap(&state).await.unwrap();
    let again: Option<String> = settings::get(pool, SECRET_SETTING).await.unwrap();
    assert_eq!(
        again.as_deref(),
        Some(secret.as_str()),
        "bootstrap keeps the client secret"
    );
    set_public_url(&state, &format!("{PUBLIC}/")).await.unwrap();
    let kc = Keycloak::new(&state).await.unwrap();
    assert_eq!(
        format!("{kc:?}"),
        format!(
            "Keycloak {{ base: {:?}, realm: {:?}, .. }}",
            env::var("OMZ_TEST_KEYCLOAK_URL").unwrap(),
            realm()
        )
    );
    check_realm(&kc).await;

    let app = app(&state);
    check_client_and_profile(&kc).await;
    let ada = users(&kc).await;
    update_user(&kc, ada).await;
    let cookie = user_login(&app, ada).await;
    password_and_enabled(&kc, &app, ada).await;
    let admin = admin_session(&kc, &app).await;
    roles(&app, &admin).await;
    user_role_changes(&kc, &app, &admin, (ada, &cookie)).await;
    update_custom_role(&app, &admin, &cookie).await;
    delete_custom_role(&kc, &app, &admin, ada).await;
    key_on_access_api(&app, &admin, ada).await;
    let group = groups(&kc, &app, &admin).await;
    members(&kc, &app, &admin, ada, group.clone()).await;
    group_roles(&app, &admin, (ada, &cookie), &group.1).await;
    delete_group(&app, &admin, &group.1).await;
    google(&state, &kc, &app).await;
    google_state_comes_from_keycloak(&state, &app).await;
    audited(&state).await;

    drop_realm(&state).await;
    db.drop().await;
}

/// A composite bootstrap does not plan, which the next bootstrap must remove.
async fn add_stray_composite(state: &AppState) {
    let kc = Keycloak::master(state, realm()).await.unwrap();
    let reps = kc.role_reps(&["access:read".to_owned()]).await.unwrap();
    let url = kc.url(&["roles", "member", "composites"]).unwrap();
    kc.send(kc.request(Method::POST, url).json(&reps), "role")
        .await
        .unwrap();
}

async fn check_realm(kc: &Keycloak) {
    let rep: Value = kc.get_json(kc.url(&[]).unwrap(), "realm").await.unwrap();
    assert_eq!(
        rep["attributes"]["frontendUrl"],
        json!(format!("{PUBLIC}/kc"))
    );
    let mut url = kc.url(&["roles"]).unwrap();
    url.query_pairs_mut().append_pair("max", "1000");
    let roles: Vec<Value> = kc.get_json(url, "role").await.unwrap();
    let names: Vec<&str> = roles.iter().filter_map(|r| r["name"].as_str()).collect();
    for name in [
        "admin",
        "member",
        "guest",
        "access:admin",
        "people:read",
        "people:write",
    ] {
        assert!(names.contains(&name), "missing role {name} in {names:?}");
    }
    let member: Vec<Value> = kc
        .get_json(kc.url(&["roles", "member", "composites"]).unwrap(), "role")
        .await
        .unwrap();
    let mut composites: Vec<&str> = member.iter().filter_map(|r| r["name"].as_str()).collect();
    composites.sort_unstable();
    assert_eq!(composites, ["people:read"]);
    let default_role = format!("default-roles-{}", realm());
    let defaults: Vec<Value> = kc
        .get_json(
            kc.url(&["roles", &default_role, "composites"]).unwrap(),
            "role",
        )
        .await
        .unwrap();
    let mut defaults: Vec<&str> = defaults.iter().filter_map(|r| r["name"].as_str()).collect();
    defaults.sort_unstable();
    assert_eq!(
        defaults,
        [
            "manage-account",
            "member",
            "offline_access",
            "uma_authorization",
            "view-profile"
        ]
    );
}

async fn check_client_and_profile(kc: &Keycloak) {
    let client: Vec<Value> = kc
        .get_json(kc.url(&["clients"]).unwrap(), "client")
        .await
        .unwrap();
    let ours = client
        .iter()
        .find(|c| c["clientId"] == json!("omz-server"))
        .unwrap();
    assert_eq!(ours["rootUrl"], json!(PUBLIC));
    assert_eq!(
        ours["redirectUris"].as_array().unwrap().len(),
        2,
        "{:?}",
        ours["redirectUris"]
    );
    let id = ours["id"].as_str().unwrap();
    let optional: Vec<Value> = kc
        .get_json(
            kc.url(&["clients", id, "optional-client-scopes"]).unwrap(),
            "client",
        )
        .await
        .unwrap();
    let mut optional: Vec<&str> = optional.iter().filter_map(|s| s["name"].as_str()).collect();
    optional.sort_unstable();
    assert_eq!(optional, ["kc-admin-api", "offline_access"]);
    let profile: Value = kc
        .get_json(kc.url(&["users", "profile"]).unwrap(), "user profile")
        .await
        .unwrap();
    assert_eq!(profile["unmanagedAttributePolicy"], json!("ENABLED"));
    let attributes = profile["attributes"].as_array().unwrap();
    let count = |name: &str| {
        attributes
            .iter()
            .filter(|a| a["name"] == json!(name))
            .count()
    };
    assert_eq!(
        (count("photo_version"), count("pronouns"), count("title")),
        (1, 1, 1)
    );
    let groups = kc.list_groups().await.unwrap();
    let paths: Vec<&str> = groups.iter().map(|g| g.path.as_str()).collect();
    assert_eq!(paths, ["/departments", "/teams"]);
}

fn new_user(email: &str) -> NewUser {
    NewUser {
        email: email.to_owned(),
        first_name: "Ada".to_owned(),
        last_name: "Lovelace".to_owned(),
        password: Some(Secret::new(PASSWORD)),
        temporary_password: PasswordKind::Permanent,
        enabled: Enabled::Yes,
        attributes: BTreeMap::from([
            ("title".to_owned(), vec!["Engineer".to_owned()]),
            ("phone".to_owned(), vec!["+1 555 0100".to_owned()]),
        ]),
    }
}

async fn login(app: &Router, email: &str, password: &str) -> (StatusCode, Option<String>, Value) {
    let body = json!({"email": email, "password": password});
    let (status, headers, answer) =
        call(app, Method::POST, "/api/auth/login", &[], Some(body)).await;
    let cookie = headers.get(SET_COOKIE).map(|value| {
        value
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned()
    });
    (status, cookie, answer)
}

async fn users(kc: &Keycloak) -> Uuid {
    let ada = kc.create_user(&new_user("ada@example.com")).await.unwrap();
    assert!(matches!(
        kc.create_user(&new_user("ada@example.com")).await,
        Err(Error::Conflict { .. })
    ));
    let user = kc.get_user(ada).await.unwrap();
    assert_eq!(
        (user.email.as_str(), user.display_name().as_str()),
        ("ada@example.com", "Ada Lovelace")
    );
    assert!(user.enabled);
    assert_eq!(user.attributes["title"], ["Engineer"]);
    ada
}

async fn update_user(kc: &Keycloak, ada: Uuid) {
    let patch = UserPatch {
        first_name: Some("Augusta".to_owned()),
        attributes: Some(BTreeMap::from([
            ("title".to_owned(), vec!["Analyst".to_owned()]),
            ("phone".to_owned(), vec![]),
        ])),
        ..UserPatch::default()
    };
    kc.update_user(ada, &patch).await.unwrap();
    let user = kc.get_user(ada).await.unwrap();
    assert_eq!(user.first_name, "Augusta");
    assert_eq!(
        user.attributes.get("title").map(Vec::as_slice),
        Some(&["Analyst".to_owned()][..])
    );
    assert!(!user.attributes.contains_key("phone"));
    let found = kc.list_users(Some("ada@example"), 0, 10).await.unwrap();
    assert_eq!(found.iter().map(|u| u.id).collect::<Vec<_>>(), [ada]);
    assert_eq!(kc.list_users(Some("nobody@"), 0, 10).await.unwrap(), []);
    assert_eq!(kc.list_users(None, 1, 10).await.unwrap(), []);
}

async fn user_login(app: &Router, ada: Uuid) -> String {
    let (status, cookie, answer) = login(app, "ada@example.com", PASSWORD).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["user"]["roles"], json!(["member", "people:read"]));
    assert_eq!(answer["user"]["name"], json!("Augusta Lovelace"));
    assert_eq!(answer["user"]["photo_url"], Value::Null);
    let cookie = cookie.unwrap();
    assert_eq!(
        cookie,
        format!("omz_session={}", answer["session"].as_str().unwrap())
    );
    let (status, _, me) = call(app, Method::GET, "/api/me", &[("cookie", &cookie)], None).await;
    assert_eq!((status, &me["id"]), (StatusCode::OK, &json!(ada)));
    assert_eq!(me["permissions"], json!(["people:read"]));
    cookie
}

async fn password_and_enabled(kc: &Keycloak, app: &Router, ada: Uuid) {
    let (status, _, answer) = login(app, "ada@example.com", "wrong").await;
    assert_eq!(
        (status, answer["error"]["code"].as_str()),
        (StatusCode::UNAUTHORIZED, Some("invalid_credentials"))
    );
    kc.set_password(ada, &Secret::new("another long password"))
        .await
        .unwrap();
    assert_eq!(
        login(app, "ada@example.com", "another long password")
            .await
            .0,
        StatusCode::OK
    );
    kc.set_enabled(ada, Enabled::No).await.unwrap();
    assert!(!kc.get_user(ada).await.unwrap().enabled);
    assert_ne!(
        login(app, "ada@example.com", "another long password")
            .await
            .0,
        StatusCode::OK
    );
    kc.set_enabled(ada, Enabled::Yes).await.unwrap();
}

async fn admin_session(kc: &Keycloak, app: &Router) -> String {
    let admin = kc
        .create_user(&new_user("grace@example.com"))
        .await
        .unwrap();
    kc.grant_roles(admin, &["admin".to_owned()]).await.unwrap();
    let mut direct = kc.user_roles(admin).await.unwrap();
    direct.sort_unstable();
    assert_eq!(
        direct,
        ["admin".to_owned(), format!("default-roles-{}", realm())]
    );
    let (status, _, answer) = login(app, "grace@example.com", PASSWORD).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(answer["user"]["permissions"].as_array().unwrap().len() >= 6);
    format!("Bearer {}", answer["session"].as_str().unwrap())
}

fn find(listed: &Value, name: &str) -> Option<Value> {
    listed["items"]
        .as_array()?
        .iter()
        .find(|r| r["name"] == json!(name))
        .cloned()
}

async fn roles(app: &Router, admin: &str) {
    let auth = [("authorization", admin)];
    let (status, _, listed) = call(app, Method::GET, "/api/v1/access/roles", &auth, None).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let member = find(&listed, "member").unwrap();
    assert_eq!(member["kind"], json!("builtin"));
    assert_eq!(member["permissions"], json!(["people:read"]));
    assert_eq!(
        find(&listed, "people:write").unwrap()["permissions"],
        json!(["people:read", "people:write"])
    );
    assert!(find(&listed, &format!("default-roles-{}", realm())).is_none());

    let body =
        json!({"name": "auditor", "description": "Reads access", "permissions": ["access:admin"]});
    let (status, _, created) =
        call(app, Method::POST, "/api/v1/access/roles", &auth, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let (_, _, listed) = call(app, Method::GET, "/api/v1/access/roles", &auth, None).await;
    let auditor = find(&listed, "auditor").unwrap();
    assert_eq!(auditor["kind"], json!("custom"));
    assert_eq!(auditor["description"], json!("Reads access"));
    assert_eq!(
        auditor["permissions"],
        json!(["access:read", "access:write", "access:admin"])
    );
}

async fn user_role_changes(kc: &Keycloak, app: &Router, admin: &str, (ada, cookie): (Uuid, &str)) {
    let auth = [("authorization", admin)];
    let path = format!("/api/v1/access/users/{ada}/roles");
    let body = json!({"roles": ["auditor", "guest"]});
    let (status, _, set) = call(app, Method::PUT, &path, &auth, Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{set}");
    assert_eq!(set["roles"], json!(["auditor", "guest"]));
    assert_eq!(
        set["permissions"],
        json!(["access:read", "access:write", "access:admin", "people:read"])
    );
    let (_, _, got) = call(app, Method::GET, &path, &auth, None).await;
    assert_eq!(got["roles"], set["roles"]);
    let mut direct = kc.user_roles(ada).await.unwrap();
    direct.sort_unstable();
    assert_eq!(direct, ["auditor", "guest"]);
    let (_, _, me) = call(app, Method::GET, "/api/me", &[("cookie", cookie)], None).await;
    assert_eq!(
        me["roles"],
        json!([
            "access:admin",
            "access:read",
            "access:write",
            "auditor",
            "guest",
            "people:read"
        ])
    );
}

async fn delete_custom_role(kc: &Keycloak, app: &Router, admin: &str, ada: Uuid) {
    let auth = [("authorization", admin)];
    let (status, _, _) = call(
        app,
        Method::DELETE,
        "/api/v1/access/roles/admin",
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    kc.revoke_roles(ada, &["auditor".to_owned()]).await.unwrap();
    let (_, _, again) = login(app, "ada@example.com", "another long password").await;
    assert_eq!(again["user"]["roles"], json!(["guest", "people:read"]));
    let (status, _, _) = call(
        app,
        Method::DELETE,
        "/api/v1/access/roles/auditor",
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, _, listed) = call(app, Method::GET, "/api/v1/access/roles", &auth, None).await;
    assert!(find(&listed, "auditor").is_none());
}

async fn key_on_access_api(app: &Router, admin: &str, ada: Uuid) {
    let auth = [("authorization", admin)];
    let (status, _, created) = call(
        app,
        Method::POST,
        "/api/keys",
        &auth,
        Some(json!({"name": "cli", "scopes": ["access:read"]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let key = format!("Bearer {}", created["token"].as_str().unwrap());
    let (status, _, found) = call(
        app,
        Method::GET,
        "/api/v1/access/users?search=ada%40example&max=5",
        &[("authorization", &key)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(
        found["items"],
        json!([{"id": ada, "email": "ada@example.com", "name": "Augusta Lovelace", "enabled": true}])
    );
}

async fn groups(kc: &Keycloak, app: &Router, admin: &str) -> (Uuid, String) {
    let auth = [("authorization", admin)];
    let teams = kc
        .list_groups()
        .await
        .unwrap()
        .into_iter()
        .find(|g| g.path == "/teams")
        .unwrap();
    let body = json!({"name": "platform", "parent_id": teams.id});
    let (status, _, group) = call(
        app,
        Method::POST,
        "/api/v1/access/groups",
        &auth,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{group}");
    assert_eq!(
        (group["path"].as_str(), &group["parent_id"]),
        (Some("/teams/platform"), &json!(teams.id))
    );
    let id = group["id"].as_str().unwrap();
    let (_, _, listed) = call(app, Method::GET, "/api/v1/access/groups", &auth, None).await;
    let paths: Vec<&str> = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|g| g["path"].as_str())
        .collect();
    assert_eq!(paths, ["/departments", "/teams", "/teams/platform"]);

    (teams.id, id.to_owned())
}

async fn members(kc: &Keycloak, app: &Router, admin: &str, ada: Uuid, (teams, id): (Uuid, String)) {
    let auth = [("authorization", admin)];
    let member = format!("/api/v1/access/groups/{id}/members/{ada}");
    let members = format!("/api/v1/access/groups/{id}/members");
    assert_eq!(
        call(app, Method::PUT, &member, &auth, None).await.0,
        StatusCode::NO_CONTENT
    );
    let (_, _, listed) = call(app, Method::GET, &members, &auth, None).await;
    assert_eq!(listed["items"][0]["id"], json!(ada));
    let mine = kc.user_groups(ada).await.unwrap();
    assert_eq!(
        mine.iter().map(|g| g.path.as_str()).collect::<Vec<_>>(),
        ["/teams/platform"]
    );
    assert_eq!(kc.group_members(teams).await.unwrap(), []);
    assert_eq!(
        call(app, Method::DELETE, &member, &auth, None).await.0,
        StatusCode::NO_CONTENT
    );
    let (_, _, listed) = call(app, Method::GET, &members, &auth, None).await;
    assert_eq!(listed["items"], json!([]));
    assert_eq!(
        call(app, Method::PUT, &member, &auth, None).await.0,
        StatusCode::NO_CONTENT
    );
}

async fn group_roles(app: &Router, admin: &str, (ada, cookie): (Uuid, &str), id: &str) {
    let auth = [("authorization", admin)];
    let path = format!("/api/v1/access/groups/{id}/roles");
    let body = json!({"roles": ["people:write"]});
    let (status, _, set) = call(app, Method::PUT, &path, &auth, Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{set}");
    let granted =
        json!({"roles": ["people:write"], "permissions": ["people:read", "people:write"]});
    assert_eq!(set, granted);
    assert_eq!(call(app, Method::GET, &path, &auth, None).await.2, granted);
    let user = format!("/api/v1/access/users/{ada}/roles");
    let (_, _, roles) = call(app, Method::GET, &user, &auth, None).await;
    assert_eq!(
        roles,
        json!({"roles": ["guest"], "permissions": ["people:read", "people:write"]})
    );
    let (_, _, me) = call(app, Method::GET, "/api/me", &[("cookie", cookie)], None).await;
    assert_eq!(me["roles"], json!(["guest", "people:read", "people:write"]));
    let (_, _, cleared) = call(app, Method::PUT, &path, &auth, Some(json!({"roles": []}))).await;
    assert_eq!(cleared, json!({"roles": [], "permissions": []}));
    let (_, _, me) = call(app, Method::GET, "/api/me", &[("cookie", cookie)], None).await;
    assert_eq!(me["roles"], json!(["guest", "people:read"]));
}

async fn update_custom_role(app: &Router, admin: &str, cookie: &str) {
    let auth = [("authorization", admin)];
    let body =
        json!({"description": "Reads people", "permissions": ["people:read", "people:write"]});
    let (status, _, updated) = call(
        app,
        Method::PUT,
        "/api/v1/access/roles/auditor",
        &auth,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(
        updated,
        json!({"name": "auditor", "description": "Reads people", "kind": "custom", "permissions": ["people:read", "people:write"]})
    );
    let body = json!({"permissions": ["people:write"]});
    let (_, _, updated) = call(
        app,
        Method::PUT,
        "/api/v1/access/roles/auditor",
        &auth,
        Some(body),
    )
    .await;
    assert_eq!(updated["description"], json!("Reads people"));
    let (_, _, listed) = call(app, Method::GET, "/api/v1/access/roles", &auth, None).await;
    let auditor = find(&listed, "auditor").unwrap();
    assert_eq!(
        auditor["permissions"],
        json!(["people:read", "people:write"])
    );
    assert_eq!(auditor["description"], json!("Reads people"));
    let (_, _, me) = call(app, Method::GET, "/api/me", &[("cookie", cookie)], None).await;
    assert_eq!(
        me["roles"],
        json!(["auditor", "guest", "people:read", "people:write"])
    );
}

async fn delete_group(app: &Router, admin: &str, id: &str) {
    let auth = [("authorization", admin)];
    let path = format!("/api/v1/access/groups/{id}");
    assert_eq!(
        call(app, Method::DELETE, &path, &auth, None).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(app, Method::DELETE, &path, &auth, None).await.0,
        StatusCode::NOT_FOUND
    );
}

async fn google(state: &AppState, kc: &Keycloak, app: &Router) {
    let provider = kc
        .url(&["identity-provider", "instances", "google"])
        .unwrap();
    let google = |id: &str| GoogleSso {
        client_id: id.to_owned(),
        client_secret: Secret::new("dummy-secret"),
    };
    configure_google(state, Some(google("first.example")))
        .await
        .unwrap();
    configure_google(state, Some(google("second.example")))
        .await
        .unwrap();
    let rep: Value = kc
        .get_json(provider.clone(), "identity provider")
        .await
        .unwrap();
    assert_eq!(
        (&rep["config"]["clientId"], &rep["trustEmail"]),
        (&json!("second.example"), &json!(true))
    );
    let (_, _, providers) = call(app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(
        (&providers["password"], &providers["google"]),
        (&json!(true), &json!(true))
    );
    proxy(app).await;
    configure_google(state, None).await.unwrap();
    configure_google(state, None).await.unwrap();
    assert!(matches!(
        kc.get_json::<Value>(provider, "identity provider").await,
        Err(Error::NotFound { .. })
    ));
    let (_, _, providers) = call(app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(providers["google"], json!(false));
}

/// `reconfigure` takes Google sign-in's state from Keycloak, whatever the server last stored.
async fn google_state_comes_from_keycloak(state: &AppState, app: &Router) {
    let google = GoogleSso {
        client_id: "third.example".to_owned(),
        client_secret: Secret::new("dummy-secret"),
    };
    configure_google(state, Some(google)).await.unwrap();
    stored_google_is_overwritten(state, app).await;
    configure_google(state, None).await.unwrap();
    stored_google_is_overwritten(state, app).await;
}

async fn stored_google_is_overwritten(state: &AppState, app: &Router) {
    let (_, _, before) = call(app, Method::GET, "/api/auth/providers", &[], None).await;
    let wrong = before["google"] != json!(true);
    let pool = state.db().unwrap().pool();
    settings::set(pool, GOOGLE_SETTING, &wrong).await.unwrap();
    reconfigure(state).await.unwrap();
    let (_, _, after) = call(app, Method::GET, "/api/auth/providers", &[], None).await;
    assert_eq!(after["google"], before["google"]);
}

async fn proxy(app: &Router) {
    let host = [("host", "work.example.com")];
    let realm = realm();
    let discovery = format!("/kc/realms/{realm}/.well-known/openid-configuration");
    let (status, _, body) = call(app, Method::GET, &discovery, &host, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["issuer"], json!(format!("{PUBLIC}/kc/realms/{realm}")));
    let (status, headers, _) = call(app, Method::GET, "/api/auth/google/start", &host, None).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let start = reqwest::Url::parse(headers[LOCATION].to_str().unwrap()).unwrap();
    let relative = format!("{}?{}", start.path(), start.query().unwrap());
    let (status, headers, _) = call(app, Method::GET, &relative, &host, None).await;
    assert!(status.is_redirection(), "{status}");
    let broker = headers[LOCATION].to_str().unwrap();
    assert!(
        broker.contains(&format!("/kc/realms/{realm}/broker/google/login"))
            || broker.contains("login-actions"),
        "{broker}"
    );
}

async fn audited(state: &AppState) {
    let actions: Vec<String> =
        sqlx::query_scalar("SELECT action FROM omz.audit_log ORDER BY at, id")
            .fetch_all(state.db().unwrap().pool())
            .await
            .unwrap();
    assert_eq!(
        actions,
        [
            "access.role.create",
            "access.user_roles.set",
            "access.role.update",
            "access.role.update",
            "access.role.delete",
            "access.group.create",
            "access.group.member_add",
            "access.group.member_remove",
            "access.group.member_add",
            "access.group_roles.set",
            "access.group_roles.set",
            "access.group.delete",
        ]
    );
}
