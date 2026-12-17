use axum::http::header::{AUTHORIZATION, COOKIE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use omz_core::{Error, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tracing::warn;
use uuid::Uuid;

/// Name of the cookie that carries the session token.
pub const SESSION_COOKIE: &str = "omz_session";
pub(crate) const SESSION_PREFIX: &str = "omz_s_";
pub(crate) const KEY_PREFIX: &str = "omz_k_";
pub(crate) const SESSION_DAYS: i64 = 30;
const SESSION_SECONDS: i64 = SESSION_DAYS * 24 * 60 * 60;

/// Credentials found in request headers, before any lookup.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Credential<'a> {
    None,
    Setup,
    Session { token: &'a str, source: Source },
    ApiKey(&'a str),
}

/// Where a session token came from. A stale cookie is ignored; a stale bearer token is an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    Header,
    Cookie,
}

/// Reads `Authorization: Setup …`, `Authorization: Bearer omz_s_…|omz_k_…`, then the session cookie.
/// Bearer tokens of other systems, such as Keycloak's through the `/kc` proxy, are not ours and are skipped.
pub(crate) fn credential(headers: &HeaderMap) -> Credential<'_> {
    let authorization = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    if let Some(value) = authorization {
        if value.starts_with("Setup ") {
            return Credential::Setup;
        }
        if let Some(token) = value.strip_prefix("Bearer ").map(str::trim) {
            if token.starts_with(SESSION_PREFIX) {
                return Credential::Session {
                    token,
                    source: Source::Header,
                };
            }
            if token.starts_with(KEY_PREFIX) {
                return Credential::ApiKey(token);
            }
        }
    }
    session_cookie_value(headers).map_or(Credential::None, |token| Credential::Session {
        token,
        source: Source::Cookie,
    })
}

fn session_cookie_value(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, value)| *name == SESSION_COOKIE && !value.is_empty())
        .map(|(_, value)| value)
}

/// The `Set-Cookie` value that stores a session token in the browser for 30 days.
pub fn session_cookie(token: &str) -> HeaderValue {
    let cookie = format!(
        "{SESSION_COOKIE}={token}; Path=/; Max-Age={SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax"
    );
    HeaderValue::from_str(&cookie).unwrap_or_else(|error| {
        warn!(%error, "session token is not a valid cookie value");
        clear_session_cookie()
    })
}

/// The `Set-Cookie` value that removes the session cookie.
pub(crate) fn clear_session_cookie() -> HeaderValue {
    HeaderValue::from_static("omz_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax")
}

/// `prefix` followed by 32 random bytes in base64url.
pub fn random_token(prefix: &str) -> Result<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "random_failed",
        message: format!("cannot read random bytes: {error}"),
        hint: "Check the server's entropy source.",
    })?;
    Ok(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes)))
}

/// What the database stores instead of a token.
pub fn hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// The one-time password an invite link carries, derived from its token so that nothing stores it.
pub fn invite_password(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(
        format!("omz-invite-password:{token}").as_bytes(),
    ))
}

/// Whether `a` and `b` are equal, in a time that does not depend on where they differ.
pub fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0_u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// The PKCE S256 challenge of `verifier`.
pub(crate) fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Claims the server reads from a Keycloak access token it received directly from Keycloak.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Claims {
    pub(crate) sub: Uuid,
}

/// The claims of a JWT, without checking the signature: only for tokens fetched from Keycloak itself.
pub(crate) fn claims(jwt: &str) -> Result<Claims> {
    let invalid = |message: String| Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "keycloak_error",
        message,
        hint: "Check the Keycloak realm and client settings.",
    };
    let payload = jwt
        .split('.')
        .nth(1)
        .ok_or_else(|| invalid("Keycloak returned a malformed token".to_owned()))?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .map_err(|error| invalid(format!("Keycloak token is not base64url: {error}")))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| invalid(format!("Keycloak token claims are unreadable: {error}")))
}

#[cfg(test)]
mod tests {
    use axum::http::header::{AUTHORIZATION, COOKIE};
    use axum::http::{HeaderMap, HeaderName, HeaderValue};
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use omz_core::Error;
    use uuid::Uuid;

