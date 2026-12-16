//! A user's sign-in credentials in Keycloak: the password, passkeys and linked identity providers.

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::config::Secret;
use omz_core::{Error, Result};
use reqwest::Method;
use reqwest::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::kc::{Keycloak, PasswordKind};

/// Keycloak's credential type of a password.
pub(crate) const PASSWORD: &str = "password";
/// Keycloak's credential type of a passkey: a discoverable WebAuthn credential that signs in alone.
pub(crate) const PASSKEY: &str = "webauthn-passwordless";
const UPDATE_PASSWORD: &str = "UPDATE_PASSWORD";
/// The longest passkey name.
pub(crate) const MAX_LABEL: usize = 100;

/// A credential as Keycloak lists it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CredentialRep {
    pub(crate) id: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) user_label: Option<String>,
    /// Milliseconds since the epoch.
    #[serde(default)]
    pub(crate) created_date: Option<i64>,
}

/// A passkey as its owner sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Passkey {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) created_at: Option<DateTime<Utc>>,
    /// Always null: Keycloak does not record when a passkey was last used.
    pub(crate) last_used_at: Option<DateTime<Utc>>,
}

impl From<&CredentialRep> for Passkey {
    fn from(rep: &CredentialRep) -> Self {
        Self {
            id: rep.id.clone(),
            label: rep
                .user_label
                .clone()
                .unwrap_or_else(|| "Passkey".to_owned()),
            created_at: rep.created_date.and_then(DateTime::from_timestamp_millis),
            last_used_at: None,
        }
    }
}

/// How a person can sign in, from their credentials and linked providers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WaysIn {
    pub(crate) password: bool,
    pub(crate) passkeys: Vec<CredentialRep>,
    /// Linked identity providers that are switched on, such as Google.
    pub(crate) providers: usize,
}

impl WaysIn {
    pub(crate) fn of(credentials: Vec<CredentialRep>, providers: usize) -> Self {
        Self {
            password: credentials.iter().any(|c| c.kind == PASSWORD),
            passkeys: credentials
                .into_iter()
                .filter(|c| c.kind == PASSKEY)
                .collect(),
            providers,
        }
    }

    /// The passkey `id`, or `NotFound` when the person has no such passkey.
    pub(crate) fn passkey(&self, id: &str) -> Result<&CredentialRep> {
        self.passkeys
            .iter()
            .find(|p| p.id == id)
            .ok_or(Error::NotFound { what: "passkey" })
    }

    /// `Ok` when removing passkey `id` still leaves a password, another passkey or a linked provider.
    pub(crate) fn check_passkey_removal(&self, id: &str) -> Result<()> {
        self.passkey(id)?;
        let others = self.passkeys.iter().filter(|p| p.id != id).count();
        if self.password || others > 0 || self.providers > 0 {
            Ok(())
        } else {
            Err(Error::Conflict {
                code: "last_credential",
                message:
                    "this is your only way to sign in; add another passkey or set a password first"
                        .to_owned(),
            })
        }
    }

    /// `Ok` when the person can stop using a password: they have one and at least one passkey.
    pub(crate) fn check_password_removal(&self) -> Result<()> {
        if !self.password {
            return Err(Error::NotFound { what: "password" });
        }
        if self.passkeys.is_empty() {
            return Err(Error::Conflict {
                code: "passkey_required",
                message: "add a passkey before you stop using a password".to_owned(),
            });
        }
        Ok(())
    }
}

/// A passkey name: trimmed, 1 to [`MAX_LABEL`] characters.
pub(crate) fn label(raw: &str) -> Result<String> {
    let label = raw.trim();
    if label.is_empty() || label.chars().count() > MAX_LABEL {
        return Err(Error::field(
            "invalid_label",
            "label",
            format!("Use 1 to {MAX_LABEL} characters"),
        ));
    }
    Ok(label.to_owned())
}

/// A new password, sent as the body field `field`, must not be blank; Keycloak's password policy checks the rest.
pub(crate) fn check_new_password(field: &str, password: &str) -> Result<()> {
    if password.trim().is_empty() {
        return Err(Error::field(
            "invalid_password",
            field,
            "A new password is required",
        ));
    }
    Ok(())
}

/// Puts Keycloak's refusal of a password, such as one its policy does not allow, on the body field `field`.
pub(crate) fn policy_refusal(field: &str, error: Error) -> Error {
    if let Error::BadRequest {
        code: "rejected",
        message,
    } = error
    {
        Error::field("rejected", field, message)
    } else {
        error
    }
}

/// A password of 20 letters and digits, without ones that look alike, in groups of five.
pub(crate) fn generate_password() -> Result<String> {
    const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut bytes = [0_u8; 20];
    getrandom::fill(&mut bytes).map_err(|error| Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "random_failed",
        message: format!("cannot read random bytes: {error}"),
        hint: "Check the server's entropy source.",
    })?;
    let chars: Vec<char> = bytes
        .iter()
        .filter_map(|byte| {
            let index = usize::from(*byte) % ALPHABET.len();
            ALPHABET.get(index).map(|c| char::from(*c))
        })
        .collect();
    Ok(chars
        .chunks(5)
        .map(|group| group.iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("-"))
}

