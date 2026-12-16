//! `omzero admin …`: recovery for someone locked out. As root on the server it uses local root
//! access, so it works with no admin signed in: `sudo omzero admin reset-password ada@example.com`.

use anyhow::{Context, Result};
use clap::Subcommand;
use reqwest::Url;
use serde_json::{Value, json};

use crate::client::{Auth, Client, request};
use crate::render::{Output, render};

#[derive(Debug, Subcommand)]
pub(crate) enum AdminCommand {
    /// Reset someone's password and print a temporary one they change at their next sign-in
    ResetPassword {
        /// The person's email
        email: String,
        /// The new password; the server makes one up when not given
        #[arg(long)]
        password: Option<String>,
        /// Keep the password: no change needed at the next sign-in
        #[arg(long)]
        permanent: bool,
    },
    /// Remove all of someone's passkeys, as after a lost device; their password stays
    ClearPasskeys {
        /// The person's email
        email: String,
    },
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(command: AdminCommand, output: Output) -> Result<()> {
    let text = run_with(&Client::from_env()?, command, output).await?;
    if !text.is_empty() {
        println!("{text}");
    }
    Ok(())
}

async fn run_with(client: &Client, command: AdminCommand, output: Output) -> Result<String> {
    match command {
        AdminCommand::ResetPassword {
            email,
            password,
            permanent,
        } => {
            let email = email.trim();
            let id = person(client, email).await?;
            let body = json!({"password": password, "temporary": !permanent});
            let uri = format!("/api/v1/access/users/{id}/password");
            let answer = client
                .send(&request("POST", &uri, Some(body)), Auth::Best)
                .await?;
            let made_up = answer.get("password").and_then(Value::as_str);
            Ok(match (output, made_up) {
                (Output::Json, _) => render(&answer, output),
                (Output::Human, Some(made_up)) if permanent => {
                    format!("New password for {email}: {made_up}")
                }
                (Output::Human, Some(made_up)) => format!(
                    "Temporary password for {email}: {made_up}\n\
                     They sign in with it and choose a new one; it is shown only now."
                ),
                (Output::Human, None) => format!("Password of {email} reset."),
            })
        }
        AdminCommand::ClearPasskeys { email } => {
            let email = email.trim();
            let id = person(client, email).await?;
            let uri = format!("/api/v1/access/users/{id}/passkeys");
            let answer = client
                .send(&request("DELETE", &uri, None), Auth::Best)
                .await?;
            Ok(match output {
                Output::Json => render(&answer, output),
                Output::Human => format!(
                    "Removed {} passkeys of {email}.",
                    answer.get("removed").unwrap_or(&json!(0))
                ),
            })
        }
    }
}

/// The id of the account whose email is `email`, in any case.
async fn person(client: &Client, email: &str) -> Result<String> {
    let mut url = Url::parse(&client.base)?.join("/api/v1/access/users")?;
    url.query_pairs_mut()
        .append_pair("search", email)
        .append_pair("max", "100");
    let uri = format!("{}?{}", url.path(), url.query().unwrap_or_default());
    let found = client.send(&request("GET", &uri, None), Auth::Best).await?;
    found
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|user| {
            user.get("email")
                .and_then(Value::as_str)
                .is_some_and(|address| address.eq_ignore_ascii_case(email))
        })
        .and_then(|user| user.get("id")?.as_str().map(str::to_owned))
        .with_context(|| format!("no account has the email {email}"))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use axum::extract::{Path, Query};
    use axum::http::{HeaderMap, StatusCode, header};
    use axum::routing::{delete, get, post};
    use axum::{Json, Router};
    use omz_profile::{Profile, Secret};
    use serde_json::{Value, json};
    use tokio::net::TcpListener;

    use super::{AdminCommand, run_with};
    use crate::client::Client;
    use crate::render::Output;

    const ADA: &str = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";

    fn local(headers: &HeaderMap) -> bool {
        headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            == Some("Local root")
    }

    async fn users(
        headers: HeaderMap,
        Query(query): Query<HashMap<String, String>>,
    ) -> Json<Value> {
        assert!(local(&headers));
        assert_eq!(query.get("max").map(String::as_str), Some("100"));
        let found = match query.get("search").map(String::as_str) {
            Some("ADA@example.com") => json!([
                {"id": "0193a8c4-0000-7000-8000-000000000000", "email": "ada.lovelace@example.com"},
                {"id": ADA, "email": "ada@example.com"}
            ]),
            _ => json!([]),
        };
        Json(json!({"items": found}))
    }

    async fn reset(Path(id): Path<String>, Json(body): Json<Value>) -> Json<Value> {
        assert_eq!(id, ADA);
        match body["password"].as_str() {
            Some(_) => Json(json!({"temporary": body["temporary"]})),
            None => Json(json!({"password": "made-up", "temporary": body["temporary"]})),
        }
    }

    async fn clear(Path(id): Path<String>) -> (StatusCode, Json<Value>) {
        assert_eq!(id, ADA);
        (StatusCode::OK, Json(json!({"removed": 2})))
    }

    async fn client() -> Client {
        let router = Router::new()
            .route("/api/v1/access/users", get(users))
            .route("/api/v1/access/users/{id}/password", post(reset))
            .route("/api/v1/access/users/{id}/passkeys", delete(clear));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let profile = Profile {
            url,
            ..Profile::default()
        };
        Client::local(profile, Secret::new("root".to_owned())).unwrap()
    }

    fn reset_password(password: Option<&str>) -> AdminCommand {
        AdminCommand::ResetPassword {
            email: " ADA@example.com ".to_owned(),
            password: password.map(str::to_owned),
            permanent: false,
        }
    }

    #[tokio::test]
    async fn reset_password_finds_the_exact_email_and_prints_the_password_once() {
        let client = client().await;
        let human = |command| run_with(&client, command, Output::Human);
        let made_up = human(reset_password(None)).await.unwrap();
        assert!(
            made_up.starts_with("Temporary password for ADA@example.com: made-up\n"),
            "{made_up}"
        );
        assert_eq!(
            human(AdminCommand::ResetPassword {
                email: "ADA@example.com".to_owned(),
                password: None,
                permanent: true
            })
            .await
            .unwrap(),
            "New password for ADA@example.com: made-up"
        );
        assert_eq!(
            human(reset_password(Some("chosen"))).await.unwrap(),
            "Password of ADA@example.com reset."
        );
        let json = run_with(&client, reset_password(None), Output::Json)
            .await
            .unwrap();
        let answer: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(answer, json!({"password": "made-up", "temporary": true}));
        let missing = AdminCommand::ResetPassword {
            email: "nobody@example.com".to_owned(),
            password: None,
            permanent: false,
        };
        assert_eq!(
            human(missing).await.unwrap_err().to_string(),
            "no account has the email nobody@example.com"
        );
    }

    #[tokio::test]
    async fn clear_passkeys_reports_how_many() {
        let client = client().await;
        let clear = |email: &str| AdminCommand::ClearPasskeys {
            email: email.to_owned(),
        };
        assert_eq!(
            run_with(&client, clear("ADA@example.com"), Output::Human)
                .await
                .unwrap(),
            "Removed 2 passkeys of ADA@example.com."
        );
        let json = run_with(&client, clear("ADA@example.com"), Output::Json)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&json).unwrap(),
            json!({"removed": 2})
        );
        assert!(
            run_with(&client, clear("bob@example.com"), Output::Human)
                .await
                .is_err()
        );
    }
}
