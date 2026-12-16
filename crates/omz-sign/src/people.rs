//! Each person's account in the signing engine.
//!
//! The engine has no API for accounts, tokens or webhooks, so the server makes them the way the engine
//! itself does, on its own database: an account through the engine's sign-up (which also makes the person's
//! own team), then three rows the engine reads: the email marked verified, the team named after the person
//! (the engine's audit trail names a token's team), an API token (stored as its SHA-512, as the engine
//! stores its own) and a webhook. The token itself is kept as a module secret and never shown.
//! Sign-up and sign-in are closed to everyone else: the [`crate::gate`] answers 404 for them.

use std::fmt::{self, Debug, Display, Formatter};
use std::sync::LazyLock;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use ring::digest::{SHA512, digest};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};
use tokio::sync::Mutex;
use tracing::{info, warn};
use uuid::Uuid;

use crate::engine::{self, HOOK_SECRET};
use crate::model::Person;
use crate::{ID, documenso::Documenso};

/// The engine's database, for the rows the engine has no API for.
static POOL: LazyLock<Mutex<Option<PgPool>>> = LazyLock::new(|| Mutex::new(None));
/// One provisioning at a time, so two first calls of one person make one account.
static PROVISIONING: Mutex<()> = Mutex::const_new(());
const TOKEN_NAME: &str = "omz";
const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
/// The engine events that become notifications and live updates.
const EVENTS: [&str; 6] = [
    "DOCUMENT_SENT",
    "DOCUMENT_OPENED",
    "DOCUMENT_SIGNED",
    "DOCUMENT_RECIPIENT_COMPLETED",
    "DOCUMENT_COMPLETED",
    "DOCUMENT_REJECTED",
];

/// A person's way into the engine.
#[derive(Clone)]
pub(crate) struct Account {
    pub(crate) person: Person,
    pub(crate) team: i32,
    token: String,
}

impl Debug for Account {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("Account")
            .field("person", &self.person)
            .field("team", &self.team)
            .finish_non_exhaustive()
    }
}

impl Account {
    /// The engine's API as this person.
    pub(crate) fn client(&self, app: &AppState, base: &str) -> Documenso {
        Documenso::new(app.http().clone(), base, &self.token)
    }
}

fn failed(what: &str, error: impl Display) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "sign_engine",
        message: format!("cannot {what}: {error}"),
        hint: "sign.admin_status shows the engine; services.logs sign what it wrote.",
    }
}

fn random(length: usize) -> Result<String> {
    let mut bytes = vec![0_u8; length];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|error| failed("draw a random token", error))?;
    Ok(bytes
        .iter()
        .map(|b| {
            let index = usize::from(*b) % ALPHABET.len();
            ALPHABET.get(index).copied().map_or('a', char::from)
        })
        .collect())
}

/// How the engine stores a token: SHA-512, hex.
pub(crate) fn token_hash(token: &str) -> String {
    hex::encode(digest(&SHA512, token.as_bytes()).as_ref())
}

/// A stable address from the documentation range for `person`, which the engine's sign-up counts its limit
/// by: three accounts per address in three hours.
pub(crate) fn pseudo_address(person: Uuid) -> String {
    let bytes = person.as_bytes();
    let (a, b) = (
        bytes.get(14).copied().unwrap_or(0),
        bytes.get(15).copied().unwrap_or(0),
    );
    format!("198.18.{a}.{b}")
}

fn secret_name(person: Uuid) -> String {
    format!("token.{person}")
}

pub(crate) async fn pool(app: &AppState) -> Result<PgPool> {
    let mut held = POOL.lock().await;
    if let Some(pool) = held.as_ref() {
        return Ok(pool.clone());
    }
    let url = engine::engine_database_url(app).await?;
    let pool = PgPoolOptions::new()
        .max_connections(3)
        .acquire_timeout(Duration::from_secs(10))
        .connect(url.as_str())
        .await?;
    *held = Some(pool.clone());
    Ok(pool)
}

/// Drops the engine database's connections, as before a restore.
pub(crate) async fn forget_pool() {
    if let Some(pool) = POOL.lock().await.take() {
        pool.close().await;
    }
}