impl Keycloak {
    /// The user's credentials, without their secrets.
    pub(crate) async fn credentials(&self, user: Uuid) -> Result<Vec<CredentialRep>> {
        self.get_json(
            self.url(&["users", &user.to_string(), "credentials"])?,
            "user",
        )
        .await
    }

    /// The identity providers linked to the account, such as `google`.
    pub(crate) async fn linked_providers(&self, user: Uuid) -> Result<Vec<String>> {
        let links: Vec<Value> = self
            .get_json(
                self.url(&["users", &user.to_string(), "federated-identity"])?,
                "user",
            )
            .await?;
        Ok(links
            .iter()
            .filter_map(|link| link.get("identityProvider")?.as_str().map(str::to_owned))
            .collect())
    }

    pub(crate) async fn rename_credential(&self, user: Uuid, id: &str, label: &str) -> Result<()> {
        let url = self.url(&["users", &user.to_string(), "credentials", id, "userLabel"])?;
        self.send(
            self.request(Method::PUT, url)
                .header(CONTENT_TYPE, "text/plain")
                .body(label.to_owned()),
            "credential",
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn delete_credential(&self, user: Uuid, id: &str) -> Result<()> {
        let url = self.url(&["users", &user.to_string(), "credentials", id])?;
        self.send(self.request(Method::DELETE, url), "credential")
            .await?;
        Ok(())
    }

    /// A temporary password must be changed at the next sign-in.
    pub(crate) async fn reset_password(
        &self,
        user: Uuid,
        password: &Secret,
        kind: PasswordKind,
    ) -> Result<()> {
        let url = self.url(&["users", &user.to_string(), "reset-password"])?;
        let body = json!({
            "type": PASSWORD,
            "value": password.expose(),
            "temporary": kind == PasswordKind::Temporary,
        });
        self.send(self.request(Method::PUT, url).json(&body), "password")
            .await?;
        Ok(())
    }

    /// Removes the password, and any request to change it, so the account signs in with passkeys only.
    pub(crate) async fn remove_password(&self, user: Uuid) -> Result<()> {
        let credentials = self.credentials(user).await?;
        for password in credentials.iter().filter(|c| c.kind == PASSWORD) {
            self.delete_credential(user, &password.id).await?;
        }
        self.edit_user(user, |rep| {
            if let Some(Value::Array(actions)) = rep.get_mut("requiredActions") {
                actions.retain(|action| action.as_str() != Some(UPDATE_PASSWORD));
            }
        })
        .await
    }

    /// The required actions of the user, such as `UPDATE_PASSWORD` after a temporary password.
    pub(crate) async fn required_actions(&self, user: Uuid) -> Result<Vec<String>> {
        let rep: Value = self
            .get_json(self.url(&["users", &user.to_string()])?, "user")
            .await?;
        Ok(rep
            .get("requiredActions")
            .and_then(Value::as_array)
            .map_or_default(|actions| {
                actions
                    .iter()
                    .filter_map(|a| a.as_str().map(str::to_owned))
                    .collect()
            }))
    }

    /// The id of the user whose email is exactly `email`, ignoring case.
    pub(crate) async fn user_by_email(&self, email: &str) -> Result<Option<Uuid>> {
        let mut url = self.url(&["users"])?;
        url.query_pairs_mut()
            .append_pair("email", email)
            .append_pair("exact", "true")
            .append_pair("briefRepresentation", "true");
        let users: Vec<Value> = self.get_json(url, "user").await?;
        Ok(users
            .iter()
            .find(|u| {
                u.get("email")
                    .and_then(Value::as_str)
                    .is_some_and(|e| e.eq_ignore_ascii_case(email))
            })
            .and_then(|u| u.get("id")?.as_str()?.parse().ok()))
    }
}

/// Whether `actions` is only `UPDATE_PASSWORD`, the one action the server can finish for the user.
pub(crate) fn only_password_change(actions: &[String]) -> bool {
    !actions.is_empty() && actions.iter().all(|a| a == UPDATE_PASSWORD)
}

#[cfg(test)]
mod tests {
    use chrono::DateTime;
    use omz_core::Error;

    use super::{
        CredentialRep, MAX_LABEL, PASSKEY, PASSWORD, Passkey, WaysIn, check_new_password,
        generate_password, label, only_password_change, policy_refusal,
    };

    fn credential(id: &str, kind: &str) -> CredentialRep {
        CredentialRep {
            id: id.to_owned(),
            kind: kind.to_owned(),
            user_label: None,
            created_date: None,
        }
    }

    #[test]
    fn keycloak_credentials_parse_and_show_as_passkeys() {
        let reps: Vec<CredentialRep> = serde_json::from_str(
            r#"[{"id":"p1","type":"webauthn-passwordless","userLabel":"Laptop","createdDate":1797407469808,
                 "credentialData":"{}"},{"id":"pw","type":"password"}]"#,
        )
        .unwrap();
        let ways = WaysIn::of(reps, 0);
        assert!(ways.password);
        assert_eq!(ways.passkeys.len(), 1);
        let first = ways.passkeys.first().unwrap();
        let passkey = Passkey::from(first);
        assert_eq!(passkey.id, "p1");
        assert_eq!(passkey.label, "Laptop");
        assert_eq!(
            passkey.created_at,
            DateTime::from_timestamp_millis(1_797_407_469_808)
        );
        assert_eq!(passkey.last_used_at, None);
        let unnamed = Passkey::from(&credential("p2", PASSKEY));
        assert_eq!(
            (unnamed.label.as_str(), unnamed.created_at),
            ("Passkey", None)
        );
    }

