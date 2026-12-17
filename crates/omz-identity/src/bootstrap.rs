use std::collections::HashMap;

use axum::http::header::LOCATION;
use axum::http::{Method, StatusCode};
use omz_core::config::Secret;
use omz_core::{AppState, Error, Result, settings};
use reqwest::Url;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::access::differences;
use crate::auth::catalog_of;
use crate::kc::{CLIENT_ID, Keycloak, SECONDARY_EMAILS, SECRET_SETTING, realm_name};
use crate::token::random_token;

/// Settings key of the URL browsers reach the server at, such as `https://work.example.com`.
pub const PUBLIC_URL_SETTING: &str = "access.public_url";
pub(crate) const GOOGLE_SETTING: &str = "access.google";
/// Settings key of the relying party id Keycloak's passkeys use, the server's domain; null without one.
pub(crate) const PASSKEY_SETTING: &str = "access.passkey_rp_id";
/// Realm role attribute that marks roles made through the Access API.
pub(crate) const CUSTOM_ATTRIBUTE: &str = "omz_custom";
pub(crate) const BUILTIN_ROLES: [&str; 3] = ["admin", "member", "guest"];
pub(crate) const CALLBACK_PATH: &str = "/api/auth/callback";
const MEMBER_ROLES: [&str; 16] = [
    "people:read",
    "chat:read",
    "chat:write",
    "passwords:read",
    "passwords:write",
    "docs:read",
    "docs:write",
    "connections:read",
    "notify:read",
    "notify:write",
    "meet:read",
    "meet:write",
    "tasks:read",
    "tasks:write",
    "sign:read",
    "sign:write",
];
const GUEST_ROLES: [&str; 5] = [
    "people:read",
    "chat:read",
    "chat:write",
    "notify:read",
    "notify:write",
];
const GROUP_ROOTS: [&str; 2] = ["teams", "departments"];
const ADMIN_SCOPE: &str = "kc-admin-api";
const GOOGLE: &str = "google";
/// Custom profile attributes and whether users may edit their own.
const PROFILE: [(&str, &str, Editors); 9] = [
    ("title", "Title", Editors::Admin),
    ("department", "Department", Editors::Admin),
    ("manager_id", "Manager", Editors::Admin),
    ("phone", "Phone", Editors::AdminAndUser),
    ("location", "Location", Editors::AdminAndUser),
    ("timezone", "Time zone", Editors::AdminAndUser),
    ("pronouns", "Pronouns", Editors::AdminAndUser),
    ("photo_version", "Photo version", Editors::Admin),
    (SECONDARY_EMAILS, "Other emails", Editors::Admin),
];

#[derive(Debug, Clone, Copy)]
enum Editors {
    Admin,
    AdminAndUser,
}

/// Google sign-in through Keycloak's identity brokering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleSso {
    pub client_id: String,
    pub client_secret: Secret,
}

/// A realm role the server keeps, with the roles it includes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RolePlan {
    pub(crate) name: String,
    pub(crate) composites: Vec<String>,
}

/// Creates or updates the realm, its roles, the `omz-server` client, the user profile and the group roots.
/// Runs as the master admin from the server config and can run any number of times.
/// Stores the client secret, after which [`Keycloak::new`] uses the client's service account.
pub async fn bootstrap(state: &AppState) -> Result<()> {
    let pool = state.db()?.pool();
    let public = public_url(state, pool).await?;
    let kc = Keycloak::master(state, realm_name(pool).await?).await?;
    ensure_realm(&kc, public.as_deref()).await?;
    kc.forget_service_token();
    let ids: Vec<&str> = state.modules().iter().map(|m| m.spec().id).collect();
    ensure_roles(&kc, &role_plan(&ids)).await?;
    let secret = match settings::get::<String>(pool, SECRET_SETTING).await? {
        Some(secret) => secret,
        None => random_token("")?,
    };
    ensure_client(&kc, &secret, public.as_deref()).await?;
    ensure_profile(&kc).await?;
    for root in GROUP_ROOTS {
        ignore_conflict(kc.create_group(root, None).await)?;
    }
    settings::set(pool, SECRET_SETTING, &secret).await?;
    reconfigure(state).await
}

