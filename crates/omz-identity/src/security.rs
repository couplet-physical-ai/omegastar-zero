//! Your own sign-in methods, and an admin's recovery tools for someone else's: passkeys and passwords.

use axum::Json;
use axum::extract::{Path, Query as QueryParams, State};
use axum::http::StatusCode;
use omz_core::config::Secret;
use omz_core::{Actor, AppState, Error, Result, audit, settings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{forget_user, user_info};
use crate::bootstrap::GOOGLE_SETTING;
use crate::credentials::{
    PASSKEY, Passkey, WaysIn, check_new_password, generate_password, label, policy_refusal,
};
use crate::flows::passkeys_unavailable;
use crate::http::{Items, Oidc, PageQuery, PasswordCheck, page};
use crate::kc::{Keycloak, PasswordKind};

const READ: &str = "access:read";
const ADMIN: &str = "access:admin";

/// How a person signs in, as they or an admin see it.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Security {
    /// Whether the account has a password.
    password: bool,
    /// Whether the password is temporary and must be changed at the next sign-in.
    password_temporary: bool,
    passkeys: Vec<Passkey>,
    /// Whether this server offers passkeys; browsers allow them only on a domain name.
    passkeys_available: bool,
    /// Why passkeys are not available: `no_domain`, or null.
    unavailable_reason: Option<&'static str>,
    /// Identity providers the account is linked to, such as `google`.
    linked: Vec<String>,
}

async fn google_on(state: &AppState) -> Result<bool> {
    Ok(settings::get::<bool>(state.db()?.pool(), GOOGLE_SETTING)
        .await?
        .unwrap_or(false))
}

/// How `person` can sign in; a linked provider counts only while its sign-in is on.
async fn ways_in(state: &AppState, kc: &Keycloak, person: Uuid) -> Result<(WaysIn, Vec<String>)> {
    let credentials = kc.credentials(person).await?;
    let linked = kc.linked_providers(person).await?;
    let usable = if google_on(state).await? {
        linked.iter().filter(|p| *p == "google").count()
    } else {
        0
    };
    Ok((WaysIn::of(credentials, usable), linked))
}

async fn security_of(state: &AppState, kc: &Keycloak, person: Uuid) -> Result<Security> {
    let (ways, linked) = ways_in(state, kc, person).await?;
    let actions = kc.required_actions(person).await?;
    let unavailable = passkeys_unavailable(state.db()?.pool()).await?;
    Ok(Security {
        password: ways.password,
        password_temporary: ways.password && actions.iter().any(|a| a == "UPDATE_PASSWORD"),
        passkeys: ways.passkeys.iter().map(Passkey::from).collect(),
        passkeys_available: unavailable.is_none(),
        unavailable_reason: unavailable,
        linked,
    })
}

fn person(actor: &Actor) -> Result<Uuid> {
    actor.person().ok_or(Error::Unauthorized)
}

async fn record(
    state: &AppState,
    actor: &Actor,
    action: &str,
    person: Uuid,
    data: Value,
) -> Result<()> {
    audit::record(
        state.db()?.pool(),
        actor,
        action,
        &format!("user:{person}"),
        &data,
    )
    .await?;
    Ok(())
}

#[utoipa::path(
    get, path = "/api/me/security", operation_id = "me.security", tag = "me",
    summary = "How you sign in: password, passkeys, Google, and whether this server offers passkeys",
    responses((status = 200, body = Security), (status = 401, description = "Not signed in"))
)]
pub(crate) async fn get_security(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Security>> {
    let person = person(&actor)?;
    let kc = Keycloak::new(&state).await?;
    Ok(Json(security_of(&state, &kc, person).await?))
}

#[utoipa::path(
    get, path = "/api/me/passkeys", operation_id = "me.passkeys_list", tag = "me",
    summary = "List your passkeys",
    params(PageQuery),
    responses((status = 200, body = Items<Passkey>), (status = 401, description = "Not signed in"))
)]
pub(crate) async fn list_passkeys(
    State(state): State<AppState>,
    actor: Actor,
    QueryParams(query): QueryParams<PageQuery>,
) -> Result<Json<Items<Passkey>>> {
    let person = person(&actor)?;
    let kc = Keycloak::new(&state).await?;
    let credentials = kc.credentials(person).await?;
    let passkeys = credentials
        .iter()
        .filter(|c| c.kind == PASSKEY)
        .map(Passkey::from)
        .collect();
    page(passkeys, &query)
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct Rename {
    /// 1 to 100 characters, such as `Work laptop`.
    label: String,
}

#[utoipa::path(
    patch, path = "/api/me/passkeys/{id}", operation_id = "me.passkey_rename", tag = "me",
    summary = "Rename one of your passkeys",
    params(("id" = String, Path, description = "Passkey id from me.passkeys_list")),
    request_body = Rename,
    responses((status = 200, body = Passkey), (status = 404, description = "No such passkey"))
)]
pub(crate) async fn rename_passkey(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<Rename>,
) -> Result<Json<Passkey>> {
    let person = person(&actor)?;
    let label = label(&body.label)?;
    let kc = Keycloak::new(&state).await?;
    let (ways, _) = ways_in(&state, &kc, person).await?;
    let mut passkey = Passkey::from(ways.passkey(&id)?);
    kc.rename_credential(person, &id, &label).await?;
    record(
        &state,
        &actor,
        "access.passkey.rename",
        person,
        json!({"passkey": id, "label": label}),
    )
    .await?;
    passkey.label = label;
    Ok(Json(passkey))
}