    #[test]
    fn the_last_way_in_cannot_be_removed() {
        let only_passkey = WaysIn::of(vec![credential("a", PASSKEY)], 0);
        assert!(matches!(
            only_passkey.check_passkey_removal("a"),
            Err(Error::Conflict {
                code: "last_credential",
                ..
            })
        ));
        assert!(matches!(
            only_passkey.check_passkey_removal("missing"),
            Err(Error::NotFound { what: "passkey" })
        ));
        let two = WaysIn::of(vec![credential("a", PASSKEY), credential("b", PASSKEY)], 0);
        assert!(two.check_passkey_removal("a").is_ok());
        let with_password =
            WaysIn::of(vec![credential("a", PASSKEY), credential("p", PASSWORD)], 0);
        assert!(with_password.check_passkey_removal("a").is_ok());
        let with_google = WaysIn::of(vec![credential("a", PASSKEY)], 1);
        assert!(with_google.check_passkey_removal("a").is_ok());
    }

    #[test]
    fn a_password_goes_only_when_a_passkey_stays() {
        let none = WaysIn::of(vec![credential("a", PASSKEY)], 0);
        assert!(matches!(
            none.check_password_removal(),
            Err(Error::NotFound { what: "password" })
        ));
        let password_only = WaysIn::of(vec![credential("p", PASSWORD)], 1);
        assert!(matches!(
            password_only.check_password_removal(),
            Err(Error::Conflict {
                code: "passkey_required",
                ..
            })
        ));
        let both = WaysIn::of(vec![credential("p", PASSWORD), credential("a", PASSKEY)], 0);
        assert!(both.check_password_removal().is_ok());
    }

    #[test]
    fn passkey_names_are_trimmed_and_bounded() {
        assert_eq!(label("  Work laptop ").unwrap(), "Work laptop");
        let Err(Error::Invalid { code, fields, .. }) = label("   ") else {
            panic!("a blank passkey name is an invalid field");
        };
        assert_eq!(code, "invalid_label");
        assert_eq!(
            fields.get("label").map(String::as_str),
            Some("Use 1 to 100 characters")
        );
        assert!(label(&"x".repeat(MAX_LABEL)).is_ok());
        assert!(label(&"é".repeat(MAX_LABEL)).is_ok());
        assert!(label(&"x".repeat(MAX_LABEL + 1)).is_err());
    }

    #[test]
    fn new_passwords_are_not_blank() {
        let Err(Error::Invalid { code, fields, .. }) = check_new_password("new", " \t") else {
            panic!("a blank password is an invalid field");
        };
        assert_eq!(code, "invalid_password");
        assert_eq!(
            fields.get("new").map(String::as_str),
            Some("A new password is required")
        );
        assert!(check_new_password("new", "a").is_ok());
    }

    #[test]
    fn a_password_keycloak_refuses_lands_on_its_field() {
        let refused = policy_refusal(
            "password",
            Error::BadRequest {
                code: "rejected",
                message: "Password policy not met".to_owned(),
            },
        );
        let Error::Invalid { code, fields, .. } = refused else {
            panic!("a refused password is an invalid field");
        };
        assert_eq!(code, "rejected");
        assert_eq!(
            fields.get("password").map(String::as_str),
            Some("Password policy not met")
        );
        assert!(matches!(
            policy_refusal("password", Error::Unauthorized),
            Error::Unauthorized
        ));
    }

    #[test]
    fn generated_passwords_are_long_and_unambiguous() {
        let first = generate_password().unwrap();
        assert_eq!(first.len(), 23);
        let groups: Vec<&str> = first.split('-').collect();
        assert_eq!(groups.len(), 4);
        assert!(groups.iter().all(|g| g.len() == 5));
        assert!(
            first
                .chars()
                .all(|c| c == '-' || (c.is_ascii_alphanumeric() && !"01lIoO".contains(c)))
        );
        assert_ne!(first, generate_password().unwrap());
        let mut distinct: Vec<char> = first.chars().filter(|c| *c != '-').collect();
        distinct.sort_unstable();
        distinct.dedup();
        assert!(distinct.len() > 5, "{first} draws from the whole alphabet");
    }

    #[test]
    fn only_a_password_change_can_be_finished_by_the_server() {
        let strings = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert!(only_password_change(&strings(&["UPDATE_PASSWORD"])));
        assert!(!only_password_change(&strings(&[])));
        assert!(!only_password_change(&strings(&[
            "UPDATE_PASSWORD",
            "VERIFY_EMAIL"
        ])));
    }
}