/// Points sign-in, token issuers and redirects at `url`, such as `https://work.example.com`,
/// and turns passkeys on for its domain or off for an IP address.
/// Before [`bootstrap`] it only stores the URL, which bootstrap then applies.
pub async fn set_public_url(state: &AppState, url: &str) -> Result<()> {
    let url = url.trim_end_matches('/');
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(Error::BadRequest {
            code: "invalid_url",
            message: format!("{url} is not an http(s) URL"),
        });
    }
    settings::set(state.db()?.pool(), PUBLIC_URL_SETTING, &url).await?;
    reconfigure(state).await
}

/// Applies the current public URL and domain to Keycloak.
/// That is the client's redirect URIs and web origins, the realm's frontend URL,
/// Google sign-in's state, and the passkey policy with the domain as relying party id.
/// Without a domain passkeys are off.
/// Does nothing before [`bootstrap`], and can run any number of times.
pub async fn reconfigure(state: &AppState) -> Result<()> {
    let pool = state.db()?.pool();
    if settings::get::<String>(pool, SECRET_SETTING)
        .await?
        .is_none()
    {
        return Ok(());
    }
    let public = public_url(state, pool).await?;
    let kc = Keycloak::new(state).await?;
    let rp_id = public.as_deref().and_then(rp_id);
    kc.send(
        kc.request(Method::PUT, kc.url(&[])?)
            .json(&passkey_policy(rp_id.as_deref())),
        "realm",
    )
    .await?;
    settings::set(pool, PASSKEY_SETTING, &rp_id).await?;
    let google = idp_exists(&kc).await?;
    settings::set(pool, GOOGLE_SETTING, &google).await?;
    let Some(url) = public else {
        return Ok(());
    };
    update_client(&kc, &url).await?;
    put_frontend_url(&kc, &url).await?;
    kc.forget_service_token();
    Ok(())
}

async fn update_client(kc: &Keycloak, url: &str) -> Result<()> {
    let id = client_uuid(kc)
        .await?
        .ok_or(Error::NotFound { what: "client" })?;
    let client_url = kc.url(&["clients", &id])?;
    let mut client: Value = kc.get_json(client_url.clone(), "client").await?;
    if let Some(object) = client.as_object_mut() {
        object.insert("rootUrl".to_owned(), json!(url));
        object.insert("redirectUris".to_owned(), json!(redirect_uris(Some(url))));
        object.insert("webOrigins".to_owned(), json!(web_origins(url)));
    }
    kc.send(kc.request(Method::PUT, client_url).json(&client), "client")
        .await?;
    Ok(())
}

async fn idp_exists(kc: &Keycloak) -> Result<bool> {
    let url = kc.url(&["identity-provider", "instances", GOOGLE])?;
    match kc
        .send(kc.request(Method::GET, url), "identity provider")
        .await
    {
        Ok(_) => Ok(true),
        Err(Error::NotFound { .. }) => Ok(false),
        Err(error) => Err(error),
    }
}

/// The relying party id of passkeys for a server at `public`: its host when browsers accept passkeys
/// there, a domain name over HTTPS or `localhost`. Browsers refuse passkeys on IP addresses.
pub(crate) fn rp_id(public: &str) -> Option<String> {
    let url = Url::parse(public).ok()?;
    let host = url.domain()?;
    (url.scheme() == "https" || host == "localhost").then(|| host.to_owned())
}

/// The WebAuthn passwordless policy: passkeys on with conditional UI for `rp_id`, or off without one.
pub(crate) fn passkey_policy(rp_id: Option<&str>) -> Value {
    json!({
        "webAuthnPolicyPasswordlessRpEntityName": "Omegastar Zero",
        "webAuthnPolicyPasswordlessRpId": rp_id.unwrap_or_default(),
        "webAuthnPolicyPasswordlessPasskeysEnabled": rp_id.is_some(),
        "webAuthnPolicyPasswordlessMediation": "conditional",
        "webAuthnPolicyPasswordlessResidentKey": "required",
        "webAuthnPolicyPasswordlessUserVerificationRequirement": "required",
        "webAuthnPolicyPasswordlessAvoidSameAuthenticatorRegister": true,
    })
}

/// The origin of `url`, from which the app calls Keycloak, and `+` for the redirect URIs' own.
fn web_origins(url: &str) -> Vec<String> {
    let origin = Url::parse(url)
        .ok()
        .map(|parsed| parsed.origin().ascii_serialization())
        .filter(|origin| origin != "null");
    origin.into_iter().chain(["+".to_owned()]).collect()
}

