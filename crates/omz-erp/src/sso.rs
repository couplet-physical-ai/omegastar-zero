//! Sign-in to the ERP's own pages through Omegastar Zero:
//! a confidential Keycloak client whose tokens carry the person's permissions in the `omz_roles` claim,
//! which the bridge maps onto `ERPNext` roles at every sign-in.

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result, settings};
use omz_identity::PUBLIC_URL_SETTING;
use omz_identity::kc::Keycloak;
use reqwest::Method;
use reqwest::header::LOCATION;
use serde_json::{Value, json};

/// The client id in Keycloak.
pub(crate) const CLIENT_ID: &str = "omz-erp";
/// The provider name in the ERP; it is also the last segment of the redirect path.
pub(crate) const PROVIDER: &str = "omz";
const MAPPER: &str = "omz roles";

/// The Social Login Key the bridge writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Sso {
    pub(crate) client_id: String,
    pub(crate) client_secret: String,
    /// Where the ERP's server reaches Keycloak's `OpenID` endpoints.
    pub(crate) base_url: String,
    /// Where browsers go to sign in.
    pub(crate) authorize_url: String,
}

impl Sso {
    pub(crate) fn json(&self) -> Value {
        json!({
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "base_url": self.base_url,
            "authorize_url": self.authorize_url,
            "label": "Omegastar Zero",
        })
    }
}

/// Where the ERP sends people back after they signed in.
pub(crate) fn redirect_uri(erp_url: &str) -> String {
    format!(
        "{}/api/method/frappe.integrations.oauth2_logins.custom/{PROVIDER}",
        erp_url.trim_end_matches('/')
    )
}

/// The Keycloak client for the ERP at `erp_url`, with `secret`.
pub(crate) fn client_rep(erp_url: &str, secret: &str) -> Value {
    let base = erp_url.trim_end_matches('/');
    json!({
        "clientId": CLIENT_ID,
        "name": "ERP",
        "enabled": true,
        "protocol": "openid-connect",
        "publicClient": false,
        "clientAuthenticatorType": "client-secret",
        "secret": secret,
        "standardFlowEnabled": true,
        "implicitFlowEnabled": false,
        "directAccessGrantsEnabled": false,
        "serviceAccountsEnabled": false,
        "frontchannelLogout": true,
        "rootUrl": base,
        "baseUrl": format!("{base}/app"),
        "redirectUris": [redirect_uri(base)],
        "webOrigins": [base],
        "attributes": {"post.logout.redirect.uris": format!("{base}/*")},
        "protocolMappers": [mapper()],
    })
}

/// Realm roles, effective ones included, as the `omz_roles` claim of every token and of userinfo.
pub(crate) fn mapper() -> Value {
    json!({
        "name": MAPPER,
        "protocol": "openid-connect",
        "protocolMapper": "oidc-usermodel-realm-role-mapper",
        "consentRequired": false,
        "config": {
            "multivalued": "true",
            "claim.name": "omz_roles",
            "jsonType.label": "String",
            "id.token.claim": "true",
            "access.token.claim": "true",
            "userinfo.token.claim": "true",
            "introspection.token.claim": "true",
        },
    })
}

/// `<keycloak>/realms/<realm>/protocol/openid-connect`.
pub(crate) fn oidc_base(keycloak: &str, realm: &str) -> String {
    format!(
        "{}/realms/{realm}/protocol/openid-connect",
        keycloak.trim_end_matches('/')
    )
}

/// The public Keycloak address: the server's public URL with `/kc`, else the configured one.
pub(crate) fn public_keycloak(public_url: Option<&str>, configured: &str) -> String {
    match public_url
        .map(|url| url.trim_end_matches('/'))
        .filter(|url| !url.is_empty())
    {
        Some(url) => format!("{url}/kc"),
        None => configured.trim_end_matches('/').to_owned(),
    }
}

