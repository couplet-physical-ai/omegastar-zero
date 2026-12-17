//! Helper endpoints the Passwords app uses next to the Bitwarden API.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use omz_core::{Actor, AppState, Error, Result};
use serde::Serialize;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as Document;

use crate::admin::{Account, ORG_ADMIN, VaultAdmin, VaultOrg, VaultUser, shared_org_id};
use crate::members;

/// The caller's vault account and the `Shared` organization.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub(crate) struct Status {
    /// The email the vault account uses.
    email: String,
    account: Account,
    /// Id of the `Shared` organization; null until an admin creates it.
    shared_org_id: Option<String>,
    /// Whether the caller is a confirmed member of `Shared`.
    in_shared: bool,
    /// Whether the caller may create `Shared` and confirm its members.
    can_admin: bool,
    /// Whether the caller is an owner or admin of `Shared` in the vault, and so can confirm members now.
    shared_admin: bool,
}

/// A vault account, as admins see it when they confirm members of `Shared`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub(crate) struct Member {
    /// Vaultwarden's user id.
    id: String,
    email: String,
    name: String,
    account: Account,
    in_shared: bool,
    /// Whether they are an owner or admin of `Shared`, and so let people in.
    shared_admin: bool,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub(crate) struct Members {
    shared_org_id: Option<String>,
    items: Vec<Member>,
    next_cursor: Option<String>,
}

#[derive(OpenApi)]
#[openapi(
    paths(
        status,
        enroll,
        members,
        shared_admin,
        members::unenroll,
        members::shared_remove,
        members::shared_admin_remove
    ),
    components(schemas(Status, Members, Member, Account)),
    tags((name = "passwords", description = "End-to-end encrypted password vault"))
)]
struct PasswordsApi;

pub(crate) fn openapi() -> Document {
    PasswordsApi::openapi()
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/passwords/status", get(status))
        .route("/api/v1/passwords/enroll", post(enroll))
        .route("/api/v1/passwords/members", get(members))
        .route("/api/v1/passwords/members/{id}", delete(members::unenroll))
        .route(
            "/api/v1/passwords/members/{id}/shared",
            delete(members::shared_remove),
        )
        .route(
            "/api/v1/passwords/members/{id}/shared-admin",
            delete(members::shared_admin_remove),
        )
        .route("/api/v1/passwords/shared-admin", post(shared_admin))
}

fn user_email(actor: &Actor, permission: &str) -> Result<String> {
    actor.require(permission)?;
    match actor {
        Actor::User { email, .. } => Ok(email.clone()),
        Actor::Anonymous | Actor::ApiKey { .. } | Actor::Setup | Actor::LocalRoot => {
            Err(Error::Domain {
                status: StatusCode::BAD_REQUEST,
                code: "user_session_required",
                message: "a vault belongs to a signed-in person".to_owned(),
                hint: "Call this with a session, not an API key.",
            })
        }
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/passwords/status",
    operation_id = "passwords.status",
    tag = "passwords",
    summary = "Show your vault account state and the Shared vault",
    responses(
        (status = 200, description = "Vault account state", body = Status),
        (status = 400, description = "Called with an API key instead of a session"),
    )
)]
async fn status(State(state): State<AppState>, actor: Actor) -> Result<Json<Status>> {
    let email = user_email(&actor, "passwords:read")?;
    account_status(&VaultAdmin::new(&state)?, &actor, email).await
}

async fn account_status(
    admin: &VaultAdmin<'_>,
    actor: &Actor,
    email: String,
) -> Result<Json<Status>> {
    let users = admin.users().await?;
    let shared = shared_org_id(&users);
    let own = users.iter().find(|user| user.is(&email));
    Ok(Json(Status {
        account: own.map_or(Account::None, VaultUser::account),
        in_shared: own.is_some_and(|user| user.shared_org().is_some()),
        shared_admin: own
            .and_then(VaultUser::shared_org)
            .is_some_and(VaultOrg::manages),
        shared_org_id: shared,
        can_admin: actor.can("passwords:admin"),
        email,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/passwords/enroll",
    operation_id = "passwords.enroll",
    tag = "passwords",
    summary = "Create your vault account invite so you can choose a master password",
    responses(
        (status = 200, description = "The account after enrolling", body = Status),
        (status = 400, description = "Called with an API key instead of a session"),
    )
)]
async fn enroll(State(state): State<AppState>, actor: Actor) -> Result<Json<Status>> {
    let email = user_email(&actor, "passwords:write")?;
    let admin = VaultAdmin::new(&state)?;
    admin.ensure_account(&email).await?;
    account_status(&admin, &actor, email).await
}

#[utoipa::path(
    post,
    path = "/api/v1/passwords/shared-admin",
    operation_id = "passwords.shared_admin",
    tag = "passwords",
    summary = "Make yourself an admin of the Shared vault so you can let people in (passwords admins already in Shared)",
    responses(
        (status = 200, description = "Your vault account, now an admin of Shared", body = Status),
        (status = 409, description = "You are not in the Shared vault yet"),
    )
)]
async fn shared_admin(State(state): State<AppState>, actor: Actor) -> Result<Json<Status>> {
    let email = user_email(&actor, "passwords:admin")?;
    let admin = VaultAdmin::new(&state)?;
    let users = admin.users().await?;
    let (user, org) = users
        .iter()
        .find(|user| user.is(&email))
        .and_then(|user| Some((user, user.shared_org()?)))
        .ok_or(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "not_in_shared",
            message: "you are not in the Shared vault yet".to_owned(),
            hint: "An admin of Shared lets you in from Passwords; then try again.",
        })?;
    if !org.manages() {
        admin.set_org_role(&user.id, &org.id, ORG_ADMIN).await?;
    }
    account_status(&admin, &actor, email).await
}

#[utoipa::path(
    get,
    path = "/api/v1/passwords/members",
    operation_id = "passwords.members",
    tag = "passwords",
    summary = "List vault accounts and whether each one is in the Shared vault",
    responses((status = 200, description = "Vault accounts by email", body = Members))
)]
async fn members(State(state): State<AppState>, actor: Actor) -> Result<Json<Members>> {
    actor.require("passwords:admin")?;
    let users = VaultAdmin::new(&state)?.users().await?;
    Ok(Json(members_of(&users)))
}

/// Every vault account by email, as `passwords.members` lists them.
pub(crate) fn members_of(users: &[VaultUser]) -> Members {
    let mut items: Vec<Member> = users
        .iter()
        .map(|user| Member {
            id: user.id.clone(),
            email: user.email.clone(),
            name: user.name.clone(),
            account: user.account(),
            in_shared: user.shared_org().is_some(),
            shared_admin: user.shared_org().is_some_and(VaultOrg::manages),
        })
        .collect();
    items.sort_by(|a, b| a.email.cmp(&b.email));
    Members {
        shared_org_id: shared_org_id(users),
        items,
        next_cursor: None,
    }
}