/// Turns Google sign-in on with `google`'s OAuth client, or off with `None`.
/// Keycloak trusts Google's verified email and creates the user on the first sign-in.
pub async fn configure_google(state: &AppState, google: Option<GoogleSso>) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    let url = kc.url(&["identity-provider", "instances", GOOGLE])?;
    let enabled = google.is_some();
    let exists = match kc
        .send(kc.request(Method::GET, url.clone()), "identity provider")
        .await
    {
        Ok(_) => true,
        Err(Error::NotFound { .. }) => false,
        Err(error) => return Err(error),
    };
    match (google, exists) {
        (Some(google), true) => {
            kc.send(
                kc.request(Method::PUT, url).json(&google_rep(&google)),
                "identity provider",
            )
            .await?;
        }
        (Some(google), false) => {
            let create = kc.url(&["identity-provider", "instances"])?;
            kc.send(
                kc.request(Method::POST, create).json(&google_rep(&google)),
                "identity provider",
            )
            .await?;
        }
        (None, true) => {
            kc.send(kc.request(Method::DELETE, url), "identity provider")
                .await?;
        }
        (None, false) => {}
    }
    settings::set(state.db()?.pool(), GOOGLE_SETTING, &enabled).await
}

/// The stored public URL, else `https://<domain>` when the config names a domain.
pub(crate) async fn public_url(state: &AppState, pool: &PgPool) -> Result<Option<String>> {
    let stored = settings::get::<String>(pool, PUBLIC_URL_SETTING).await?;
    Ok(stored.or_else(|| {
        state
            .config()
            .domain
            .as_ref()
            .map(|domain| format!("https://{domain}"))
    }))
}

async fn ensure_realm(kc: &Keycloak, public: Option<&str>) -> Result<()> {
    match kc
        .send(kc.request(Method::GET, kc.url(&[])?), "realm")
        .await
    {
        Ok(_) => match public {
            Some(url) => put_frontend_url(kc, url).await,
            None => Ok(()),
        },
        Err(Error::NotFound { .. }) => {
            let rep = realm_rep(kc.realm(), public);
            kc.send(
                kc.request(Method::POST, kc.realms_url()?).json(&rep),
                "realm",
            )
            .await?;
            Ok(())
        }
        Err(error) => Err(error),
    }
}

async fn put_frontend_url(kc: &Keycloak, url: &str) -> Result<()> {
    let body = json!({"attributes": {"frontendUrl": format!("{url}/kc")}});
    kc.send(kc.request(Method::PUT, kc.url(&[])?).json(&body), "realm")
        .await?;
    Ok(())
}

fn realm_rep(realm: &str, public: Option<&str>) -> Value {
    let mut rep = json!({
        "realm": realm,
        "enabled": true,
        "displayName": "Omegastar Zero",
        "registrationAllowed": false,
        "loginWithEmailAllowed": true,
        "registrationEmailAsUsername": true,
        "duplicateEmailsAllowed": false,
        "resetPasswordAllowed": false,
        "rememberMe": true,
        "sslRequired": "external",
        "bruteForceProtected": true,
        "accessTokenLifespan": 900,
        "ssoSessionIdleTimeout": 86400,
        "ssoSessionMaxLifespan": 2_592_000,
    });
    if let (Some(url), Some(object)) = (public, rep.as_object_mut()) {
        object.insert(
            "attributes".to_owned(),
            json!({"frontendUrl": format!("{url}/kc")}),
        );
    }
    rep
}

/// Permission roles of every module (`admin` includes `write` includes `read`),
/// then `admin` with every module's admin role, `member` and `guest` with their fixed sets.
pub(crate) fn role_plan(ids: &[&str]) -> Vec<RolePlan> {
    let catalog = catalog_of(ids.iter().copied());
    let pick = |wanted: &dyn Fn(&str) -> bool| -> Vec<String> {
        catalog.iter().filter(|p| wanted(p)).cloned().collect()
    };
    let mut plan: Vec<RolePlan> = ids
        .iter()
        .flat_map(|id| {
            let read = format!("{id}:read");
            let write = format!("{id}:write");
            [
                (read.clone(), vec![]),
                (write.clone(), vec![read.clone()]),
                (format!("{id}:admin"), vec![write, read]),
            ]
        })
        .map(|(name, composites)| RolePlan { name, composites })
        .collect();
    for (name, composites) in [
        ("admin", pick(&|p| p.ends_with(":admin"))),
        ("member", pick(&|p| MEMBER_ROLES.contains(&p))),
        ("guest", pick(&|p| GUEST_ROLES.contains(&p))),
    ] {
        plan.push(RolePlan {
            name: name.to_owned(),
            composites,
        });
    }
    plan
}