/// Creates or updates the client and its claim mapper; returns what the ERP needs to use it.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn ensure(state: &AppState, erp_url: &str, secret: &str) -> Result<Sso> {
    let configured = state
        .config()
        .keycloak
        .url
        .clone()
        .ok_or_else(|| Error::Domain {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "not_ready",
            message: "no Keycloak URL is configured".to_owned(),
            hint: "Set [keycloak] url in server.toml.",
        })?;
    let kc = Keycloak::new(state).await?;
    let rep = client_rep(erp_url, secret);
    let id = if let Some(id) = client_id(&kc).await? {
        kc.send(
            kc.request(Method::PUT, kc.url(&["clients", &id])?)
                .json(&rep),
            "client",
        )
        .await?;
        ensure_mapper(&kc, &id).await?;
        id
    } else {
        let response = kc
            .send(
                kc.request(Method::POST, kc.url(&["clients"])?).json(&rep),
                "client",
            )
            .await?;
        let created = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|location| location.rsplit('/').next())
            .map(str::to_owned);
        created.unwrap_or_default()
    };
    tracing::info!(client = %id, "the ERP sign-in client is set");
    let public = settings::get::<String>(state.db()?.pool(), PUBLIC_URL_SETTING).await?;
    Ok(Sso {
        client_id: CLIENT_ID.to_owned(),
        client_secret: secret.to_owned(),
        base_url: oidc_base(&configured, kc.realm()),
        authorize_url: format!(
            "{}/auth",
            oidc_base(&public_keycloak(public.as_deref(), &configured), kc.realm())
        ),
    })
}

/// Removes the client; nothing when there is none.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn remove(state: &AppState) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    if let Some(id) = client_id(&kc).await? {
        kc.send(
            kc.request(Method::DELETE, kc.url(&["clients", &id])?),
            "client",
        )
        .await?;
    }
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn client_id(kc: &Keycloak) -> Result<Option<String>> {
    let mut url = kc.url(&["clients"])?;
    url.query_pairs_mut().append_pair("clientId", CLIENT_ID);
    let clients: Vec<Value> = kc.get_json(url, "client").await?;
    Ok(clients
        .first()
        .and_then(|client| client.get("id")?.as_str())
        .map(str::to_owned))
}

#[cfg_attr(test, mutants::skip)]
async fn ensure_mapper(kc: &Keycloak, client: &str) -> Result<()> {
    let url = kc.url(&["clients", client, "protocol-mappers", "models"])?;
    let mappers: Vec<Value> = kc.get_json(url.clone(), "client").await?;
    if has_mapper(&mappers) {
        return Ok(());
    }
    kc.send(kc.request(Method::POST, url).json(&mapper()), "client")
        .await
        .map(drop)
}

pub(crate) fn has_mapper(mappers: &[Value]) -> bool {
    mappers
        .iter()
        .any(|m| m.get("name").and_then(Value::as_str) == Some(MAPPER))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Sso, client_rep, has_mapper, mapper, oidc_base, public_keycloak, redirect_uri};

    #[test]
    fn the_client_is_confidential_without_pkce() {
        let rep = client_rep("https://erp.example.com/", "s3cret");
        assert_eq!(rep["clientId"], "omz-erp");
        assert_eq!(rep["publicClient"], false);
        assert_eq!(rep["secret"], "s3cret");
        assert_eq!(rep["directAccessGrantsEnabled"], false);
        assert!(
            rep["attributes"]
                .get("pkce.code.challenge.method")
                .is_none()
        );
        assert_eq!(
            rep["redirectUris"][0],
            "https://erp.example.com/api/method/frappe.integrations.oauth2_logins.custom/omz"
        );
        assert_eq!(rep["webOrigins"][0], "https://erp.example.com");
        assert_eq!(rep["baseUrl"], "https://erp.example.com/app");
        assert_eq!(rep["protocolMappers"][0], mapper());
        assert_eq!(mapper()["config"]["claim.name"], "omz_roles");
        assert_eq!(mapper()["config"]["userinfo.token.claim"], "true");
    }

    #[test]
    fn addresses() {
        assert_eq!(
            redirect_uri("https://h"),
            "https://h/api/method/frappe.integrations.oauth2_logins.custom/omz"
        );
        assert_eq!(
            oidc_base("http://127.0.0.1:8180/kc/", "omz"),
            "http://127.0.0.1:8180/kc/realms/omz/protocol/openid-connect"
        );
        assert_eq!(
            public_keycloak(Some("https://omz.example.com/"), "http://x/kc"),
            "https://omz.example.com/kc"
        );
        assert_eq!(public_keycloak(Some(""), "http://x/kc/"), "http://x/kc");
        assert_eq!(public_keycloak(None, "http://x/kc"), "http://x/kc");
    }

    #[test]
    fn mappers_are_found_by_name() {
        assert!(has_mapper(&[json!({"name": "omz roles"})]));
        assert!(!has_mapper(&[json!({"name": "email"})]));
        assert!(!has_mapper(&[]));
        let sso = Sso {
            client_id: "omz-erp".to_owned(),
            client_secret: "s".to_owned(),
            base_url: "b".to_owned(),
            authorize_url: "a".to_owned(),
        };
        let body = sso.json();
        assert_eq!(body["authorize_url"], "a");
        assert_eq!(body["label"], "Omegastar Zero");
    }
}
