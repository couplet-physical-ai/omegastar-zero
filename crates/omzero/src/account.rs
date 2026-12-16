//! `omzero login`, `omzero account …` and `omzero profile …`.

use std::io::{self, BufRead, IsTerminal, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{ArgGroup, Args, Subcommand};
use omz_profile::{
    Certificate, Overrides, PREFIX, PairingCode, Profile, Profiles, Secret, connect,
    probe_certificate,
};
use serde_json::{Value, json};
use tokio::time::sleep;

use crate::client::{ApiError, Auth, Client, request, resolve, usage};
use crate::local;
use crate::render::{Output, render};

/// How often `omzero login --passkey` asks whether the browser has finished.
const POLL_EVERY: Duration = Duration::from_secs(2);

#[derive(Debug, Subcommand)]
pub(crate) enum ProfileCommand {
    /// List profiles; `*` marks the current one
    List,
    /// Make a profile the current one
    Use { name: String },
    /// Show a profile, the current one by default, with its secrets shortened
    Show { name: Option<String> },
    /// Forget a profile
    Remove { name: String },
}

/// The host of `url`, used to name profiles and keys.
pub(crate) fn host_of(url: &str) -> String {
    let rest = url.split("://").last().unwrap_or(url);
    let authority = rest.split('/').next().unwrap_or(rest);
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or(v6)
    } else {
        authority.split(':').next().unwrap_or(authority)
    };
    host.to_owned()
}

fn short(secret: Option<&Secret>) -> String {
    secret.map_or_else(String::new, |s| {
        let shown: String = s.expose().chars().take(10).collect();
        format!("{shown}…")
    })
}

/// Whether to trust a certificate that no trusted authority signed without asking.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trust {
    Yes,
    Ask,
}

/// The URL and pin for `login`: from a pairing code, the given fingerprint, or the server's
/// certificate after confirmation.
pub(crate) async fn server(
    target: String,
    fingerprint: Option<String>,
    trust: Trust,
) -> Result<(String, Option<String>)> {
    if target.trim().starts_with(PREFIX) {
        let code: PairingCode = target.parse().map_err(|error| usage(format!("{error}")))?;
        let connected = connect(&code).await?;
        return Ok((connected.url, Some(code.fingerprint)));
    }
    let url = target.trim_end_matches('/').to_owned();
    if fingerprint.is_some() || !url.starts_with("https://") {
        return Ok((url, fingerprint));
    }
    match probe_certificate(&url).await? {
        Certificate::Trusted => Ok((url, None)),
        Certificate::Untrusted { fingerprint } => {
            eprintln!(
                "{url} presents a certificate no trusted authority signed.\n\
                 SHA-256 fingerprint: {}\n\
                 Compare it with the fingerprint `sudo omzero status` prints on the server.",
                colons(&fingerprint)
            );
            confirm(trust)?;
            Ok((url, Some(fingerprint)))
        }
    }
}

/// `ab12…` as `AB:12:…`, the way openssl prints fingerprints.
pub(crate) fn colons(hex: &str) -> String {
    hex.as_bytes()
        .chunks(2)
        .map(|pair| String::from_utf8_lossy(pair).to_uppercase())
        .collect::<Vec<_>>()
        .join(":")
}

#[cfg_attr(test, mutants::skip)]
fn confirm(trust: Trust) -> Result<()> {
    if trust == Trust::Yes {
        return Ok(());
    }
    if !io::stdin().is_terminal() {
        return Err(usage(
            "pass --yes to trust this certificate, or --fingerprint <sha256> to pin it",
        )
        .into());
    }
    eprint!("Trust this certificate and pin it in the profile? [y/N] ");
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().lock().read_line(&mut answer)?;
    if matches!(answer.trim(), "y" | "Y" | "yes") {
        Ok(())
    } else {
        bail!("cancelled")
    }
}