async fn ensure_roles(kc: &Keycloak, plan: &[RolePlan]) -> Result<()> {
    for role in plan {
        let body = json!({"name": role.name, "description": format!("omz {}", role.name)});
        ignore_conflict(
            kc.send(
                kc.request(Method::POST, kc.url(&["roles"])?).json(&body),
                "role",
            )
            .await,
        )?;
    }
    let mut url = kc.url(&["roles"])?;
    url.query_pairs_mut()
        .append_pair("briefRepresentation", "true")
        .append_pair("max", "10000");
    let reps: Vec<Value> = kc.get_json(url, "role").await?;
    let by_name: HashMap<&str, Value> = reps
        .iter()
        .filter_map(|rep| {
            let name = rep.get("name")?.as_str()?;
            Some((name, json!({"id": rep.get("id"), "name": name})))
        })
        .collect();
    for role in plan {
        set_composites(kc, &role.name, &role.composites, &by_name, Extra::Remove).await?;
    }
    let default_role = format!("default-roles-{}", kc.realm());
    set_composites(
        kc,
        &default_role,
        &["member".to_owned()],
        &by_name,
        Extra::Keep,
    )
    .await
}

/// Whether composites outside the plan stay, as Keycloak's own ones in the default role do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Extra {
    Keep,
    Remove,
}

pub(crate) async fn set_composites(
    kc: &Keycloak,
    role: &str,
    wanted: &[String],
    by_name: &HashMap<&str, Value>,
    extra: Extra,
) -> Result<()> {
    let url = kc.url(&["roles", role, "composites"])?;
    let current: Vec<Value> = kc.get_json(url.clone(), "role").await?;
    let names: Vec<String> = current
        .iter()
        .filter_map(|rep| rep.get("name")?.as_str().map(str::to_owned))
        .collect();
    let (add, remove) = differences(&names, wanted);
    let add: Vec<&Value> = add
        .iter()
        .filter_map(|name| by_name.get(name.as_str()))
        .collect();
    if !add.is_empty() {
        kc.send(kc.request(Method::POST, url.clone()).json(&add), "role")
            .await?;
    }
    let remove: Vec<&Value> = current
        .iter()
        .filter(|rep| {
            rep.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| remove.iter().any(|r| r == n))
        })
        .collect();
    if extra == Extra::Remove && !remove.is_empty() {
        kc.send(kc.request(Method::DELETE, url).json(&remove), "role")
            .await?;
    }
    Ok(())
}

async fn client_uuid(kc: &Keycloak) -> Result<Option<String>> {
    client_uuid_of(kc, CLIENT_ID).await
}

async fn client_uuid_of(kc: &Keycloak, client_id: &str) -> Result<Option<String>> {
    let mut url = kc.url(&["clients"])?;
    url.query_pairs_mut().append_pair("clientId", client_id);
    let clients: Vec<Value> = kc.get_json(url, "client").await?;
    Ok(clients
        .first()
        .and_then(|client| client.get("id")?.as_str())
        .map(str::to_owned))
}

async fn ensure_client(kc: &Keycloak, secret: &str, public: Option<&str>) -> Result<()> {
    let rep = client_rep(secret, public);
    let id = if let Some(id) = client_uuid(kc).await? {
        let url = kc.url(&["clients", &id])?;
        kc.send(kc.request(Method::PUT, url).json(&rep), "client")
            .await?;
        id
    } else {
        let url = kc.url(&["clients"])?;
        let response = kc
            .send(kc.request(Method::POST, url).json(&rep), "client")
            .await?;
        let location = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|location| location.rsplit('/').next())
            .map(str::to_owned);
        location.ok_or_else(|| keycloak_error("Keycloak did not return the client id"))?
    };
    grant_realm_admin(kc, &id).await
}