async fn person(app: &AppState, id: Uuid) -> Result<Person> {
    let row = sqlx::query("SELECT name, email, active FROM omz.people WHERE id = $1")
        .bind(id)
        .fetch_optional(app.db()?.pool())
        .await?
        .ok_or(Error::NotFound { what: "person" })?;
    if !row.try_get::<bool, _>("active")? {
        return Err(Error::Forbidden {
            permission: "an active account".to_owned(),
        });
    }
    Ok(Person {
        person_id: Some(id),
        name: row.try_get("name")?,
        email: row.try_get("email")?,
    })
}

/// The account of `person`, made on first use.
pub(crate) async fn ensure(app: &AppState, person_id: Uuid) -> Result<Account> {
    if let Some(account) = known(app, person_id).await? {
        return Ok(account);
    }
    let _guard = PROVISIONING.lock().await;
    if let Some(account) = known(app, person_id).await? {
        return Ok(account);
    }
    provision(app, person_id).await
}

async fn known(app: &AppState, person_id: Uuid) -> Result<Option<Account>> {
    let row = sqlx::query(
        "SELECT s.engine_team, p.name, p.email FROM omz.sign_people s JOIN omz.people p ON p.id = s.person_id \
         WHERE s.person_id = $1 AND s.active AND p.active",
    )
    .bind(person_id)
    .fetch_optional(app.db()?.pool())
    .await?;
    let Some(row) = row else { return Ok(None) };
    let Some(token) = omz_services::secret(app, ID, &secret_name(person_id))
        .await?
        .filter(|token| !token.is_empty())
    else {
        return Ok(None);
    };
    Ok(Some(Account {
        person: Person {
            person_id: Some(person_id),
            name: row.try_get("name")?,
            email: row.try_get("email")?,
        },
        team: row.try_get("engine_team")?,
        token,
    }))
}

/// Makes the engine account, team name, token and webhook of `person_id`.
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::cognitive_complexity,
    reason = "the tracing macro counts as branches"
)]
async fn provision(app: &AppState, person_id: Uuid) -> Result<Account> {
    let state = engine::load(app).await?;
    let (Some(base), Some(public_url)) = (state.base(), state.public_url.clone()) else {
        return Err(engine::not_ready("the signing engine is not running yet"));
    };
    let person = person(app, person_id).await?;
    let engine_db = pool(app).await?;
    let email = person.email.to_ascii_lowercase();
    if user_id(&engine_db, &email).await?.is_none() {
        sign_up(app, &base, &public_url, &person, person_id).await?;
    }
    let user = user_id(&engine_db, &email)
        .await?
        .ok_or_else(|| failed("make the engine account", "it did not appear"))?;
    let team = prepare(&engine_db, user, &person.name).await?;
    let token = mint(&engine_db, user, team).await?;
    omz_services::put_secret(app, ID, &secret_name(person_id), &token).await?;
    let webhook = hook(app, &engine_db, person_id, user, team).await?;
    sqlx::query(
        "INSERT INTO omz.sign_people (person_id, engine_user, engine_team, email, webhook_id, active) \
         VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT (person_id) DO UPDATE SET engine_user = EXCLUDED.engine_user, \
         engine_team = EXCLUDED.engine_team, email = EXCLUDED.email, webhook_id = EXCLUDED.webhook_id, active = true, \
         updated_at = now()",
    )
    .bind(person_id)
    .bind(user)
    .bind(team)
    .bind(&email)
    .bind(&webhook)
    .execute(app.db()?.pool())
    .await?;
    info!(%person_id, user, team, "made the person's signing account");
    Ok(Account {
        person,
        team,
        token,
    })
}

/// Marks the account's email verified and names its own team after the person; answers the team.
#[cfg_attr(test, mutants::skip)]
async fn prepare(engine_db: &PgPool, user: i32, name: &str) -> Result<i32> {
    sqlx::query(
        "UPDATE \"User\" SET \"emailVerified\" = coalesce(\"emailVerified\", now()), disabled = false WHERE id = $1",
    )
    .bind(user)
    .execute(engine_db)
    .await?;
    let team: i32 = sqlx::query_scalar(
        "SELECT t.id FROM \"Team\" t JOIN \"Organisation\" o ON o.id = t.\"organisationId\" \
         WHERE o.\"ownerUserId\" = $1 AND o.type = 'PERSONAL' ORDER BY t.id LIMIT 1",
    )
    .bind(user)
    .fetch_optional(engine_db)
    .await?
    .ok_or_else(|| failed("find the person's team", "the engine made none"))?;
    sqlx::query("UPDATE \"Team\" SET name = $2 WHERE id = $1")
        .bind(team)
        .bind(name)
        .execute(engine_db)
        .await?;
    Ok(team)
}

