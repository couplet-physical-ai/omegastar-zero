//! Room tokens: HS256 JWTs that Jitsi's Prosody accepts for the authenticated domain.
//! The daemon signs one per caller and room; it always names the caller, never a shared account.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::error::Unspecified;
use ring::hmac;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// `iss`, which Prosody checks against `JWT_ACCEPTED_ISSUERS` and `JWT_APP_ID`.
pub const ISSUER: &str = "omz";
/// `aud`, which Prosody checks against `JWT_ACCEPTED_AUDIENCES`.
pub const AUDIENCE: &str = "jitsi";
/// `sub`: the XMPP domain of signed-in people.
pub const XMPP_DOMAIN: &str = "meet.jitsi";
/// How long a token lasts, in seconds. It only has to last until the join; the call itself goes on.
pub const LIFETIME: i64 = 3600;
/// Clock skew that `nbf` allows for.
const SKEW: i64 = 10;
const HEADER: &str = r#"{"alg":"HS256","typ":"JWT"}"#;
/// Longest room name, as in a slug.
pub const MAX_ROOM: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum TokenError {
    #[error("not a JWT")]
    Malformed,
    #[error("a JWT part is not base64url")]
    Encoding(#[from] base64::DecodeError),
    #[error("the signature does not match")]
    Signature(#[source] Unspecified),
    #[error("the token is expired or not valid yet")]
    Expired,
    #[error("cannot encode the claims")]
    Json(#[from] serde_json::Error),
}

/// What the token lets its holder do in the room.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// Can mute, remove and let people in.
    Moderator,
    Member,
}

/// The person a token is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    pub id: Uuid,
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claims {
    pub iss: String,
    pub aud: String,
    pub sub: String,
    /// The one room the token opens.
    pub room: String,
    pub iat: i64,
    pub nbf: i64,
    pub exp: i64,
    pub context: Context,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Context {
    pub user: User,
    pub features: Features,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub name: String,
    pub email: String,
    pub moderator: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Features {
    pub recording: bool,
    pub livestreaming: bool,
}

impl Claims {
    /// Claims for `caller` in `room`, issued at `now` (Unix seconds) and valid for [`LIFETIME`].
    pub fn new(caller: &Caller, room: &str, role: Role, now: i64) -> Self {
        Self {
            iss: ISSUER.to_owned(),
            aud: AUDIENCE.to_owned(),
            sub: XMPP_DOMAIN.to_owned(),
            room: room.to_owned(),
            iat: now,
            nbf: now - SKEW,
            exp: now + LIFETIME,
            context: Context {
                user: User {
                    id: caller.id.to_string(),
                    name: caller.name.clone(),
                    email: caller.email.clone(),
                    moderator: role == Role::Moderator,
                },
                features: Features {
                    recording: false,
                    livestreaming: false,
                },
            },
        }
    }
}

fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The signed token.
pub fn sign(claims: &Claims, secret: &[u8]) -> Result<String, TokenError> {
    let body = format!(
        "{}.{}",
        encode(HEADER.as_bytes()),
        encode(&serde_json::to_vec(claims)?)
    );
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let signature = hmac::sign(&key, body.as_bytes());
    Ok(format!("{body}.{}", encode(signature.as_ref())))
}

/// The claims of `token` when its signature matches `secret` and it is valid at `now`.
pub fn verify(token: &str, secret: &[u8], now: i64) -> Result<Claims, TokenError> {
    let (body, signature) = token.rsplit_once('.').ok_or(TokenError::Malformed)?;
    let (_, payload) = body.split_once('.').ok_or(TokenError::Malformed)?;
    let signature = URL_SAFE_NO_PAD.decode(signature)?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    hmac::verify(&key, body.as_bytes(), &signature).map_err(TokenError::Signature)?;
    let payload = URL_SAFE_NO_PAD.decode(payload)?;
    let claims: Claims = serde_json::from_slice(&payload)?;
    if now < claims.nbf || now >= claims.exp {
        return Err(TokenError::Expired);
    }
    Ok(claims)
}

/// Whether `room` can name a Jitsi room here: 1 to 64 lowercase letters, digits, `-` and `_`,
/// starting with a letter or digit. Zulip's call button makes 15-digit names.
pub fn valid_room(room: &str) -> bool {
    let mut chars = room.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && room.len() <= MAX_ROOM
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::Value;
    use uuid::Uuid;

    use ring::hmac::{HMAC_SHA256, Key, sign as hmac_sign};

    use super::{Caller, Claims, LIFETIME, Role, TokenError, sign, valid_room, verify};

    const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef";
    const NOW: i64 = 1_800_000_000;

    fn ada() -> Caller {
        Caller {
            id: Uuid::from_u128(7),
            name: "Ada Lovelace".to_owned(),
            email: "ada@example.com".to_owned(),
        }
    }

    fn part(token: &str, index: usize) -> Value {
        let text = token.split('.').nth(index).unwrap();
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(text).unwrap()).unwrap()
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "each case is one assertion; splitting them hides the matrix"
    )]
    fn a_token_names_the_caller_and_one_room_for_an_hour() {
        let token = sign(
            &Claims::new(&ada(), "weekly-ops", Role::Moderator, NOW),
            SECRET,
        )
        .unwrap();
        assert_eq!(token.split('.').count(), 3);
        assert_eq!(
            part(&token, 0),
            serde_json::json!({"alg": "HS256", "typ": "JWT"})
        );
        let claims = part(&token, 1);
        assert_eq!(claims["iss"], "omz");
        assert_eq!(claims["aud"], "jitsi");
        assert_eq!(claims["sub"], "meet.jitsi");
        assert_eq!(claims["room"], "weekly-ops");
        assert_eq!(claims["iat"], NOW);
        assert_eq!(claims["nbf"], NOW - 10);
        assert_eq!(claims["exp"], NOW + 3600);
        assert_eq!(
            claims["context"]["user"]["id"],
            Uuid::from_u128(7).to_string()
        );
        assert_eq!(claims["context"]["user"]["name"], "Ada Lovelace");
        assert_eq!(claims["context"]["user"]["email"], "ada@example.com");
        assert_eq!(claims["context"]["user"]["moderator"], true);
        assert_eq!(claims["context"]["features"]["recording"], false);
        assert_eq!(claims["context"]["features"]["livestreaming"], false);
        let back = verify(&token, SECRET, NOW).unwrap();
        assert_eq!(
            back,
            Claims::new(&ada(), "weekly-ops", Role::Moderator, NOW)
        );
        let guest = Claims::new(&ada(), "weekly-ops", Role::Member, NOW);
        assert!(!guest.context.user.moderator);
    }

    #[test]
    fn the_signature_is_hmac_sha256_over_header_and_payload() {
        let token = sign(&Claims::new(&ada(), "r", Role::Member, NOW), SECRET).unwrap();
        let (body, signature) = token.rsplit_once('.').unwrap();
        let key = Key::new(HMAC_SHA256, SECRET);
        let expected = hmac_sign(&key, body.as_bytes());
        assert_eq!(signature, URL_SAFE_NO_PAD.encode(expected.as_ref()));
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "each case is one assertion; splitting them hides the matrix"
    )]
    fn forged_expired_early_and_broken_tokens_are_refused() {
        let token = sign(&Claims::new(&ada(), "r", Role::Moderator, NOW), SECRET).unwrap();
        assert!(matches!(
            verify(&token, b"another secret", NOW),
            Err(TokenError::Signature(_))
        ));
        assert!(verify(&token, SECRET, NOW + LIFETIME - 1).is_ok());
        assert!(matches!(
            verify(&token, SECRET, NOW + LIFETIME),
            Err(TokenError::Expired)
        ));
        assert!(verify(&token, SECRET, NOW - 10).is_ok());
        assert!(matches!(
            verify(&token, SECRET, NOW - 11),
            Err(TokenError::Expired)
        ));
        let (body, _) = token.rsplit_once('.').unwrap();
        let (header, _) = body.split_once('.').unwrap();
        let other = sign(&Claims::new(&ada(), "other", Role::Moderator, NOW), SECRET).unwrap();
        let swapped = format!(
            "{header}.{}.{}",
            other.split('.').nth(1).unwrap(),
            token.rsplit_once('.').unwrap().1
        );
        assert!(matches!(
            verify(&swapped, SECRET, NOW),
            Err(TokenError::Signature(_))
        ));
        assert!(matches!(
            verify("nodots", SECRET, NOW),
            Err(TokenError::Malformed)
        ));
        assert!(matches!(
            verify("a.b", SECRET, NOW),
            Err(TokenError::Malformed)
        ));
        assert!(matches!(
            verify("a.b.!!", SECRET, NOW),
            Err(TokenError::Encoding(_))
        ));
        let key = Key::new(HMAC_SHA256, SECRET);
        let junk = format!("{header}.!!");
        let signed = URL_SAFE_NO_PAD.encode(hmac_sign(&key, junk.as_bytes()).as_ref());
        assert!(matches!(
            verify(&format!("{junk}.{signed}"), SECRET, NOW),
            Err(TokenError::Encoding(_))
        ));
        let text = format!("{header}.{}", URL_SAFE_NO_PAD.encode(b"[]"));
        let signed = URL_SAFE_NO_PAD.encode(hmac_sign(&key, text.as_bytes()).as_ref());
        assert!(matches!(
            verify(&format!("{text}.{signed}"), SECRET, NOW),
            Err(TokenError::Json(_))
        ));
    }

    #[test]
    fn room_names_are_lowercase_slugs_or_zulip_numbers() {
        for good in ["weekly-ops", "123456789012345", "a", "x_y", &"a".repeat(64)] {
            assert!(valid_room(good), "{good}");
        }
        for bad in [
            "",
            "-lead",
            "_lead",
            "Upper",
            "has space",
            "dot.ted",
            "slash/x",
            "ünï",
            &"a".repeat(65),
        ] {
            assert!(!valid_room(bad), "{bad}");
        }
    }
}