async fn grant_realm_admin(kc: &Keycloak, client: &str) -> Result<()> {
    let account: Value = kc
        .get_json(
            kc.url(&["clients", client, "service-account-user"])?,
            "client",
        )
        .await?;
    let account = account
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| keycloak_error("the client has no service account"))?;
    let management = client_uuid_of(kc, "realm-management")
        .await?
        .ok_or_else(|| keycloak_error("the realm has no realm-management client"))?;
    let role: Value = kc
        .get_json(
            kc.url(&["clients", &management, "roles", "realm-admin"])?,
            "role",
        )
        .await?;
    let body = json!([{"id": role.get("id"), "name": "realm-admin"}]);
    let url = kc.url(&["users", account, "role-mappings", "clients", &management])?;
    kc.send(kc.request(Method::POST, url).json(&body), "role")
        .await?;
    Ok(())
}

fn redirect_uris(public: Option<&str>) -> Vec<String> {
    public
        .map(|url| format!("{url}{CALLBACK_PATH}"))
        .into_iter()
        .chain([CALLBACK_PATH.to_owned()])
        .collect()
}

fn client_rep(secret: &str, public: Option<&str>) -> Value {
    json!({
        "clientId": CLIENT_ID,
        "name": "Omegastar Zero server",
        "protocol": "openid-connect",
        "enabled": true,
        "publicClient": false,
        "clientAuthenticatorType": "client-secret",
        "secret": secret,
        "standardFlowEnabled": true,
        "directAccessGrantsEnabled": true,
        "serviceAccountsEnabled": true,
        "implicitFlowEnabled": false,
        "frontchannelLogout": true,
        "rootUrl": public.unwrap_or_default(),
        "baseUrl": "/",
        "redirectUris": redirect_uris(public),
        "webOrigins": ["+"],
        "attributes": {"post.logout.redirect.uris": "+", "pkce.code.challenge.method": "S256"},
        "defaultClientScopes": ["profile", "email", "roles", "web-origins", "basic", "acr"],
        "optionalClientScopes": [ADMIN_SCOPE, "offline_access"],
    })
}

async fn ensure_profile(kc: &Keycloak) -> Result<()> {
    let url = kc.url(&["users", "profile"])?;
    let profile: Value = kc.get_json(url.clone(), "user profile").await?;
    kc.send(
        kc.request(Method::PUT, url).json(&merge_profile(profile)),
        "user profile",
    )
    .await?;
    Ok(())
}

/// The user profile with the server's attributes added, names optional and unmanaged attributes on.
pub(crate) fn merge_profile(mut profile: Value) -> Value {
    let Some(object) = profile.as_object_mut() else {
        return profile;
    };
    object.insert("unmanagedAttributePolicy".to_owned(), json!("ENABLED"));
    let attributes = object.entry("attributes").or_insert_with(|| json!([]));
    let Some(attributes) = attributes.as_array_mut() else {
        return profile;
    };
    for attribute in attributes.iter_mut() {
        let name = attribute.get("name").and_then(Value::as_str);
        if matches!(name, Some("firstName" | "lastName"))
            && let Some(attribute) = attribute.as_object_mut()
        {
            attribute.remove("required");
        }
    }
    for (name, display, editors) in PROFILE {
        let present = attributes
            .iter()
            .any(|a| a.get("name").and_then(Value::as_str) == Some(name));
        if !present {
            let edit = match editors {
                Editors::Admin => json!(["admin"]),
                Editors::AdminAndUser => json!(["admin", "user"]),
            };
            attributes.push(json!({
                "name": name,
                "displayName": display,
                "permissions": {"view": ["admin", "user"], "edit": edit},
                "multivalued": name == SECONDARY_EMAILS,
            }));
        }
    }
    profile
}

fn google_rep(google: &GoogleSso) -> Value {
    json!({
        "alias": GOOGLE,
        "providerId": GOOGLE,
        "displayName": "Google",
        "enabled": true,
        "trustEmail": true,
        "storeToken": false,
        "addReadTokenRoleOnCreate": false,
        "firstBrokerLoginFlowAlias": "first broker login",
        "hideOnLogin": false,
        "config": {
            "clientId": google.client_id,
            "clientSecret": google.client_secret.expose(),
            "defaultScope": "openid profile email",
            "syncMode": "IMPORT",
            "useUserIpParam": "false",
            "offlineAccess": "false",
        },
    })
}