/// Replaces the account's token with a new one and answers it.
#[cfg_attr(test, mutants::skip)]
async fn mint(engine_db: &PgPool, user: i32, team: i32) -> Result<String> {
    let token = format!("api_{}", random(32)?);
    let mut tx = engine_db.begin().await?;
    sqlx::query("DELETE FROM \"ApiToken\" WHERE \"userId\" = $1 AND name = $2")
        .bind(user)
        .bind(TOKEN_NAME)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO \"ApiToken\" (name, token, algorithm, \"userId\", \"teamId\") VALUES ($1, $2, 'SHA512', $3, $4)",
    )
    .bind(TOKEN_NAME)
    .bind(token_hash(&token))
    .bind(user)
    .bind(team)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(token)
}

async fn user_id(engine_db: &PgPool, email: &str) -> Result<Option<i32>> {
    Ok(
        sqlx::query_scalar("SELECT id FROM \"User\" WHERE lower(email) = $1")
            .bind(email)
            .fetch_optional(engine_db)
            .await?,
    )
}

/// Signs `person` up through the engine's own sign-up, with a password nobody keeps.
#[cfg_attr(test, mutants::skip)]
async fn sign_up(
    app: &AppState,
    base: &str,
    public_url: &str,
    person: &Person,
    person_id: Uuid,
) -> Result<()> {
    let origin = url::Url::parse(public_url)
        .map(|url| url.origin().ascii_serialization())
        .map_err(|error| failed("read the public address", error))?;
    let password = format!("{}-{}A9!", random(20)?, random(8)?);
    let response = app
        .http()
        .post(format!("{base}/api/auth/email-password/signup"))
        .header("origin", origin)
        .header("x-forwarded-for", pseudo_address(person_id))
        .json(&json!({"name": person.name, "email": person.email, "password": password}))
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|error| failed("reach the engine's sign-up", error))?;
    if response.status().is_success() {
        return Ok(());
    }
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    Err(failed(
        "make the engine account",
        format!("{status}: {}", body.chars().take(300).collect::<String>()),
    ))
}

/// The webhook id the server gives `person`'s webhook.
fn hook_id(person: Uuid) -> String {
    format!("omz_{}", person.simple())
}

/// Points `person`'s webhook at the server, made or updated; `None` without a webhook address.
#[cfg_attr(test, mutants::skip)]
async fn hook(
    app: &AppState,
    engine_db: &PgPool,
    person: Uuid,
    user: i32,
    team: i32,
) -> Result<Option<String>> {
    let Some(url) = engine::hook_url(app).await? else {
        warn!(
            "Sign has no webhook address; set [runtime] daemon_address or sign.admin_reconfigure hook_url"
        );
        return Ok(None);
    };
    let secret = omz_services::ensure_secret(app, ID, HOOK_SECRET).await?;
    let id = hook_id(person);
    let events: Vec<String> = EVENTS.iter().map(|e| (*e).to_owned()).collect();
    sqlx::query(
        "INSERT INTO \"Webhook\" (id, \"webhookUrl\", \"eventTriggers\", secret, enabled, \"userId\", \"teamId\", \"updatedAt\") \
         VALUES ($1, $2, $3::\"WebhookTriggerEvents\"[], $4, true, $5, $6, now()) \
         ON CONFLICT (id) DO UPDATE SET \"webhookUrl\" = EXCLUDED.\"webhookUrl\", \"eventTriggers\" = EXCLUDED.\"eventTriggers\", \
         secret = EXCLUDED.secret, enabled = true, \"teamId\" = EXCLUDED.\"teamId\", \"updatedAt\" = now()",
    )
    .bind(&id)
    .bind(&url)
    .bind(&events)
    .bind(&secret)
    .bind(user)
    .bind(team)
    .execute(engine_db)
    .await?;
    Ok(Some(id))
}