/// `omzero login`: with a password, or with a passkey or Google in the system browser.
#[derive(Debug, Args)]
#[command(group(ArgGroup::new("server").required(true).args(["target", "url"])))]
pub(crate) struct LoginArgs {
    /// The server's URL, or a pairing code (`OMZ1-…`) that also pins its certificate
    target: Option<String>,
    /// The server's URL (the same as the first argument)
    #[arg(long)]
    url: Option<String>,
    /// Pinned SHA-256 of the server certificate; without it, a certificate no trusted
    /// authority signed is shown for confirmation
    #[arg(long)]
    fingerprint: Option<String>,
    /// Trust the certificate shown without asking
    #[arg(long)]
    yes: bool,
    /// Your email, to sign in with your password
    #[arg(long, required_unless_present_any = ["passkey", "google"])]
    email: Option<String>,
    /// Your password; asked for when not given
    #[arg(long, env = "OMZ_PASSWORD", hide_env_values = true)]
    password: Option<String>,
    /// The new password to choose when yours is temporary, as after an admin reset;
    /// asked for when needed and not given
    #[arg(long, env = "OMZ_NEW_PASSWORD", hide_env_values = true)]
    new_password: Option<String>,
    /// Sign in with a passkey: opens the system browser and waits until you are done there
    #[arg(long, conflicts_with_all = ["email", "google"])]
    passkey: bool,
    /// Sign in with Google in the system browser
    #[arg(long, conflicts_with = "email")]
    google: bool,
    /// Profile name; the server's host by default
    #[arg(long)]
    profile: Option<String>,
}

/// Signs in, makes a personal API key named after this machine's view of the host, saves the profile.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn login(args: LoginArgs) -> Result<()> {
    let trust = if args.yes { Trust::Yes } else { Trust::Ask };
    let target = args.target.or(args.url).unwrap_or_default();
    let (url, fingerprint) = server(target, args.fingerprint, trust).await?;
    let base = Profile {
        url: url.trim_end_matches('/').to_owned(),
        fingerprint: fingerprint.filter(|f| !f.is_empty()),
        ..Profile::default()
    };
    let client = Client::new(base.clone())?;
    let session = if args.passkey || args.google {
        let method = if args.passkey { "passkey" } else { "google" };
        browser_sign_in(&client, method, open_browser, POLL_EVERY).await?
    } else {
        let email = args.email.unwrap_or_default();
        let password = match args.password {
            Some(password) => password,
            None => ask("Password", "--password")?,
        };
        let new_password = args.new_password;
        password_sign_in(&client, &email, &password, || {
            new_password.map_or_else(|| choose("--new-password"), Ok)
        })
        .await?
    };
    let name = save_session(base, session, args.profile).await?;
    println!("Signed in to {url} as profile {name}.");
    Ok(())
}

/// The session of `email`. A temporary password is replaced with the one `new_password` gives.
async fn password_sign_in(
    client: &Client,
    email: &str,
    password: &str,
    new_password: impl FnOnce() -> Result<String>,
) -> Result<String> {
    let login = |body: Value| request("POST", "/api/auth/login", Some(body));
    let first = json!({"email": email, "password": password});
    match client.send(&login(first), Auth::Best).await {
        Ok(answer) => text(&answer, "/session"),
        Err(error) if code(&error) == Some("password_change_required") => {
            eprintln!("Your password is temporary: choose a new one.");
            let body =
                json!({"email": email, "password": password, "new_password": new_password()?});
            text(&client.send(&login(body), Auth::Best).await?, "/session")
        }
        Err(error) => Err(error),
    }
}

/// The error code of a failed API call.
pub(crate) fn code(error: &anyhow::Error) -> Option<&str> {
    error
        .downcast_ref::<ApiError>()
        .map(|api| api.code.as_str())
}