pub(crate) fn ignore_conflict<T>(result: Result<T>) -> Result<()> {
    match result {
        Ok(_) | Err(Error::Conflict { .. }) => Ok(()),
        Err(error) => Err(error),
    }
}

fn keycloak_error(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "keycloak_error",
        message: message.to_owned(),
        hint: "Check the Keycloak realm, then run setup again.",
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use axum::http::StatusCode;
    use omz_core::Error;

    use super::{
        RolePlan, client_rep, ignore_conflict, merge_profile, passkey_policy, realm_rep,
        redirect_uris, role_plan, rp_id, web_origins,
    };

    #[test]
    fn passkeys_need_a_domain_name() {
        let cases = [
            ("https://work.example.com", Some("work.example.com")),
            ("https://work.example.com:8443/", Some("work.example.com")),
            ("http://localhost:7555", Some("localhost")),
            ("https://localhost", Some("localhost")),
            ("http://work.example.com", None),
            ("https://203.0.113.7:7443", None),
            ("https://[2001:db8::1]:7443", None),
            ("not a url", None),
        ];
        for (url, want) in cases {
            assert_eq!(rp_id(url).as_deref(), want, "{url}");
        }
    }

    #[test]
    fn the_passkey_policy_follows_the_domain() {
        let on = passkey_policy(Some("work.example.com"));
        assert_eq!(on["webAuthnPolicyPasswordlessRpId"], "work.example.com");
        assert_eq!(on["webAuthnPolicyPasswordlessPasskeysEnabled"], true);
        assert_eq!(on["webAuthnPolicyPasswordlessMediation"], "conditional");
        assert_eq!(on["webAuthnPolicyPasswordlessResidentKey"], "required");
        assert_eq!(
            on["webAuthnPolicyPasswordlessUserVerificationRequirement"],
            "required"
        );
        let off = passkey_policy(None);
        assert_eq!(off["webAuthnPolicyPasswordlessRpId"], "");
        assert_eq!(off["webAuthnPolicyPasswordlessPasskeysEnabled"], false);
    }

    #[test]
    fn web_origins_are_the_public_origin() {
        assert_eq!(
            web_origins("https://work.example.com/"),
            ["https://work.example.com", "+"]
        );
        assert_eq!(
            web_origins("https://203.0.113.7:7443"),
            ["https://203.0.113.7:7443", "+"]
        );
        assert_eq!(web_origins("nonsense"), ["+"]);
    }

    #[test]
    fn only_conflicts_are_ignored() {
        assert!(ignore_conflict(Ok(1)).is_ok());
        let exists = Error::Conflict {
            code: "already_exists",
            message: "exists".into(),
        };
        assert!(ignore_conflict::<()>(Err(exists)).is_ok());
        let other = Error::Domain {
            status: StatusCode::BAD_GATEWAY,
            code: "keycloak_error",
            message: "down".into(),
            hint: "",
        };
        assert!(matches!(
            ignore_conflict::<()>(Err(other)),
            Err(Error::Domain {
                code: "keycloak_error",
                ..
            })
        ));
        assert!(matches!(
            ignore_conflict::<()>(Err(Error::NotFound { what: "role" })),
            Err(Error::NotFound { .. })
        ));
    }

    fn plan(name: &str, composites: &[&str]) -> RolePlan {
        RolePlan {
            name: name.to_owned(),
            composites: composites.iter().map(|c| (*c).to_owned()).collect(),
        }
    }

    #[test]
    fn roles_nest_per_module_and_admin_takes_every_admin_role() {
        assert_eq!(
            role_plan(&["people", "chat"]),
            vec![
                plan("people:read", &[]),
                plan("people:write", &["people:read"]),
                plan("people:admin", &["people:write", "people:read"]),
                plan("chat:read", &[]),
                plan("chat:write", &["chat:read"]),
                plan("chat:admin", &["chat:write", "chat:read"]),
                plan("admin", &["people:admin", "chat:admin"]),
                plan("member", &["people:read", "chat:read", "chat:write"]),
                plan("guest", &["people:read", "chat:read", "chat:write"]),
            ]
        );
    }

    #[test]
    fn members_and_guests_get_fixed_sets_of_present_modules() {
        let ids = [
            "access",
            "people",
            "connections",
            "passwords",
            "chat",
            "docs",
            "notify",
            "meet",
            "platform",
        ];
        let plan = role_plan(&ids);
        let composites = |name: &str| {
            plan.iter()
                .find(|role| role.name == name)
                .unwrap()
                .composites
                .clone()
        };
        assert_eq!(
            composites("member"),
            [
                "people:read",
                "connections:read",
                "passwords:read",
                "passwords:write",
                "chat:read",
                "chat:write",
                "docs:read",
                "docs:write",
                "notify:read",
                "notify:write",
                "meet:read",
                "meet:write"
            ]
        );
        assert_eq!(
            composites("guest"),
            [
                "people:read",
                "chat:read",
                "chat:write",
                "notify:read",
                "notify:write"
            ]
        );
        assert_eq!(composites("admin").len(), ids.len());
        let partial = role_plan(&["docs", "access"]);
        let member = partial.iter().find(|role| role.name == "member").unwrap();
        assert_eq!(member.composites, ["docs:read", "docs:write"]);
        let guest = partial.iter().find(|role| role.name == "guest").unwrap();
        assert_eq!(guest.composites, Vec::<String>::new());
    }

    #[test]
    fn secondary_emails_are_many_and_only_admins_edit_them() {
        let merged = merge_profile(json!({"attributes": []}));
        let attributes = merged["attributes"].as_array().unwrap();
        let find = |name: &str| attributes.iter().find(|a| a["name"] == name).unwrap();
        assert_eq!(find("secondary_emails")["multivalued"], json!(true));
        assert_eq!(
            find("secondary_emails")["permissions"]["edit"],
            json!(["admin"])
        );
        assert_eq!(find("photo_version")["multivalued"], json!(false));
    }

    #[test]
    fn profile_gains_attributes_once_and_names_become_optional() {
        let start = json!({
            "attributes": [
                {"name": "username"},
                {"name": "firstName", "required": {"roles": ["user"]}},
                {"name": "lastName", "required": {"roles": ["user"]}},
                {"name": "email", "required": {"roles": ["user"]}},
                {"name": "title", "displayName": "Job"},
            ],
            "groups": [],
        });
        let merged = merge_profile(start);
        assert_eq!(merged["unmanagedAttributePolicy"], json!("ENABLED"));
        let attributes = merged["attributes"].as_array().unwrap();
        let names: Vec<&str> = attributes
            .iter()
            .map(|a| a["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "username",
                "firstName",
                "lastName",
                "email",
                "title",
                "department",
                "manager_id",
                "phone",
                "location",
                "timezone",
                "pronouns",
                "photo_version",
                "secondary_emails"
            ]
        );
        assert!(attributes[1].get("required").is_none());
        assert!(attributes[2].get("required").is_none());
        assert_eq!(attributes[3]["required"], json!({"roles": ["user"]}));
        assert_eq!(attributes[4]["displayName"], json!("Job"));
        assert_eq!(attributes[5]["permissions"]["edit"], json!(["admin"]));
        assert_eq!(
            attributes[7]["permissions"]["edit"],
            json!(["admin", "user"])
        );
        assert_eq!(merge_profile(merged.clone()), merged);
        assert_eq!(
            merge_profile(json!({}))["attributes"]
                .as_array()
                .unwrap()
                .len(),
            9
        );
        assert_eq!(merge_profile(json!("odd")), json!("odd"));
        assert_eq!(
            merge_profile(json!({"attributes": 1}))["attributes"],
            json!(1)
        );
    }

    #[test]
    fn redirects_follow_the_public_url() {
        assert_eq!(
            redirect_uris(Some("https://work.example.com")),
            [
                "https://work.example.com/api/auth/callback",
                "/api/auth/callback"
            ]
        );
        assert_eq!(redirect_uris(None), ["/api/auth/callback"]);
        let client = client_rep("s3cret", Some("https://work.example.com"));
        assert_eq!(client["rootUrl"], json!("https://work.example.com"));
        assert_eq!(client["secret"], json!("s3cret"));
        assert_eq!(client_rep("s", None)["rootUrl"], json!(""));
    }

    #[test]
    fn realm_frontend_url_is_the_public_url_under_kc() {
        let rep = realm_rep("omz", Some("https://work.example.com"));
        assert_eq!(rep["realm"], json!("omz"));
        assert_eq!(
            rep["attributes"]["frontendUrl"],
            json!("https://work.example.com/kc")
        );
        assert_eq!(realm_rep("omz", None).get("attributes"), None::<&Value>);
    }
}