/// Points every webhook the server made at the current webhook address.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn follow_hook_url(app: &AppState) -> Result<()> {
    let rows =
        sqlx::query("SELECT person_id, engine_user, engine_team FROM omz.sign_people WHERE active")
            .fetch_all(app.db()?.pool())
            .await?;
    if rows.is_empty() {
        return Ok(());
    }
    let engine_db = pool(app).await?;
    for row in rows {
        let person: Uuid = row.try_get("person_id")?;
        let id = hook(
            app,
            &engine_db,
            person,
            row.try_get("engine_user")?,
            row.try_get("engine_team")?,
        )
        .await?;
        sqlx::query("UPDATE omz.sign_people SET webhook_id = $2 WHERE person_id = $1")
            .bind(person)
            .bind(id)
            .execute(app.db()?.pool())
            .await?;
    }
    Ok(())
}

/// Takes the token and webhook of everyone who left: their engine account stays, unusable.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn retire(app: &AppState) -> Result<()> {
    let gone: Vec<(Uuid, i32)> = sqlx::query_as(
        "SELECT s.person_id, s.engine_user FROM omz.sign_people s LEFT JOIN omz.people p ON p.id = s.person_id \
         WHERE s.active AND (p.id IS NULL OR NOT p.active)",
    )
    .fetch_all(app.db()?.pool())
    .await?;
    if gone.is_empty() {
        return Ok(());
    }
    let engine_db = pool(app).await?;
    for (person, user) in gone {
        lock_out(&engine_db, person, user).await?;
        omz_services::put_secret(app, ID, &secret_name(person), "").await?;
        sqlx::query(
            "UPDATE omz.sign_people SET active = false, updated_at = now() WHERE person_id = $1",
        )
        .bind(person)
        .execute(app.db()?.pool())
        .await?;
        info!(%person, "retired the person's signing account");
    }
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn lock_out(engine_db: &PgPool, person: Uuid, user: i32) -> Result<()> {
    sqlx::query("DELETE FROM \"ApiToken\" WHERE \"userId\" = $1 AND name = $2")
        .bind(user)
        .bind(TOKEN_NAME)
        .execute(engine_db)
        .await?;
    sqlx::query("DELETE FROM \"Webhook\" WHERE id = $1")
        .bind(hook_id(person))
        .execute(engine_db)
        .await?;
    sqlx::query("UPDATE \"User\" SET disabled = true WHERE id = $1")
        .bind(user)
        .execute(engine_db)
        .await?;
    Ok(())
}

/// Makes an account for every active person now; answers how many have one.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn sync(app: &AppState) -> Result<usize> {
    let people: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM omz.people WHERE active ORDER BY created_at")
            .fetch_all(app.db()?.pool())
            .await?;
    let mut ready = 0;
    for person in people {
        match ensure(app, person).await {
            Ok(_) => ready += 1,
            Err(error) => warn!(%error, %person, "cannot make the person's signing account"),
        }
    }
    Ok(ready)
}

/// How many people have an account.
pub(crate) async fn count(app: &AppState) -> Result<i64> {
    Ok(
        sqlx::query_scalar("SELECT count(*) FROM omz.sign_people WHERE active")
            .fetch_one(app.db()?.pool())
            .await?,
    )
}

/// The person whose team is `team`.
pub(crate) async fn owner_of_team(app: &AppState, team: i64) -> Result<Option<Uuid>> {
    Ok(
        sqlx::query_scalar("SELECT person_id FROM omz.sign_people WHERE engine_team = $1")
            .bind(i32::try_from(team).unwrap_or_default())
            .fetch_optional(app.db()?.pool())
            .await?,
    )
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{hook_id, pseudo_address, random, secret_name, token_hash};

    #[test]
    fn tokens_are_stored_the_way_the_engine_stores_them() {
        assert_eq!(
            token_hash("api_abc"),
            "efd65b4204fa230f521bb06f815c09a7566419acb636265d4d77969c5457af92aa2a68d20deac9e2e0e2c32d6bfa7588e08d5ea2cb393ff2c2049a8e69c8a422"
        );
    }

    #[test]
    fn people_get_stable_names_and_addresses() {
        let person = Uuid::parse_str("0193f6a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b").unwrap();
        assert_eq!(pseudo_address(person), "198.18.74.91");
        assert_eq!(hook_id(person), "omz_0193f6a41c2d7e3f8a9b0c1d2e3f4a5b");
        assert_eq!(
            secret_name(person),
            "token.0193f6a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b"
        );
        let one = random(32).unwrap();
        assert_eq!(one.len(), 32);
        assert!(
            one.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        );
        assert_ne!(one, random(32).unwrap());
    }
}