/// Signs in with `method` in the system browser, which `open` starts, and waits for the session.
async fn browser_sign_in(
    client: &Client,
    method: &str,
    open: fn(&str),
    every: Duration,
) -> Result<String> {
    let create = request("POST", "/api/auth/handoff", Some(json!({"method": method})));
    let handoff = client.send(&create, Auth::Best).await?;
    let url = text(&handoff, "/url")?;
    eprintln!("Finish signing in in your browser:\n  {url}");
    open(&url);
    let claim = request(
        "POST",
        &format!("/api/auth/handoff/{}/claim", text(&handoff, "/id")?),
        Some(json!({"poll_token": text(&handoff, "/poll_token")?})),
    );
    loop {
        let answer = client.send(&claim, Auth::Best).await?;
        if let Some(session) = answer.pointer("/session").and_then(Value::as_str) {
            return Ok(session.to_owned());
        }
        sleep(every).await;
    }
}

/// Opens `url` in the system browser, if there is one.
#[cfg_attr(test, mutants::skip)]
fn open_browser(url: &str) {
    let program = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let opened = Command::new(program)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if opened.is_err() {
        eprintln!("Open the link above in a browser.");
    }
}

/// A secret typed at the terminal without echo; `flag` gives it without a terminal.
#[cfg_attr(test, mutants::skip)]
fn ask(label: &str, flag: &str) -> Result<String> {
    if !io::stdin().is_terminal() {
        return Err(usage(format!("{label} needed: pass {flag}")).into());
    }
    eprint!("{label}: ");
    io::stderr().flush()?;
    let hidden = stty("-echo");
    let mut line = String::new();
    let read = io::stdin().lock().read_line(&mut line);
    if hidden {
        stty("echo");
        eprintln!();
    }
    read?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg_attr(test, mutants::skip)]
fn stty(setting: &str) -> bool {
    Command::new("stty")
        .arg(setting)
        .stdin(Stdio::inherit())
        .status()
        .is_ok_and(|status| status.success())
}

/// A new password typed twice.
#[cfg_attr(test, mutants::skip)]
fn choose(flag: &str) -> Result<String> {
    let first = ask("New password", flag)?;
    if ask("New password again", flag)? != first {
        bail!("the two passwords differ");
    }
    Ok(first)
}

/// Makes a personal API key with `session`, saves the profile and returns its name.
async fn save_session(base: Profile, session: String, name: Option<String>) -> Result<String> {
    let host = host_of(&base.url);
    let signed_in = Profile {
        session: Some(Secret::new(session)),
        ..base
    };
    let key = Client::new(signed_in.clone())?
        .send(
            &request(
                "POST",
                "/api/keys",
                Some(json!({"name": format!("omzero {host}")})),
            ),
            Auth::Best,
        )
        .await?;
    let profile = Profile {
        api_key: Some(Secret::new(text(&key, "/token")?)),
        ..signed_in
    };
    let name = name.unwrap_or(host);
    save(&name, profile)?;
    Ok(name)
}

#[derive(Debug, Subcommand)]
pub(crate) enum AccountCommand {
    /// Show how you sign in: password, passkeys and linked accounts
    Show,
    /// Change your password, set one on a passkey-only account, or stop using one with --remove
    Password(PasswordArgs),
    /// List, add, rename and delete your passkeys
    Passkeys {
        #[command(subcommand)]
        command: PasskeysCommand,
    },
}

#[derive(Debug, Args)]
pub(crate) struct PasswordArgs {
    /// Stop using a password and sign in with passkeys only; needs a passkey
    #[arg(long, conflicts_with_all = ["current", "new"])]
    remove: bool,
    /// Your current password; asked for when you have one and it is not given
    #[arg(long, env = "OMZ_PASSWORD", hide_env_values = true)]
    current: Option<String>,
    /// The new password; asked for twice when not given
    #[arg(long, env = "OMZ_NEW_PASSWORD", hide_env_values = true)]
    new: Option<String>,
}

