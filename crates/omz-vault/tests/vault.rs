#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::net::SocketAddr;
    use std::sync::{Arc, Mutex};

    use axum::body::to_bytes;
    use axum::extract::{Form, Path, Request, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::middleware::{self, Next};
    use axum::response::{IntoResponse, Response};
    use axum::routing::{get as route_get, post};
    use axum::{Json, Router};
    use hyper::upgrade;
    use hyper_util::rt::TokioIo;
    use omz_core::auth::setup_authenticator;
    use omz_core::config::{Secret, Service};
    use omz_core::{Actor, AppState, Config, Error, PersonRef};
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use uuid::Uuid;

    const TOKEN: &str = "admin-token";

    #[derive(Debug, Default)]
    struct Vault {
        users: Vec<Value>,
        calls: Vec<String>,
        session: u32,
    }

    type Mock = Arc<Mutex<Vault>>;

    fn user(id: &str, email: &str, status: i32, orgs: &[(&str, &str)]) -> Value {
        let orgs: Vec<Value> = orgs
            .iter()
            .map(|(id, name)| json!({ "id": id, "name": name, "type": 2 }))
            .collect();
        // As Vaultwarden 1.37 lists users: `_status` is 0 or 1, and a disabled account has `userEnabled` false.
        let registered = if status == 2 { 0 } else { status };
        json!({ "id": id, "email": email, "name": id, "_status": registered, "userEnabled": status != 2, "organizations": orgs })
    }

    fn signed_in(mock: &Mock, headers: &HeaderMap) -> bool {
        let session = mock.lock().unwrap().session;
        let cookie = headers
            .get("cookie")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        session > 0 && cookie == format!("VW_ADMIN=s{session}")
    }

    async fn login(
        State(mock): State<Mock>,
        Form(form): Form<HashMap<String, String>>,
    ) -> Response {
        let mut vault = mock.lock().unwrap();
        vault.calls.push("login".into());
        if form.get("token").map(String::as_str) != Some(TOKEN) {
            return (StatusCode::UNAUTHORIZED, "Invalid admin token").into_response();
        }
        vault.session += 1;
        let cookie = format!("VW_ADMIN=s{}; HttpOnly; Path=/vault/admin", vault.session);
        (StatusCode::OK, [("set-cookie", cookie)], "<html>").into_response()
    }

    async fn list_users(State(mock): State<Mock>, headers: HeaderMap) -> Response {
        if !signed_in(&mock, &headers) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let users: Vec<Value> = mock
            .lock()
            .unwrap()
            .users
            .iter()
            .filter(|u| u.get("hidden").is_none())
            .cloned()
            .collect();
        Json(users).into_response()
    }

    async fn invite(
        State(mock): State<Mock>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        if !signed_in(&mock, &headers) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let email = body["email"].as_str().unwrap().to_owned();
        let mut vault = mock.lock().unwrap();
        if vault.users.iter().any(|u| u["email"] == email.as_str()) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "message": "User already exists" })),
            )
                .into_response();
        }
        vault.calls.push(format!("invite {email}"));
        let id = format!("u{}", vault.users.len());
        vault.users.push(user(&id, &email, 1, &[]));
        Json(json!({ "id": id })).into_response()
    }

    async fn org_type(
        State(mock): State<Mock>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        if !signed_in(&mock, &headers) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let mut vault = mock.lock().unwrap();
        vault.calls.push(format!(
            "org_type {} {} {}",
            body["user_uuid"].as_str().unwrap(),
            body["org_uuid"].as_str().unwrap(),
            body["user_type"].as_str().unwrap()
        ));
        let role: i64 = body["user_type"].as_str().unwrap().parse().unwrap();
        for u in &mut vault.users {
            if u["id"] == body["user_uuid"] {
                for org in u["organizations"].as_array_mut().unwrap() {
                    if org["id"] == body["org_uuid"] {
                        org["type"] = json!(role);
                    }
                }
            }
        }
        StatusCode::OK.into_response()
    }

    async fn switch(
        State(mock): State<Mock>,
        headers: HeaderMap,
        Path((id, action)): Path<(String, String)>,
    ) -> Response {
        if !signed_in(&mock, &headers) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        // Vaultwarden's admin routes carry `format = "application/json"`: Rocket matches them only
        // for a JSON body, and anything else falls through to 404.
        let json = headers
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
        if !json {
            return StatusCode::NOT_FOUND.into_response();
        }
        let mut vault = mock.lock().unwrap();
        vault.calls.push(format!("{action} {id}"));
        if action == "delete" {
            vault.users.retain(|u| u["id"] != id.as_str());
            return StatusCode::OK.into_response();
        }
        for u in &mut vault.users {
            if u["id"] == id.as_str() {
                u["userEnabled"] = json!(action == "enable");
            }
        }
        StatusCode::OK.into_response()
    }

    async fn echo(request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let body = to_bytes(body, 1 << 20).await.unwrap();
        let mut headers: HashMap<String, Vec<String>> = HashMap::new();
        for (name, value) in &parts.headers {
            headers
                .entry(name.to_string())
                .or_default()
                .push(value.to_str().unwrap().to_owned());
        }
        let echoed = json!({
            "method": parts.method.as_str(),
            "uri": parts.uri.to_string(),
            "headers": headers,
            "body": String::from_utf8(body.to_vec()).unwrap(),
        });
        (
            StatusCode::CREATED,
            [("x-upstream", "yes"), ("keep-alive", "timeout=5")],
            Json(echoed),
        )
            .into_response()
    }

    async fn hub(mut request: Request) -> Response {
        let headers = request.headers();
        let valid = headers.get("upgrade").is_some_and(|v| v == "websocket")
            && headers.get("connection").is_some_and(|v| v == "upgrade")
            && headers.get("sec-websocket-key").is_some()
            && headers.get("te").is_none();
        if !valid {
            return (StatusCode::BAD_REQUEST, format!("{headers:?}")).into_response();
        }
        let upgrade = upgrade::on(&mut request);
        tokio::spawn(async move {
            let mut io = TokioIo::new(upgrade.await.unwrap());
            let mut buffer = [0_u8; 64];
            let read = io.read(&mut buffer).await.unwrap();
            io.write_all(&buffer[..read]).await.unwrap();
        });
        (
            StatusCode::SWITCHING_PROTOCOLS,
            [("connection", "upgrade"), ("upgrade", "websocket")],
        )
            .into_response()
    }

    async fn serve(app: Router) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let service = app.into_make_service_with_connect_info::<SocketAddr>();
        tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
        addr
    }

    async fn vaultwarden(users: Vec<Value>) -> (String, Mock) {
        let mock: Mock = Arc::new(Mutex::new(Vault {
            users,
            ..Vault::default()
        }));
        let app = Router::new()
            .route("/vault/admin", post(login))
            .route("/vault/admin/users", route_get(list_users))
            .route("/vault/admin/invite", post(invite))
            .route("/vault/admin/users/org_type", post(org_type))
            .route("/vault/admin/users/{id}/{action}", post(switch))
            .route("/vault/notifications/hub", route_get(hub))
            .fallback(echo)
            .with_state(Arc::clone(&mock));
        let addr = serve(app).await;
        (format!("http://{addr}/vault"), mock)
    }

    fn state(url: Option<&str>, token: &str) -> AppState {
        let config = Config {
            vault: Service {
                url: url.map(str::to_owned),
                admin_user: None,
                admin_password: Some(Secret::new(token)),
            },
            ..Config::default()
        };
        AppState::new(config, vec![omz_vault::spec()], setup_authenticator).unwrap()
    }

    fn person(email: &str) -> PersonRef {
        PersonRef {
            id: Uuid::now_v7(),
            email: email.into(),
            name: "Someone".into(),
        }
    }

    fn calls(mock: &Mock) -> Vec<String> {
        mock.lock().unwrap().calls.clone()
    }

    fn domain_code(error: &Error) -> &'static str {
        let Error::Domain { code, .. } = error else {
            panic!("unexpected error {error:?}");
        };
        code
    }

    #[tokio::test]
    async fn provision_invites_new_people_and_reenables_disabled_ones() {
        let (url, mock) = vaultwarden(vec![
            user("a", "ada@example.com", 0, &[]),
            user("d", "dora@example.com", 2, &[]),
        ])
        .await;
        let state = state(Some(&url), TOKEN);
        omz_vault::provision(&state, &person(" New@Example.com "))
            .await
            .unwrap();
        omz_vault::provision(&state, &person("ADA@example.com"))
            .await
            .unwrap();
        omz_vault::provision(&state, &person("dora@example.com"))
            .await
            .unwrap();
        assert_eq!(
            calls(&mock),
            ["login", "invite new@example.com", "enable d"],
            "one sign-in serves every call"
        );
    }

    #[tokio::test]
    async fn deactivate_disables_only_live_accounts() {
        let (url, mock) = vaultwarden(vec![
            user("a", "ada@example.com", 0, &[]),
            user("i", "ivy@example.com", 1, &[]),
            user("d", "dora@example.com", 2, &[]),
        ])
        .await;
        let state = state(Some(&url), TOKEN);
        for email in [
            "ada@example.com",
            "ivy@example.com",
            "dora@example.com",
            "nobody@example.com",
        ] {
            omz_vault::deactivate(&state, &person(email)).await.unwrap();
        }
        assert_eq!(calls(&mock), ["login", "disable a", "disable i"]);
    }

    #[tokio::test]
    async fn deactivate_and_delete_send_the_json_vaultwarden_routes_need() {
        let (url, mock) = vaultwarden(vec![
            user("a", "ada@example.com", 0, &[]),
            user("b", "bo@example.com", 0, &[]),
        ])
        .await;
        let state = state(Some(&url), TOKEN);
        omz_vault::deactivate(&state, &person("ada@example.com"))
            .await
            .unwrap();
        omz_vault::delete(&state, &person("bo@example.com"))
            .await
            .unwrap();
        omz_vault::delete(&state, &person("nobody@example.com"))
            .await
            .unwrap();
        assert_eq!(calls(&mock), ["login", "disable a", "delete b"]);
        let vault = mock.lock().unwrap();
        let ada = vault.users.iter().find(|u| u["id"] == "a").unwrap();
        assert_eq!(
            ada["userEnabled"],
            json!(false),
            "ada's account is disabled"
        );
        assert!(
            vault.users.iter().all(|u| u["id"] != "b"),
            "bo's account is gone"
        );
    }

    #[tokio::test]
    async fn bootstrap_checks_the_admin_token() {
        let (url, mock) = vaultwarden(vec![user("a", "ada@example.com", 0, &[])]).await;
        omz_vault::bootstrap(&state(Some(&url), TOKEN))
            .await
            .unwrap();
        let error = omz_vault::bootstrap(&state(Some(&url), "wrong"))
            .await
            .unwrap_err();
        assert_eq!(domain_code(&error), "vault_error");
        assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
        assert!(error.to_string().contains("401"), "{error}");
        assert_eq!(calls(&mock), ["login", "login"]);
        let error = omz_vault::bootstrap(&state(None, TOKEN)).await.unwrap_err();
        assert_eq!(domain_code(&error), "vault_not_configured");
        assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn an_expired_admin_session_signs_in_again() {
        let (url, mock) = vaultwarden(vec![user("a", "ada@example.com", 0, &[])]).await;
        let state = state(Some(&url), TOKEN);
        omz_vault::deactivate(&state, &person("x@example.com"))
            .await
            .unwrap();
        mock.lock().unwrap().session += 1;
        omz_vault::deactivate(&state, &person("x@example.com"))
            .await
            .unwrap();
        omz_vault::deactivate(&state, &person("x@example.com"))
            .await
            .unwrap();
        assert_eq!(calls(&mock), ["login", "login"]);
    }

    #[tokio::test]
    async fn vaultwarden_errors_carry_its_message() {
        let mut ghost = user("g", "ghost@example.com", 0, &[]);
        ghost["hidden"] = json!(true);
        let (url, _mock) = vaultwarden(vec![ghost]).await;
        let error = omz_vault::provision(&state(Some(&url), TOKEN), &person("ghost@example.com"))
            .await
            .unwrap_err();
        assert_eq!(domain_code(&error), "vault_error");
        assert_eq!(
            error.to_string(),
            "Vaultwarden answered 400 Bad Request: User already exists"
        );
    }

    fn with_actor(router: Router) -> Router {
        router.layer(middleware::from_fn(
            |mut request: Request, next: Next| async move {
                let actor = match request
                    .headers()
                    .get("x-test-actor")
                    .and_then(|v| v.to_str().ok())
                {
                    Some(spec) => {
                        let mut parts = spec.split(' ');
                        let kind = parts.next().unwrap();
                        let roles: Vec<String> = parts.map(str::to_owned).collect();
                        match kind.split_once(':') {
                            Some(("user", email)) => Actor::User {
                                id: Uuid::nil(),
                                email: email.to_owned(),
                                roles,
                            },
                            _ => Actor::ApiKey {
                                key_id: Uuid::nil(),
                                owner: Uuid::nil(),
                                scopes: roles,
                            },
                        }
                    }
                    None => Actor::Anonymous,
                };
                request.extensions_mut().insert(actor);
                next.run(request).await
            },
        ))
    }

    async fn server(users: Vec<Value>) -> (String, Mock) {
        let (url, mock) = vaultwarden(users).await;
        let routes = (omz_vault::spec().routes)(state(Some(&url), TOKEN));
        let addr = serve(with_actor(routes)).await;
        (format!("http://{addr}"), mock)
    }

    async fn get(base: &str, path: &str, actor: Option<&str>) -> (StatusCode, Value) {
        call(reqwest::Client::new().get(format!("{base}{path}")), actor).await
    }

    async fn call(request: reqwest::RequestBuilder, actor: Option<&str>) -> (StatusCode, Value) {
        let request = match actor {
            Some(actor) => request.header("x-test-actor", actor),
            None => request,
        };
        let response = request.send().await.unwrap();
        let status = StatusCode::from_u16(response.status().as_u16()).unwrap();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn status_shows_the_callers_account_and_the_shared_org() {
        let (base, _mock) = server(vec![
            user(
                "a",
                "ada@example.com",
                0,
                &[("org-1", "Shared"), ("org-2", "Other")],
            ),
            user("b", "bo@example.com", 0, &[("org-2", "Other")]),
            user("i", "ivy@example.com", 1, &[]),
        ])
        .await;
        let path = "/api/v1/passwords/status";
        let (status, ada) = get(&base, path, Some("user:Ada@example.com passwords:read")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            ada,
            json!({ "email": "Ada@example.com", "account": "registered", "shared_org_id": "org-1",
                    "in_shared": true, "can_admin": false, "shared_admin": false })
        );
        let (_, bo) = get(
            &base,
            path,
            Some("user:bo@example.com passwords:read passwords:admin"),
        )
        .await;
        assert_eq!(
            (bo["in_shared"].clone(), bo["can_admin"].clone()),
            (json!(false), json!(true))
        );
        let (_, ivy) = get(&base, path, Some("user:ivy@example.com passwords:read")).await;
        assert_eq!(ivy["account"], "invited");
        let (_, new) = get(&base, path, Some("user:new@example.com passwords:read")).await;
        assert_eq!(
            (new["account"].clone(), new["shared_org_id"].clone()),
            (json!("none"), json!("org-1"))
        );
    }

    #[tokio::test]
    async fn status_needs_a_signed_in_person_with_read_access() {
        let (base, _mock) = server(vec![]).await;
        let path = "/api/v1/passwords/status";
        assert_eq!(get(&base, path, None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            get(&base, path, Some("user:a@example.com people:read"))
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        let (status, body) = get(&base, path, Some("key passwords:read")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], "user_session_required");
    }

    #[tokio::test]
    async fn enroll_invites_the_caller_only() {
        let (base, mock) = server(vec![]).await;
        let client = reqwest::Client::new();
        let url = format!("{base}/api/v1/passwords/enroll");
        let (status, _) = call(
            client.post(&url),
            Some("user:new@example.com passwords:read"),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = call(
            client.post(&url),
            Some("user:New@example.com passwords:write"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["account"], "invited");
        assert_eq!(calls(&mock), ["login", "invite new@example.com"]);
    }

    #[tokio::test]
    async fn passwords_admins_in_shared_become_its_admins() {
        let (base, mock) = server(vec![
            user("a", "ada@example.com", 0, &[("org-1", "Shared")]),
            user("i", "ivy@example.com", 0, &[]),
        ])
        .await;
        let client = reqwest::Client::new();
        let url = format!("{base}/api/v1/passwords/shared-admin");
        let (status, _) = call(
            client.post(&url),
            Some("user:ada@example.com passwords:write"),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, body) = call(
            client.post(&url),
            Some("user:ivy@example.com passwords:admin"),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["error"]["code"], "not_in_shared");
        let ada = Some("user:Ada@example.com passwords:read passwords:admin");
        let (_, before) = get(&base, "/api/v1/passwords/status", ada).await;
        assert_eq!(before["shared_admin"], false);
        let (status, body) = call(client.post(&url), ada).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["shared_admin"], true);
        assert_eq!(body["in_shared"], true);
        let (status, again) = call(client.post(&url), ada).await;
        assert_eq!(
            (status, again["shared_admin"].clone()),
            (StatusCode::OK, json!(true))
        );
        let promotions: Vec<String> = calls(&mock)
            .into_iter()
            .filter(|c| c.starts_with("org_type"))
            .collect();
        assert_eq!(promotions, ["org_type a org-1 1"]);
    }

    #[tokio::test]
    async fn members_lists_vault_accounts_for_admins() {
        let (base, _mock) = server(vec![
            user("z", "zed@example.com", 0, &[]),
            user("a", "ada@example.com", 0, &[("org-1", "Shared")]),
            user("i", "ivy@example.com", 1, &[]),
        ])
        .await;
        let path = "/api/v1/passwords/members";
        assert_eq!(
            get(&base, path, Some("user:zed@example.com passwords:write"))
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        let (status, body) = get(&base, path, Some("key passwords:admin")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({ "shared_org_id": "org-1", "next_cursor": null, "items": [
                { "id": "a", "email": "ada@example.com", "name": "a", "account": "registered", "in_shared": true, "shared_admin": false },
                { "id": "i", "email": "ivy@example.com", "name": "i", "account": "invited", "in_shared": false, "shared_admin": false },
                { "id": "z", "email": "zed@example.com", "name": "z", "account": "registered", "in_shared": false, "shared_admin": false },
            ]})
        );
    }

    #[test]
    fn openapi_names_every_operation() {
        let doc = (omz_vault::spec().openapi)();
        let mut ids: Vec<String> = doc
            .paths
            .paths
            .values()
            .flat_map(|item| [&item.get, &item.post, &item.delete])
            .flatten()
            .filter_map(|op| op.operation_id.clone())
            .collect();
        ids.sort();
        assert_eq!(
            ids,
            [
                "passwords.enroll",
                "passwords.members",
                "passwords.shared_admin",
                "passwords.shared_admin_remove",
                "passwords.shared_remove",
                "passwords.status",
                "passwords.unenroll"
            ]
        );
    }

    fn header<'a>(echo: &'a Value, name: &str) -> Option<&'a str> {
        let values = echo["headers"][name].as_array()?;
        assert_eq!(values.len(), 1, "{name}: {values:?}");
        values[0].as_str()
    }

    #[tokio::test]
    async fn proxy_keeps_the_prefix_and_swaps_credentials() {
        let (base, _mock) = server(vec![]).await;
        let response = reqwest::Client::new()
            .get(format!("{base}/vault/api/sync?excludeDomains=true"))
            .header("authorization", "Bearer omz_s_session")
            .header("x-vault-authorization", "Bearer vault-jwt")
            .header("cookie", "omz_session=abc; theme=dark")
            .header("cookie", "other=1")
            .header("x-forwarded-for", "203.0.113.9")
            .header("x-forwarded-host", "spoofed.example")
            .header("x-custom", "kept")
            .header("connection", "keep-alive, te")
            .header("te", "trailers")
            .header("upgrade", "h2c")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 201);
        assert_eq!(response.headers()["x-upstream"], "yes");
        assert!(response.headers().get("keep-alive").is_none());
        let echo: Value = response.json().await.unwrap();
        let authority = base.trim_start_matches("http://");
        assert_eq!(echo["method"], "GET");
        assert_eq!(echo["uri"], "/vault/api/sync?excludeDomains=true");
        assert_eq!(header(&echo, "authorization"), Some("Bearer vault-jwt"));
        assert_eq!(header(&echo, "x-vault-authorization"), None);
        assert_eq!(header(&echo, "cookie"), Some("theme=dark; other=1"));
        assert_eq!(header(&echo, "x-forwarded-for"), Some("127.0.0.1"));
        assert_eq!(header(&echo, "x-forwarded-proto"), Some("https"));
        assert_eq!(header(&echo, "x-forwarded-host"), Some(authority));
        assert_eq!(header(&echo, "x-custom"), Some("kept"));
        for hop in ["connection", "te", "upgrade"] {
            assert_eq!(header(&echo, hop), None, "{hop}");
        }
        assert_ne!(header(&echo, "host"), Some(authority));
    }

    #[tokio::test]
    async fn proxy_passes_bodies_and_native_client_tokens() {
        let (base, _mock) = server(vec![]).await;
        let response = reqwest::Client::new()
            .post(format!("{base}/vault/identity/accounts/prelogin"))
            .header("authorization", "Bearer native-client-jwt")
            .header("cookie", "omz_session=abc")
            .json(&json!({ "email": "ada@example.com" }))
            .send()
            .await
            .unwrap();
        let echo: Value = response.json().await.unwrap();
        assert_eq!(echo["method"], "POST");
        assert_eq!(echo["body"], r#"{"email":"ada@example.com"}"#);
        assert_eq!(
            header(&echo, "authorization"),
            Some("Bearer native-client-jwt")
        );
        assert_eq!(header(&echo, "cookie"), None);
        let (_, echo) = call(
            reqwest::Client::new()
                .get(format!("{base}/vault"))
                .header("authorization", "Setup tok"),
            None,
        )
        .await;
        assert_eq!(echo["uri"], "/vault");
        assert_eq!(header(&echo, "authorization"), None);
    }

    #[tokio::test]
    async fn proxy_hides_the_admin_pages() {
        let (base, mock) = server(vec![]).await;
        for path in ["/vault/admin", "/vault/admin/users", "/vault/admin/"] {
            let (status, body) = get(&base, path, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
            assert_eq!(body["error"]["code"], "not_found");
        }
        assert_eq!(calls(&mock), Vec::<String>::new());
        let (status, echo) = get(&base, "/vault/administrator", None).await;
        assert_eq!(
            (status, echo["uri"].clone()),
            (StatusCode::CREATED, json!("/vault/administrator"))
        );
    }

    #[tokio::test]
    async fn only_the_owner_of_an_email_registers_it() {
        let (base, _mock) = server(vec![]).await;
        let client = reqwest::Client::new();
        let body = json!({ "email": "ada@example.com", "name": "Ada", "key": "k".repeat(4000) });
        for path in [
            "/vault/identity/accounts/register/send-verification-email",
            "/vault/identity/accounts/register/finish",
            "/vault/api/accounts/register",
        ] {
            let url = format!("{base}{path}");
            for actor in [
                None,
                Some("user:bo@example.com passwords:write"),
                Some("key passwords:write"),
            ] {
                let (status, answer) = call(client.post(&url).json(&body), actor).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{path} {actor:?}");
                assert_eq!(answer["error"]["code"], "vault_register_forbidden");
            }
            let (status, echo) =
                call(client.post(&url).json(&body), Some("user:ADA@example.com")).await;
            assert_eq!(status, StatusCode::CREATED, "{path}");
            assert_eq!(echo["body"], body.to_string());
            let (status, _) = call(
                client.post(&url).body("not json"),
                Some("user:ada@example.com"),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
        }
        let (status, _) = call(
            client.get(format!("{base}/vault/identity/accounts/register/finish")),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
    }

    #[tokio::test]
    async fn proxy_tunnels_websockets() {
        let (base, _mock) = server(vec![]).await;
        let mut stream = TcpStream::connect(base.trim_start_matches("http://"))
            .await
            .unwrap();
        stream
            .write_all(
                b"GET /vault/notifications/hub?access_token=t HTTP/1.1\r\nHost: work.example.com\r\n\
                  Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nTE: trailers\r\n\
                  Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            )
            .await
            .unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.unwrap());
        }
        let head = String::from_utf8(head).unwrap().to_lowercase();
        assert!(head.starts_with("http/1.1 101"), "{head}");
        assert!(head.contains("upgrade: websocket"), "{head}");
        stream.write_all(b"ping").await.unwrap();
        let mut echoed = [0_u8; 4];
        stream.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"ping");
    }

    #[tokio::test]
    async fn proxy_reports_a_missing_or_down_vault() {
        let closed = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap();
        for (url, status, code) in [
            (None, 503, "vault_not_configured"),
            (
                Some("https://vault.example.com/vault".to_owned()),
                503,
                "vault_not_configured",
            ),
            (
                Some(format!("http://{closed}/vault")),
                502,
                "vault_unreachable",
            ),
        ] {
            let routes = (omz_vault::spec().routes)(state(url.as_deref(), TOKEN));
            let addr = serve(routes).await;
            let (got, body) = get(&format!("http://{addr}"), "/vault/api/config", None).await;
            assert_eq!(got.as_u16(), status, "{url:?}");
            assert_eq!(body["error"]["code"], code, "{url:?}");
        }
    }

    #[tokio::test]
    async fn proxy_maps_the_upstream_base_path() {
        let (url, _mock) = vaultwarden(vec![]).await;
        let root = url.trim_end_matches("/vault");
        for (base, expected) in [
            (format!("{root}/"), "/api/x?y=1"),
            (format!("{root}/pw/"), "/pw/api/x?y=1"),
        ] {
            let addr = serve((omz_vault::spec().routes)(state(Some(&base), TOKEN))).await;
            let (_, echo) = get(&format!("http://{addr}"), "/vault/api/x?y=1", None).await;
            assert_eq!(echo["uri"], expected, "{base}");
        }
    }
}
