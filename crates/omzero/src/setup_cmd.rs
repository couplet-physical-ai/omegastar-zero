//! `omzero setup …`: drives the setup API (`contract/setup-api.md`) from a terminal or an agent.

use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use omz_profile::{PairingCode, Profile, Profiles, Secret, connect};
use serde_json::{Value, json};
use tokio::time::sleep;

use crate::account::{host_of, save};
use crate::client::{Auth, Client, request, resolve, usage};
use crate::render::{Output, render};

const POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Subcommand)]
pub(crate) enum SetupCommand {
    /// Reach a server in setup mode with the pairing code it printed, and save it as a profile
    Pair {
        code: String,
        /// Profile name; the server's host by default
        #[arg(long)]
        profile: Option<String>,
    },
    /// Give the server its PostgreSQL connection string
    Database { dsn: String },
    /// Domain name for the server, or --skip to keep using its address
    Domain(DomainStep),
    /// Configure Google sign-in, or leave it for later with --skip
    Sso(Sso),
    /// Create the first admin; saves the returned API key in the profile
    Admin {
        #[arg(long)]
        name: String,
        #[arg(long)]
        email: String,
        #[arg(long, env = "OMZ_PASSWORD", hide_env_values = true)]
        password: String,
    },
    /// Show the setup steps; with --wait, follow them until the server needs input or is done
    Status {
        #[arg(long)]
        wait: bool,
        /// Give up waiting after this many seconds
        #[arg(long, default_value_t = 1800)]
        timeout: u64,
    },
}

#[derive(Debug, Args)]
pub(crate) struct Sso {
    #[arg(
        long,
        required_unless_present = "skip",
        requires = "google_client_secret"
    )]
    google_client_id: Option<String>,
    #[arg(long, env = "OMZ_GOOGLE_CLIENT_SECRET", hide_env_values = true)]
    google_client_secret: Option<String>,
    #[arg(long, conflicts_with_all = ["google_client_id", "google_client_secret"])]
    skip: bool,
}

#[derive(Debug, clap::Args)]
pub(crate) struct DomainStep {
    #[arg(required_unless_present = "skip", conflicts_with = "skip")]
    domain: Option<String>,
    #[arg(long)]
    skip: bool,
    /// Do not turn on Meetings at meet.<domain> when setup completes
    #[arg(long, conflicts_with = "skip")]
    no_meetings: bool,
}

impl DomainStep {
    /// The step's body; Meetings is on unless turned off.
    fn body(&self) -> Value {
        if self.no_meetings {
            json!({"domain": self.domain, "meetings": false})
        } else {
            json!({"domain": self.domain})
        }
    }
}

pub(crate) async fn run(command: SetupCommand, output: Output) -> Result<()> {
    match command {
        SetupCommand::Pair { code, profile } => pair(&code, profile).await,
        SetupCommand::Database { dsn } => {
            post("/api/setup/database", json!({"url": dsn}), output).await
        }
        SetupCommand::Domain(step) => post("/api/setup/domain", step.body(), output).await,
        SetupCommand::Sso(sso) => {
            let google = match (sso.google_client_id, sso.google_client_secret) {
                (Some(client_id), Some(client_secret)) => {
                    json!({"client_id": client_id, "client_secret": client_secret})
                }
                (Some(_), None) => return Err(usage("--google-client-secret is required").into()),
                (None, _) => Value::Null,
            };
            post("/api/setup/sso", json!({"google": google}), output).await
        }
        SetupCommand::Admin {
            name,
            email,
            password,
        } => admin(name, email, password).await,
        SetupCommand::Status { wait, timeout } => {
            status(Wait::from(wait), Duration::from_secs(timeout), output).await
        }
    }
}

async fn pair(code: &str, profile: Option<String>) -> Result<()> {
    let code: PairingCode = code.parse().map_err(|error| usage(format!("{error}")))?;
    let connected = connect(&code).await?;
    let name = profile.unwrap_or_else(|| host_of(&connected.url));
    save(
        &name,
        Profile {
            url: connected.url.clone(),
            fingerprint: Some(code.fingerprint),
            setup_token: Some(Secret::new(code.token)),
            ..Profile::default()
        },
    )?;
    println!("Paired with {} as profile {name}.", connected.url);
    Ok(())
}

async fn post(path: &str, body: Value, output: Output) -> Result<()> {
    let answer = Client::from_env()?
        .send(&request("POST", path, Some(body)), Auth::Setup)
        .await?;
    match output {
        Output::Json => println!("{}", render(&answer, output)),
        Output::Human => println!("ok"),
    }
    Ok(())
}