#[derive(Debug, Subcommand)]
pub(crate) enum PasskeysCommand {
    /// List your passkeys
    List,
    /// Add a passkey: opens the system browser, where you sign in and create it
    Add,
    /// Rename a passkey, e.g. `omzero account passkeys rename <id> "Work laptop"`
    Rename { id: String, label: String },
    /// Delete a passkey; refused when it is your only way to sign in
    Delete { id: String },
}

/// Runs `omzero account …` against the profile in use.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn account(command: AccountCommand, output: Output) -> Result<()> {
    let client = match command {
        AccountCommand::Password(_) if !local::wanted() => {
            Client::new(session_first(resolve()?.profile))?
        }
        AccountCommand::Show | AccountCommand::Password(_) | AccountCommand::Passkeys { .. } => {
            Client::from_env()?
        }
    };
    let text = account_with(&client, command, output, open_browser).await?;
    if !text.is_empty() {
        println!("{text}");
    }
    Ok(())
}

/// Only a session may give a passkey-only account its first password, so a profile with an app
/// session sends that and not its API key.
fn session_first(profile: Profile) -> Profile {
    if profile.session.is_some() {
        Profile {
            api_key: None,
            ..profile
        }
    } else {
        profile
    }
}

async fn call(client: &Client, method: &str, uri: &str, body: Option<Value>) -> Result<Value> {
    client.send(&request(method, uri, body), Auth::Best).await
}

async fn account_with(
    client: &Client,
    command: AccountCommand,
    output: Output,
    open: fn(&str),
) -> Result<String> {
    match command {
        AccountCommand::Show => Ok(render(
            &call(client, "GET", "/api/me/security", None).await?,
            output,
        )),
        AccountCommand::Password(args) => password(client, args).await,
        AccountCommand::Passkeys { command } => passkeys(client, command, output, open).await,
    }
}

async fn password(client: &Client, args: PasswordArgs) -> Result<String> {
    if args.remove {
        call(client, "DELETE", "/api/me/password", None).await?;
        return Ok("Password removed: sign in with a passkey from now on.".to_owned());
    }
    let security = call(client, "GET", "/api/me/security", None).await?;
    let has_password = security.get("password") == Some(&Value::Bool(true));
    let current = match args.current {
        Some(current) if has_password => Some(current),
        None if has_password => Some(ask("Current password", "--current")?),
        Some(_) | None => None,
    };
    let new = args.new.map_or_else(|| choose("--new"), Ok)?;
    let body = json!({"current": current, "new": new});
    call(client, "POST", "/api/me/password", Some(body)).await?;
    Ok(if has_password {
        "Password changed."
    } else {
        "Password set."
    }
    .to_owned())
}

async fn passkeys(
    client: &Client,
    command: PasskeysCommand,
    output: Output,
    open: fn(&str),
) -> Result<String> {
    Ok(match command {
        PasskeysCommand::List => render(
            &call(client, "GET", "/api/me/passkeys?limit=200", None).await?,
            output,
        ),
        PasskeysCommand::Add => {
            let answer = call(client, "POST", "/api/me/passkeys/register", Some(json!({}))).await?;
            let url = text(&answer, "/url")?;
            open(&url);
            format!(
                "Add the passkey in your browser:\n  {url}\nThen `omzero account passkeys list` shows it."
            )
        }
        PasskeysCommand::Rename { id, label } => {
            let uri = format!("/api/me/passkeys/{id}");
            let body = json!({"label": label});
            render(&call(client, "PATCH", &uri, Some(body)).await?, output)
        }
        PasskeysCommand::Delete { id } => {
            call(client, "DELETE", &format!("/api/me/passkeys/{id}"), None).await?;
            "Passkey deleted.".to_owned()
        }
    })
}

fn text(value: &Value, pointer: &str) -> Result<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .with_context(|| format!("the server's answer has no {pointer}: {value}"))
}

/// Adds or replaces profile `name`, makes it current and writes the file.
pub(crate) fn save(name: &str, profile: Profile) -> Result<()> {
    let mut profiles = Profiles::load()?;
    profiles.upsert(name, profile);
    profiles.save()?;
    Ok(())
}