#[utoipa::path(
    delete, path = "/api/me/passkeys/{id}", operation_id = "me.passkey_delete", tag = "me",
    summary = "Delete one of your passkeys",
    description = "Refused with 409 `last_credential` when it is your only way to sign in: add another passkey or set \
                   a password first.",
    params(("id" = String, Path, description = "Passkey id from me.passkeys_list")),
    responses(
        (status = 204, description = "Deleted"),
        (status = 404, description = "No such passkey"),
        (status = 409, description = "last_credential"),
    )
)]
pub(crate) async fn delete_passkey(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let person = person(&actor)?;
    let kc = Keycloak::new(&state).await?;
    ways_in(&state, &kc, person)
        .await?
        .0
        .check_passkey_removal(&id)?;
    kc.delete_credential(person, &id).await?;
    record(
        &state,
        &actor,
        "access.passkey.delete",
        person,
        json!({"passkey": id}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct NewPassword {
    /// Your current password; required when the account has one.
    current: Option<String>,
    new: String,
}

#[utoipa::path(
    post, path = "/api/me/password", operation_id = "me.password_set", tag = "me",
    summary = "Change your password, or set one on a passkey-only account",
    description = "With a password already set, `current` must be right (403 `wrong_password` otherwise). Setting a \
                   first password needs a signed-in session, not an API key (403 `session_required`). Keycloak's \
                   password policy may refuse the new one (400 `rejected`).",
    request_body = NewPassword,
    responses(
        (status = 204, description = "Saved"),
        (status = 403, description = "wrong_password or session_required"),
    ),
    extensions(("x-omz-destructive" = json!(true)))
)]
pub(crate) async fn set_password(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<NewPassword>,
) -> Result<StatusCode> {
    let person = person(&actor)?;
    check_new_password("new", &body.new)?;
    let kc = Keycloak::new(&state).await?;
    let (ways, _) = ways_in(&state, &kc, person).await?;
    if ways.password {
        let email = user_info(&state, person).await?.email;
        let current = body.current.as_deref().unwrap_or_default();
        let check = Oidc::load(&state)
            .await?
            .check_password(&state, &email, current)
            .await?;
        if check == PasswordCheck::Wrong {
            return Err(wrong_password());
        }
    } else if !matches!(actor, Actor::User { .. }) {
        return Err(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "session_required",
            message: "an API key cannot set the first password of an account".to_owned(),
            hint: "Sign in to the app with a passkey and set the password there.",
        });
    }
    kc.reset_password(person, &Secret::new(body.new), PasswordKind::Permanent)
        .await
        .map_err(|error| policy_refusal("new", error))?;
    let action = if ways.password {
        "access.password.change"
    } else {
        "access.password.set"
    };
    record(&state, &actor, action, person, json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn wrong_password() -> Error {
    Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "wrong_password",
        message: "the current password is not right".to_owned(),
        hint: "Check your current password. An admin can reset it if you lost it.",
    }
}

#[utoipa::path(
    delete, path = "/api/me/password", operation_id = "me.password_remove", tag = "me",
    summary = "Stop using a password: sign in with passkeys only from now on",
    description = "Needs at least one passkey (409 `passkey_required`). Password sign-in then fails for this account.",
    responses(
        (status = 204, description = "Removed"),
        (status = 404, description = "The account has no password"),
        (status = 409, description = "passkey_required"),
    )
)]
pub(crate) async fn remove_password(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<StatusCode> {
    let person = person(&actor)?;
    let kc = Keycloak::new(&state).await?;
    ways_in(&state, &kc, person)
        .await?
        .0
        .check_password_removal()?;
    kc.remove_password(person).await?;
    record(&state, &actor, "access.password.remove", person, json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get, path = "/api/v1/access/users/{id}/security", operation_id = "access.user_security", tag = "access",
    summary = "How a person signs in: password, passkeys and Google",
    params(("id" = Uuid, Path, description = "Person id")),
    responses((status = 200, body = Security), (status = 404, description = "No such person"))
)]
pub(crate) async fn user_security(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Security>> {
    actor.require(READ)?;
    let kc = Keycloak::new(&state).await?;
    kc.get_user(id).await?;
    Ok(Json(security_of(&state, &kc, id).await?))
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct ResetPassword {
    /// The new password; the server makes one up when absent.
    password: Option<String>,
    /// Whether the person must choose a new password at their next sign-in. True by default.
    temporary: Option<bool>,
}

/// The password the server made up, shown only here; null when the caller chose it.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct ResetAnswer {
    password: Option<String>,
    temporary: bool,
}

#[utoipa::path(
    post, path = "/api/v1/access/users/{id}/password", operation_id = "access.user_password_reset", tag = "access",
    summary = "Reset a person's password, for someone locked out",
    description = "Replaces the password, by default with a temporary one the server makes up and shows once. With a \
                   temporary password, the person signs in with it and chooses a new one. Their passkeys stay.",
    params(("id" = Uuid, Path, description = "Person id")),
    request_body = ResetPassword,
    responses((status = 200, body = ResetAnswer), (status = 404, description = "No such person")),
    extensions(("x-omz-destructive" = json!(true)))
)]
pub(crate) async fn reset_password(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(body): Json<ResetPassword>,
) -> Result<Json<ResetAnswer>> {
    actor.require(ADMIN)?;
    let temporary = body.temporary.unwrap_or(true);
    let (password, generated) = match body.password {
        Some(password) => {
            check_new_password("password", &password)?;
            (password, false)
        }
        None => (generate_password()?, true),
    };
    let kc = Keycloak::new(&state).await?;
    kc.get_user(id).await?;
    let kind = if temporary {
        PasswordKind::Temporary
    } else {
        PasswordKind::Permanent
    };
    kc.reset_password(id, &Secret::new(password.clone()), kind)
        .await
        .map_err(|error| policy_refusal("password", error))?;
    forget_user(id);
    record(
        &state,
        &actor,
        "access.password.reset",
        id,
        json!({"temporary": temporary, "generated": generated}),
    )
    .await?;
    Ok(Json(ResetAnswer {
        password: generated.then_some(password),
        temporary,
    }))
}