async fn admin(name: String, email: String, password: String) -> Result<()> {
    let resolved = resolve()?;
    let answer = Client::new(resolved.profile.clone())?
        .send(
            &request(
                "POST",
                "/api/setup/admin",
                Some(json!({"name": name, "email": email, "password": password})),
            ),
            Auth::Setup,
        )
        .await?;
    let field = |key: &str| answer.get(key).and_then(Value::as_str).map(Secret::new);
    let api_key =
        field("api_key").with_context(|| format!("the answer has no api_key: {answer}"))?;
    let mut profiles = Profiles::load()?;
    let profile = Profile {
        api_key: Some(api_key),
        session: field("session"),
        setup_token: None,
        ..resolved.profile
    };
    profiles.upsert(&resolved.name, profile);
    profiles.save()?;
    println!(
        "Admin {email} created; the API key is saved in profile {}.",
        resolved.name
    );
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wait {
    Once,
    UntilSettled,
}

impl From<bool> for Wait {
    fn from(wait: bool) -> Self {
        if wait { Self::UntilSettled } else { Self::Once }
    }
}

/// The server needs input, finished, or a step failed.
fn settled(state: &Value) -> bool {
    state.get("done") == Some(&Value::Bool(true))
        || state.get("needs").is_some_and(|n| !n.is_null())
        || steps(state)
            .iter()
            .any(|s| s.get("status").and_then(Value::as_str) == Some("failed"))
}

fn steps(state: &Value) -> &[Value] {
    state
        .get("steps")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Overall progress: the mean of the steps' progress, 0 to 100.
pub(crate) fn percent(state: &Value) -> u64 {
    let steps = steps(state);
    let total: u64 = steps
        .iter()
        .map(|s| {
            s.get("progress")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(100)
        })
        .sum();
    u64::try_from(steps.len())
        .ok()
        .filter(|n| *n > 0)
        .map_or(0, |n| total / n)
}

pub(crate) fn describe(state: &Value) -> String {
    let headline = if state.get("done") == Some(&Value::Bool(true)) {
        format!("Setup {}%, done", percent(state))
    } else if let Some(needs) = state.get("needs").and_then(Value::as_str) {
        format!(
            "Setup {}%, waiting for: {needs} (omzero setup {needs} …)",
            percent(state)
        )
    } else {
        format!("Setup {}%", percent(state))
    };
    let lines = steps(state).iter().map(|step| {
        let get = |key| step.get(key).and_then(Value::as_str).unwrap_or_default();
        let glyph = match get("status") {
            "done" => "✓",
            "running" => "…",
            "failed" => "✗",
            _ => "·",
        };
        let progress = step.get("progress").and_then(Value::as_u64).unwrap_or(0);
        format!(
            " {glyph} {:28} {progress:>3}%  {}",
            get("label"),
            get("detail")
        )
        .trim_end()
        .to_owned()
    });
    [headline]
        .into_iter()
        .chain(lines)
        .collect::<Vec<_>>()
        .join("\n")
}

async fn status(wait: Wait, limit: Duration, output: Output) -> Result<()> {
    let client = Client::from_env()?;
    let deadline = Instant::now() + limit;
    let mut last = String::new();
    loop {
        let state = client
            .send(&request("GET", "/api/setup/state", None), Auth::Setup)
            .await?;
        let text = match output {
            Output::Json => state.to_string(),
            Output::Human => describe(&state),
        };
        if text != last {
            println!("{text}");
            last = text;
        }
        if wait == Wait::Once || settled(&state) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            bail!("setup did not settle within {} seconds", limit.as_secs());
        }
        sleep(POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{DomainStep, describe, percent, settled};

    #[test]
    fn the_domain_step_keeps_meetings_on_unless_told() {
        let step = |domain: Option<&str>, no_meetings| DomainStep {
            domain: domain.map(str::to_owned),
            skip: domain.is_none(),
            no_meetings,
        };
        assert_eq!(
            step(Some("work.example.com"), false).body(),
            json!({"domain": "work.example.com"})
        );
        assert_eq!(
            step(Some("work.example.com"), true).body(),
            json!({"domain": "work.example.com", "meetings": false})
        );
        assert_eq!(step(None, false).body(), json!({"domain": null}));
    }

    #[test]
    fn progress_and_description() {
        let state = json!({
            "phase": "services",
            "steps": [
                {"id": "images", "label": "Download images", "status": "done", "progress": 100, "detail": ""},
                {"id": "db", "label": "Database", "status": "running", "progress": 50, "detail": "migrating"},
                {"id": "kc", "label": "Keycloak", "status": "pending", "progress": 0, "detail": ""}
            ],
            "needs": "database",
            "done": false
        });
        assert_eq!(percent(&state), 50);
        assert_eq!(
            describe(&state),
            "Setup 50%, waiting for: database (omzero setup database …)\n \
             ✓ Download images              100%\n \
             … Database                      50%  migrating\n \
             · Keycloak                       0%"
        );
        assert_eq!(percent(&json!({"steps": []})), 0);
        assert_eq!(
            percent(&json!({"steps": [{"progress": 400}, {"progress": 0}]})),
            50
        );
        assert_eq!(
            describe(&json!({"steps": [], "done": true})),
            "Setup 0%, done"
        );
        assert_eq!(
            describe(
                &json!({"steps": [{"label": "Pull", "status": "failed", "progress": 5, "detail": "no space"}]})
            ),
            "Setup 5%\n ✗ Pull                           5%  no space"
        );
    }

    #[test]
    fn settles_on_input_done_or_failure() {
        let cases = [
            (
                json!({"needs": null, "done": false, "steps": [{"status": "running"}]}),
                false,
            ),
            (json!({"needs": "admin", "done": false, "steps": []}), true),
            (json!({"needs": null, "done": true, "steps": []}), true),
            (
                json!({"needs": null, "done": false, "steps": [{"status": "failed"}]}),
                true,
            ),
        ];
        for (state, expected) in cases {
            assert_eq!(settled(&state), expected, "{state}");
        }
    }
}