pub(crate) fn profile(command: ProfileCommand) -> Result<()> {
    let mut profiles = Profiles::load()?;
    match command {
        ProfileCommand::List => {
            let current = profiles.current_name(&Overrides::from_env()).to_owned();
            for (name, p) in &profiles.profiles {
                let mark = if *name == current { "*" } else { " " };
                println!("{mark} {name:20} {}", p.url);
            }
        }
        ProfileCommand::Use { name } => {
            if !profiles.profiles.contains_key(&name) {
                return Err(usage(format!("no profile named {name}")).into());
            }
            profiles.current = Some(name);
            profiles.save()?;
        }
        ProfileCommand::Show { name } => {
            let name =
                name.unwrap_or_else(|| profiles.current_name(&Overrides::from_env()).to_owned());
            let p = profiles
                .profiles
                .get(&name)
                .ok_or_else(|| usage(format!("no profile named {name}")))?;
            println!("name         {name}");
            println!("url          {}", p.url);
            println!(
                "fingerprint  {}",
                p.fingerprint.as_deref().unwrap_or_default()
            );
            println!("api_key      {}", short(p.api_key.as_ref()));
            println!("session      {}", short(p.session.as_ref()));
            println!("setup_token  {}", short(p.setup_token.as_ref()));
        }
        ProfileCommand::Remove { name } => {
            if profiles.profiles.remove(&name).is_none() {
                return Err(usage(format!("no profile named {name}")).into());
            }
            if profiles.current.as_deref() == Some(name.as_str()) {
                profiles.current = None;
            }
            profiles.save()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::mem;
    use std::sync::{Arc, Mutex, PoisonError};
    use std::time::Duration;

    use axum::extract::{Path, State};
    use axum::http::StatusCode;
    use axum::routing::{get, patch, post};
    use axum::{Json, Router};
    use omz_profile::{Profile, Secret};
    use serde_json::{Value, json};
    use tokio::net::TcpListener;

    use super::{
        AccountCommand, PasskeysCommand, PasswordArgs, account_with, browser_sign_in, code, colons,
        host_of, password_sign_in, session_first,
    };
    use crate::client::Client;
    use crate::render::Output;

    type Seen = Arc<Mutex<Vec<String>>>;

    fn note(seen: &Seen, what: String) {
        seen.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(what);
    }

    fn taken(seen: &Seen) -> Vec<String> {
        mem::take(&mut *seen.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn failure(status: StatusCode, code: &str) -> (StatusCode, Json<Value>) {
        (
            status,
            Json(json!({"error": {"code": code, "message": code}})),
        )
    }

    async fn login(Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
        match (body["password"].as_str(), body["new_password"].as_str()) {
            (Some("pw"), None) => (StatusCode::OK, Json(json!({"session": "omz_s_pw"}))),
            (Some("temporary"), None) => failure(StatusCode::FORBIDDEN, "password_change_required"),
            (Some("temporary"), Some("chosen")) => {
                (StatusCode::OK, Json(json!({"session": "omz_s_chosen"})))
            }
            _ => failure(StatusCode::UNAUTHORIZED, "invalid_credentials"),
        }
    }

    async fn handoff(
        State(seen): State<Seen>,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        note(&seen, format!("handoff {}", body["method"]));
        let id = if body["method"] == "google" {
            "old"
        } else {
            "h1"
        };
        let answer = json!({"id": id, "url": "https://work.example.com/open", "poll_token": "pt"});
        (StatusCode::CREATED, Json(answer))
    }

    async fn claim(
        State(seen): State<Seen>,
        Path(id): Path<String>,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        assert_eq!(body, json!({"poll_token": "pt"}));
        if id == "old" {
            return failure(StatusCode::GONE, "handoff_expired");
        }
        let mut calls = seen.lock().unwrap_or_else(PoisonError::into_inner);
        calls.push("claim".to_owned());
        if calls.iter().filter(|c| *c == "claim").count() < 3 {
            (StatusCode::ACCEPTED, Json(json!({"status": "pending"})))
        } else {
            (StatusCode::OK, Json(json!({"session": "omz_s_handoff"})))
        }
    }

    async fn security(State(seen): State<Seen>) -> Json<Value> {
        let has = !seen
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .any(|c| c == "no password");
        Json(json!({"password": has, "passkeys": []}))
    }

    async fn record(State(seen): State<Seen>, body: Option<Json<Value>>) -> Json<Value> {
        let body = body.map_or(Value::Null, |Json(body)| body);
        note(&seen, body.to_string());
        Json(
            json!({"id": "p1", "label": body["label"], "url": "https://work.example.com/kc/register"}),
        )
    }

    async fn passkeys() -> Json<Value> {
        Json(json!({"items": [{"id": "p1", "label": "Laptop"}], "next_cursor": null}))
    }

    async fn server(seen: &Seen) -> Client {
        let router = Router::new()
            .route("/api/auth/login", post(login))
            .route("/api/auth/handoff", post(handoff))
            .route("/api/auth/handoff/{id}/claim", post(claim))
            .route("/api/me/security", get(security))
            .route("/api/me/password", post(record).delete(record))
            .route("/api/me/passkeys", get(passkeys))
            .route("/api/me/passkeys/register", post(record))
            .route("/api/me/passkeys/{id}", patch(record).delete(record))
            .with_state(Arc::clone(seen));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Client::new(Profile {
            url,
            ..Profile::default()
        })
        .unwrap()
    }

    #[tokio::test]
    async fn a_temporary_password_is_replaced_at_sign_in() {
        let client = server(&Seen::default()).await;
        let never = || -> anyhow::Result<String> { anyhow::bail!("not asked") };
        assert_eq!(
            password_sign_in(&client, "a@example.com", "pw", never)
                .await
                .unwrap(),
            "omz_s_pw"
        );
        let chosen = || Ok("chosen".to_owned());
        assert_eq!(
            password_sign_in(&client, "a@example.com", "temporary", chosen)
                .await
                .unwrap(),
            "omz_s_chosen"
        );
        let refused = password_sign_in(&client, "a@example.com", "temporary", never).await;
        assert_eq!(refused.unwrap_err().to_string(), "not asked");
        let wrong = password_sign_in(&client, "a@example.com", "no", never).await;
        assert_eq!(code(&wrong.unwrap_err()), Some("invalid_credentials"));
    }

    static OPENED: Mutex<Vec<String>> = Mutex::new(Vec::new());

    fn open(url: &str) {
        OPENED
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(url.to_owned());
    }

    #[tokio::test]
    async fn browser_sign_in_opens_the_link_and_waits_for_the_session() {
        let seen = Seen::default();
        let client = server(&seen).await;
        let session = browser_sign_in(&client, "passkey", open, Duration::ZERO)
            .await
            .unwrap();
        assert_eq!(session, "omz_s_handoff");
        assert_eq!(
            taken(&seen),
            ["handoff \"passkey\"", "claim", "claim", "claim"]
        );
        assert!(
            OPENED
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains(&"https://work.example.com/open".to_owned())
        );
        let expired = browser_sign_in(&client, "google", open, Duration::ZERO).await;
        assert_eq!(code(&expired.unwrap_err()), Some("handoff_expired"));
    }

    fn password(current: Option<&str>, new: Option<&str>) -> AccountCommand {
        AccountCommand::Password(PasswordArgs {
            remove: false,
            current: current.map(str::to_owned),
            new: new.map(str::to_owned),
        })
    }

    #[test]
    fn password_commands_send_the_session_when_there_is_one() {
        let both = Profile {
            url: "https://work.example.com".to_owned(),
            api_key: Some(Secret::new("omz_k_key")),
            session: Some(Secret::new("omz_s_session")),
            ..Profile::default()
        };
        let chosen = session_first(both.clone());
        assert_eq!(chosen.api_key, None);
        assert_eq!(chosen.session, both.session);
        let key_only = Profile {
            session: None,
            ..both
        };
        assert_eq!(session_first(key_only.clone()).api_key, key_only.api_key);
    }

    #[tokio::test]
    async fn account_commands_call_the_api() {
        let seen = Seen::default();
        let client = server(&seen).await;
        let run = |command| account_with(&client, command, Output::Human, open);
        let shown = run(AccountCommand::Show).await.unwrap();
        assert!(shown.contains("password"), "{shown}");
        assert_eq!(
            run(password(Some("old"), Some("new"))).await.unwrap(),
            "Password changed."
        );
        assert_eq!(taken(&seen), [r#"{"current":"old","new":"new"}"#]);
        assert!(
            run(AccountCommand::Password(PasswordArgs {
                remove: true,
                current: None,
                new: None
            }))
            .await
            .unwrap()
            .starts_with("Password removed")
        );
        assert_eq!(taken(&seen), ["null"]);
        note(&seen, "no password".to_owned());
        assert_eq!(
            run(password(Some("ignored"), Some("first"))).await.unwrap(),
            "Password set."
        );
        assert_eq!(
            taken(&seen),
            ["no password", r#"{"current":null,"new":"first"}"#]
        );
    }

    #[tokio::test]
    async fn the_current_password_is_needed_only_when_there_is_one() {
        let seen = Seen::default();
        let client = server(&seen).await;
        let run = |command| account_with(&client, command, Output::Human, open);
        let asked = run(password(None, Some("new"))).await.unwrap_err();
        assert!(asked.to_string().contains("--current"), "{asked}");
        assert_eq!(taken(&seen), Vec::<String>::new());
        note(&seen, "no password".to_owned());
        assert_eq!(
            run(password(None, Some("first"))).await.unwrap(),
            "Password set."
        );
        assert_eq!(
            taken(&seen),
            ["no password", r#"{"current":null,"new":"first"}"#]
        );
    }

    #[tokio::test]
    async fn passkey_commands_call_the_api() {
        let seen = Seen::default();
        let client = server(&seen).await;
        let run = |command| {
            account_with(
                &client,
                AccountCommand::Passkeys { command },
                Output::Human,
                open,
            )
        };
        assert!(run(PasskeysCommand::List).await.unwrap().contains("Laptop"));
        let added = run(PasskeysCommand::Add).await.unwrap();
        assert!(
            added.contains("https://work.example.com/kc/register"),
            "{added}"
        );
        assert!(
            OPENED
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains(&"https://work.example.com/kc/register".to_owned())
        );
        let renamed = run(PasskeysCommand::Rename {
            id: "p1".to_owned(),
            label: "Work".to_owned(),
        })
        .await
        .unwrap();
        assert!(renamed.contains("Work"), "{renamed}");
        assert_eq!(
            run(PasskeysCommand::Delete {
                id: "p1".to_owned()
            })
            .await
            .unwrap(),
            "Passkey deleted."
        );
        assert_eq!(taken(&seen), ["{}", r#"{"label":"Work"}"#, "null"]);
    }

    #[test]
    fn fingerprints_print_like_openssl() {
        assert_eq!(colons("ab12cd"), "AB:12:CD");
        assert_eq!(colons(""), "");
    }

    #[test]
    fn hosts_of_urls() {
        let cases = [
            ("https://203.0.113.7:7443", "203.0.113.7"),
            ("https://work.example.com/", "work.example.com"),
            ("https://[2001:db8::1]:7443/x", "2001:db8::1"),
            ("work.example.com", "work.example.com"),
        ];
        for (url, host) in cases {
            assert_eq!(host_of(url), host, "{url}");
        }
    }
}