    use super::{
        Credential, Source, claims, credential, hash, invite_password, pkce_challenge,
        random_token, same_secret, session_cookie,
    };

    #[test]
    fn invite_passwords_follow_the_token_and_compare_in_full() {
        let one = invite_password("token-a");
        assert_eq!(one, invite_password("token-a"));
        assert_ne!(one, invite_password("token-b"));
        assert_eq!(one.len(), 43);
        assert!(same_secret(&one, &invite_password("token-a")));
        assert!(!same_secret(&one, &invite_password("token-b")));
        assert!(!same_secret("abc", "abcd"));
        assert!(!same_secret("abc", "abd"));
        assert!(same_secret("", ""));
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(
                HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        headers
    }

    #[test]
    fn credentials_are_read_from_authorization_then_cookie() {
        let session = |token, source| Credential::Session { token, source };
        let cases = [
            (vec![], Credential::None),
            (vec![("authorization", "Setup abc")], Credential::Setup),
            (
                vec![("authorization", "Bearer omz_s_abc")],
                session("omz_s_abc", Source::Header),
            ),
            (
                vec![("authorization", "Bearer omz_k_abc")],
                Credential::ApiKey("omz_k_abc"),
            ),
            (
                vec![("authorization", "Bearer eyJhbGciOi")],
                Credential::None,
            ),
            (vec![("authorization", "Basic eA==")], Credential::None),
            (
                vec![("cookie", "a=1; omz_session=omz_s_c; b=2")],
                session("omz_s_c", Source::Cookie),
            ),
            (
                vec![("cookie", "a=1"), ("cookie", "omz_session=omz_s_d")],
                session("omz_s_d", Source::Cookie),
            ),
            (vec![("cookie", "omz_session=; other=x")], Credential::None),
            (vec![("cookie", "xomz_session=omz_s_e")], Credential::None),
            (
                vec![
                    ("authorization", "Bearer eyJ"),
                    ("cookie", "omz_session=omz_s_f"),
                ],
                session("omz_s_f", Source::Cookie),
            ),
            (
                vec![
                    ("authorization", "Bearer omz_k_g"),
                    ("cookie", "omz_session=omz_s_h"),
                ],
                Credential::ApiKey("omz_k_g"),
            ),
        ];
        for (pairs, expected) in cases {
            assert_eq!(credential(&headers(&pairs)), expected, "{pairs:?}");
        }
        let mut both = headers(&[("cookie", "omz_session=omz_s_x")]);
        both.insert(AUTHORIZATION, HeaderValue::from_static("Setup t"));
        assert_eq!(credential(&both), Credential::Setup);
        assert!(both.contains_key(COOKIE));
    }

    #[test]
    fn tokens_are_prefixed_random_and_hashed() {
        let a = random_token("omz_s_").unwrap();
        let b = random_token("omz_s_").unwrap();
        assert!(a.starts_with("omz_s_"));
        assert_eq!(a.len(), "omz_s_".len() + 43);
        assert_ne!(a, b);
        assert_eq!(hash(&a).len(), 32);
        assert_eq!(hash(&a), hash(&a.clone()));
        assert_ne!(hash(&a), hash(&b));
        assert_eq!(
            hex::encode(hash("abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn pkce_matches_the_rfc_example() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn session_cookie_is_http_only_secure_and_lax() {
        assert_eq!(
            session_cookie("omz_s_abc").to_str().unwrap(),
            "omz_session=omz_s_abc; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax"
        );
        assert_eq!(
            session_cookie("bad\nvalue").to_str().unwrap(),
            "omz_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
        );
    }

    #[test]
    fn claims_come_from_the_token_payload() {
        let id = Uuid::now_v7();
        let payload =
            URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"{id}","email":"a@example.com"}}"#));
        assert_eq!(claims(&format!("h.{payload}.s")).unwrap().sub, id);
        assert_eq!(claims(&format!("h.{payload}==.s")).unwrap().sub, id);
        for bad in ["nodots", "h.!!.s", "h.e30.s"] {
            assert!(
                matches!(
                    claims(bad),
                    Err(Error::Domain {
                        code: "keycloak_error",
                        ..
                    })
                ),
                "{bad}"
            );
        }
    }
}