/// How many passkeys were removed.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Cleared {
    removed: usize,
}

#[utoipa::path(
    delete, path = "/api/v1/access/users/{id}/passkeys", operation_id = "access.user_passkeys_clear", tag = "access",
    summary = "Remove all of a person's passkeys, as when a device was lost",
    description = "Refused with 409 `last_credential` when the person would have no way to sign in: reset their \
                   password first.",
    params(("id" = Uuid, Path, description = "Person id")),
    responses(
        (status = 200, body = Cleared),
        (status = 404, description = "No such person"),
        (status = 409, description = "last_credential"),
    )
)]
pub(crate) async fn clear_passkeys(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Cleared>> {
    actor.require(ADMIN)?;
    let kc = Keycloak::new(&state).await?;
    kc.get_user(id).await?;
    let (ways, _) = ways_in(&state, &kc, id).await?;
    if !ways.passkeys.is_empty() && !ways.password && ways.providers == 0 {
        return Err(Error::Conflict {
            code: "last_credential",
            message: "this person signs in only with passkeys; reset their password first"
                .to_owned(),
        });
    }
    for passkey in &ways.passkeys {
        kc.delete_credential(id, &passkey.id).await?;
    }
    let removed = ways.passkeys.len();
    record(
        &state,
        &actor,
        "access.passkeys.clear",
        id,
        json!({"removed": removed}),
    )
    .await?;
    Ok(Json(Cleared { removed }))
}
