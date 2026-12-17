//! Updates from the command line: `omzero server update …` for a server (the `server.update.*` operations, following
//! an update until the new server runs or the old one is back), `omzero self-update` for this command on people's
//! machines, and `omzero update-finish`, the update unit's step on the server.

use std::env;
use std::fs;
use std::io::{self, IsTerminal};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{self, Command};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::Subcommand;
use clap::builder::BoolishValueParser;
use omz_core::crypto::install_crypto_provider;
use omz_mcp::ops::ApiRequest;
use omz_setup::client::{health, pinned_client};
use omz_update::finish::{Finisher, Health, Probe};
use omz_update::job::{Job, Outcome};
use omz_update::layout::Layout;
use omz_update::release::{BASE_ENV, download, fetch, http_client, latest};
use omz_update::sums::{self, SUMS};
use omz_update::systemd::Systemd;
use omz_update::unpack::{BINARY, read_file};
use omz_update::{CURRENT, Source, Version};
use serde_json::{Map, Value, json};
use tokio::time::{Instant, sleep};

use crate::client::{Auth, Client, request};
use crate::render::{Output, render};

const STATUS: &str = "/api/v1/server/update";
const SETTINGS: &str = "/api/v1/server/update/settings";
/// How often `apply` looks at the update.
const POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Subcommand)]
pub(crate) enum UpdateCommand {
    /// Show the version the server runs, the latest release, the last update and the settings
    Status,
    /// Look for a new release now
    Check,
    /// Install the latest release now: download, check, switch, restart, roll back when it does not come up
    Apply {
        /// The version you expect; stops when the latest release is another one
        #[arg(long)]
        version: Option<String>,
        /// Return once the update started instead of following it
        #[arg(long)]
        no_wait: bool,
        /// How long to follow it, in seconds
        #[arg(long, default_value_t = 900)]
        timeout: u64,
    },
    /// Show how the server looks for and installs updates; `settings set` changes it
    Settings {
        #[command(subcommand)]
        command: Option<SettingsCommand>,
    },
}

#[derive(Debug, Subcommand)]
pub(crate) enum SettingsCommand {
    /// Change the settings; what you leave out stays as it is
    Set {
        /// Look for new releases on a schedule: on or off
        #[arg(long, value_parser = BoolishValueParser::new())]
        check: Option<bool>,
        /// Hours between checks, 1 to 24
        #[arg(long, value_parser = clap::value_parser!(u8).range(1..=24))]
        check_every_hours: Option<u8>,
        /// Install new releases without asking, in the maintenance window: on or off
        #[arg(long, value_parser = BoolishValueParser::new())]
        auto_install: Option<bool>,
        /// The maintenance window's start, HH:MM in the server's local time
        #[arg(long)]
        window: Option<String>,
    },
}

/// The request a command sends.
pub(crate) fn to_request(command: &UpdateCommand) -> ApiRequest {
    match command {
        UpdateCommand::Status => request("GET", STATUS, None),
        UpdateCommand::Check => request("POST", &format!("{STATUS}/check"), None),
        UpdateCommand::Apply { version, .. } => request(
            "POST",
            &format!("{STATUS}/apply"),
            Some(json!({"version": version})),
        ),
        UpdateCommand::Settings { command: None } => request("GET", SETTINGS, None),
        UpdateCommand::Settings {
            command:
                Some(SettingsCommand::Set {
                    check,
                    check_every_hours,
                    auto_install,
                    window,
                }),
        } => {
            let mut body = Map::new();
            let mut put = |key: &str, value: Value| {
                if !value.is_null() {
                    body.insert(key.to_owned(), value);
                }
            };
            put("check", json!(check));
            put("check_every_hours", json!(check_every_hours));
            put("auto_install", json!(auto_install));
            put("window", json!(window));
            request("PATCH", SETTINGS, Some(Value::Object(body)))
        }
    }
}

fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or_default()
}

fn on(value: &Value, pointer: &str) -> bool {
    value.pointer(pointer) == Some(&Value::Bool(true))
}

/// `0.2.4 → 0.2.5: downloading (45%)`, or `0.2.4 → 0.2.5: rolled back: <why>`.
pub(crate) fn run_line(run: &Value) -> String {
    let phase = text(run, "/phase").replace('_', " ");
    let progress = run
        .get("progress")
        .and_then(Value::as_u64)
        .map_or_default(|percent| format!(" ({percent}%)"));
    let outcome = text(run, "/outcome").replace('_', " ");
    let detail = text(run, "/detail");
    let versions = format!("{} → {}", text(run, "/from"), text(run, "/to"));
    match (outcome.is_empty(), detail.is_empty()) {
        (true, true) => format!("{versions}: {phase}{progress}"),
        (true, false) => format!("{versions}: {detail}{progress}"),
        (false, true) => format!("{versions}: {outcome}"),
        (false, false) => format!("{versions}: {outcome}: {detail}"),
    }
}

/// The settings in a line.
pub(crate) fn settings_line(settings: &Value) -> String {
    let checks = if on(settings, "/check") {
        format!(
            "checks every {} h",
            settings
                .get("check_every_hours")
                .and_then(Value::as_u64)
                .unwrap_or_default()
        )
    } else {
        "automatic checks off".to_owned()
    };
    let installs = if on(settings, "/auto_install") {
        "installs on its own"
    } else {
        "installs when an admin says"
    };
    format!("{checks}; {installs}; window {}", text(settings, "/window"))
}

/// The status as lines for people.
pub(crate) fn status_summary(view: &Value) -> String {
    let mut lines = vec![format!("version      {}", text(view, "/current"))];
    let latest = match view.get("latest").filter(|latest| !latest.is_null()) {
        None => "not checked yet".to_owned(),
        Some(latest) => {
            let state = if on(view, "/installable") {
                "ready to install: `omzero server update apply`"
            } else if on(view, "/available") {
                "needs the installer"
            } else {
                "up to date"
            };
            format!("{} ({state})", text(latest, "/version"))
        }
    };
    lines.push(format!("latest       {latest}"));
    let blocked = text(view, "/blocked");
    if !blocked.is_empty() {
        lines.push(format!("why          {blocked}"));
    }
    let notes = text(view, "/latest/notes_url");
    if !notes.is_empty() {
        lines.push(format!("notes        {notes}"));
    }
    lines.push(format!(
        "checked      {}",
        or_never(text(view, "/checked_at"))
    ));
    let error = text(view, "/check_error");
    if !error.is_empty() {
        lines.push(format!("check failed {error}"));
    }
    lines.push(format!("source       {}", text(view, "/source")));
    if let Some(run) = view.get("run").filter(|run| !run.is_null()) {
        lines.push(format!("update       {}", run_line(run)));
    }
    let settings = view.get("settings").unwrap_or(&Value::Null);
    lines.push(format!("settings     {}", settings_line(settings)));
    lines.join("\n")
}

fn or_never(at: &str) -> &str {
    if at.is_empty() { "never" } else { at }
}

/// How a followed update ended, when it did: true for the new version running.
pub(crate) fn ended(view: &Value, target: &str) -> Option<bool> {
    let run = view.get("run").filter(|run| !run.is_null())?;
    if text(run, "/to") != target {
        return None;
    }
    match text(run, "/outcome") {
        "done" => Some(true),
        "rolled_back" | "failed" => Some(false),
        _ => None,
    }
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(command: UpdateCommand, output: Output) -> Result<()> {
    let client = Client::from_env()?;
    let answer = client.send(&to_request(&command), Auth::Best).await?;
    let (wait, limit) = match &command {
        UpdateCommand::Apply {
            no_wait, timeout, ..
        } => (!no_wait, Duration::from_secs(*timeout)),
        UpdateCommand::Status | UpdateCommand::Check | UpdateCommand::Settings { .. } => {
            (false, Duration::ZERO)
        }
    };
    if wait {
        return follow(answer, limit, output).await;
    }
    let shown = match (&command, output) {
        (_, Output::Json) => render(&answer, output),
        (UpdateCommand::Settings { .. }, Output::Human) => settings_line(&answer),
        (_, Output::Human) => status_summary(&answer),
    };
    println!("{shown}");
    Ok(())
}

/// Follows an update until it ends or `limit` passes.
/// The server restarts on the way, so a failed request only means it is not back yet.
/// The client is made again each time, since local root access gets a new token on every start.
#[cfg_attr(test, mutants::skip)]
async fn follow(started: Value, limit: Duration, output: Output) -> Result<()> {
    let target = text(&started, "/run/to").to_owned();
    eprintln!(
        "updating the server from {} to {target}",
        text(&started, "/current")
    );
    let deadline = Instant::now() + limit;
    let mut said = String::new();
    let mut view = started;
    loop {
        if let Some(done) = ended(&view, &target) {
            if output == Output::Json {
                println!("{}", render(&view, output));
            }
            let line = view.get("run").map_or_default(run_line);
            if !done {
                bail!("{line}");
            }
            if line != said {
                eprintln!("{line}");
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            bail!("the update is still running; follow it with `omzero server update status`");
        }
        sleep(POLL).await;
        let now = match poll().await {
            Ok(next) => {
                view = next;
                view.get("run").map_or_default(run_line)
            }
            Err(_restarting) => "the server is restarting…".to_owned(),
        };
        let finished = ended(&view, &target) == Some(false);
        if now != said && !finished {
            eprintln!("{now}");
        }
        said = now;
    }
}

#[cfg_attr(test, mutants::skip)]
async fn poll() -> Result<Value> {
    Client::from_env()?
        .send(&request("GET", STATUS, None), Auth::Best)
        .await
}

/// The daemon on this machine, asked over the loopback with its pinned certificate.
#[derive(Debug)]
struct Loopback {
    client: reqwest::Client,
    base: String,
}

impl Probe for Loopback {
    async fn health(&self) -> Health {
        match health(&self.client, &self.base).await {
            Ok(answer) => Health::Answered {
                version: answer.version,
            },
            Err(error) => Health::Silent {
                why: format!("{:#}", anyhow::Error::new(error)),
            },
        }
    }
}

/// `omzero update-finish --job <path>`: the update unit's step.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn finish(job: &Path) -> Result<()> {
    install_crypto_provider();
    let loaded =
        Job::load(job)?.with_context(|| format!("there is no update job at {}", job.display()))?;
    let finisher = Finisher {
        units: Systemd,
        probe: Loopback {
            client: pinned_client(&loaded.fingerprint)?,
            base: loaded.base.clone(),
        },
        poll: POLL,
    };
    let ended = finisher.run(job).await?;
    println!("{}", ended.detail);
    match ended.outcome {
        Some(Outcome::Done) => Ok(()),
        Some(Outcome::RolledBack | Outcome::Failed) | None => {
            bail!("the update did not finish: {}", ended.detail)
        }
    }
}

#[derive(Debug, clap::Args)]
pub(crate) struct SelfUpdateArgs {
    /// Only say whether a newer omzero is out
    #[arg(long)]
    check: bool,
}

/// Why this omzero must not replace itself, if it must not.
pub(crate) fn self_update_refusal(exe: &Path) -> Option<String> {
    if Layout::of_exe(exe).is_some() {
        return Some(
            "this omzero is the server's own: update the server (Settings, Server, Updates, or \
             `sudo omzero server update apply`) and this command follows it"
                .to_owned(),
        );
    }
    let text = exe.to_string_lossy();
    if text.contains("/omegastar-zero/bin/") {
        return Some(
            "this omzero runs from the npm installer's cache: `npx omegastar-zero@latest` runs the latest release".to_owned(),
        );
    }
    None
}

/// `omzero self-update`: the latest release's omzero for this machine, checked against `SHA256SUMS`.
/// It takes the place of this one.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn self_update(args: &SelfUpdateArgs) -> Result<()> {
    let exe = env::current_exe()
        .and_then(fs::canonicalize)
        .context("finding this executable")?;
    if let Some(why) = self_update_refusal(&exe) {
        bail!(why);
    }
    let http = http_client()?;
    let source = Source::from_env(|name| env::var(name).ok());
    let release = latest(&http, &source)
        .await
        .with_context(|| format!("asking {} for the latest release", source.describe()))?;
    let newest: Version = release.version.parse()?;
    if newest <= CURRENT.parse::<Version>()? {
        println!("omzero {CURRENT} is the latest release");
        return Ok(());
    }
    if args.check {
        println!(
            "omzero {newest} is out; this one is {CURRENT}. Run `omzero self-update` to install it."
        );
        return Ok(());
    }
    let name = sums::archive_name()?;
    let listed = fetch(&http, &release.asset_url(SUMS)?).await?;
    let expected = sums::expected(&String::from_utf8_lossy(&listed), &name)?;
    let dir = exe.parent().context("this executable has no directory")?;
    let archive = dir.join(format!(".{name}.{}", process::id()));
    let wanted = Wanted {
        url: release.asset_url(&name)?,
        expected,
        version: release.version.clone(),
    };
    let replaced = replace(&http, &wanted, &archive, &exe).await;
    if let Err(error) = fs::remove_file(&archive)
        && error.kind() != io::ErrorKind::NotFound
    {
        eprintln!("warning: cannot remove {}: {error}", archive.display());
    }
    replaced?;
    println!("omzero {CURRENT} → {newest}: {}", exe.display());
    Ok(())
}

fn writable_hint(dir: &Path) -> String {
    format!(
        "replacing omzero in {}; if you may not write there, run `sudo omzero self-update`",
        dir.display()
    )
}

/// The archive to download: where, its checksum and the version it holds.
#[derive(Debug)]
struct Wanted {
    url: String,
    expected: String,
    version: String,
}

/// Downloads the archive to `archive`, checks it, and puts its omzero in place of `exe` after trying it.
#[cfg_attr(test, mutants::skip)]
async fn replace(
    http: &reqwest::Client,
    wanted: &Wanted,
    archive: &Path,
    exe: &Path,
) -> Result<()> {
    let Wanted {
        url,
        expected,
        version,
    } = wanted;
    let tty = io::stderr().is_terminal();
    let got = download(http, url, archive, |progress| {
        if let (true, Some(percent)) = (tty, progress.percent()) {
            eprint!("\rdownloading omzero {version}: {percent}%");
        }
    })
    .await?;
    if tty {
        eprintln!();
    }
    if got != *expected {
        bail!("checksum mismatch for {url}: expected {expected}, got {got}");
    }
    let binary = read_file(archive, BINARY)?;
    let fresh = PathBuf::from(format!("{}.new", exe.display()));
    let dir = exe.parent().unwrap_or(exe);
    fs::write(&fresh, binary).with_context(|| writable_hint(dir))?;
    fs::set_permissions(&fresh, fs::Permissions::from_mode(0o755))?;
    let said = Command::new(&fresh).arg("version").output();
    let said = said.map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned());
    if said.as_deref().ok() != Some(format!("omzero {version}").as_str()) {
        fs::remove_file(&fresh)?;
        bail!("the downloaded omzero does not run here ({said:?})");
    }
    fs::rename(&fresh, exe).with_context(|| writable_hint(dir))?;
    Ok(())
}

/// The one-line hint for a CLI at `exe` older than the server it talks to.
/// The server's own omzero follows the server, so it gets none.
pub(crate) fn older_hint(exe: &Path, cli: &str, server: &str) -> Option<String> {
    let (Ok(mine), Ok(theirs)) = (cli.parse::<Version>(), server.parse::<Version>()) else {
        return None;
    };
    if mine >= theirs || Layout::of_exe(exe).is_some() {
        return None;
    }
    let how = if self_update_refusal(exe).is_some() {
        "`npx omegastar-zero@latest`"
    } else if env::var(BASE_ENV).is_ok() {
        "`omzero self-update`"
    } else {
        "`omzero self-update` (or `npx omegastar-zero@latest`)"
    };
    Some(format!(
        "note: the server runs {theirs} and this omzero is {mine}; update it with {how}"
    ))
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use clap::Parser;
    use omz_mcp::ops::Payload;
    use serde_json::{Value, json};

    use super::{
        SettingsCommand, UpdateCommand, ended, older_hint, run_line, self_update_refusal,
        settings_line, status_summary, to_request,
    };

    #[derive(Debug, Parser)]
    struct Cli {
        #[command(subcommand)]
        command: UpdateCommand,
    }

    fn parse(words: &[&str]) -> UpdateCommand {
        Cli::try_parse_from([&["update"], words].concat())
            .unwrap()
            .command
    }

    fn sent(command: &UpdateCommand) -> (String, String, Option<Value>) {
        let request = to_request(command);
        let body = match request.body {
            Some(Payload::Json(body)) => Some(body),
            Some(Payload::Form(_)) | None => None,
        };
        (request.method, request.uri, body)
    }

    #[test]
    fn each_command_sends_its_operation() {
        let route = |words: &[&str]| {
            let (method, uri, _) = sent(&parse(words));
            format!("{method} {uri}")
        };
        assert_eq!(route(&["status"]), "GET /api/v1/server/update");
        assert_eq!(route(&["check"]), "POST /api/v1/server/update/check");
        assert_eq!(route(&["apply"]), "POST /api/v1/server/update/apply");
        assert_eq!(route(&["settings"]), "GET /api/v1/server/update/settings");
        assert_eq!(
            route(&["settings", "set", "--window", "04:00"]),
            "PATCH /api/v1/server/update/settings"
        );
        let (_, _, body) = sent(&parse(&["apply", "--version", "0.2.5", "--no-wait"]));
        assert_eq!(body, Some(json!({"version": "0.2.5"})));
        let (_, _, body) = sent(&parse(&[
            "settings",
            "set",
            "--auto-install",
            "on",
            "--check-every-hours",
            "12",
        ]));
        assert_eq!(
            body,
            Some(json!({"auto_install": true, "check_every_hours": 12}))
        );
        let (_, _, body) = sent(&parse(&["settings", "set", "--check", "off"]));
        assert_eq!(body, Some(json!({"check": false})));
        let set = parse(&["settings", "set", "--check", "no"]);
        assert!(matches!(
            set,
            UpdateCommand::Settings {
                command: Some(SettingsCommand::Set {
                    check: Some(false),
                    ..
                })
            }
        ));
        assert!(
            Cli::try_parse_from(["update", "settings", "set", "--check-every-hours", "25"])
                .is_err()
        );
        assert!(
            Cli::try_parse_from(["update", "settings", "set", "--check-every-hours", "0"]).is_err()
        );
    }

    #[test]
    fn the_status_reads_as_lines() {
        let view = json!({
            "current": "0.2.4",
            "latest": {"version": "0.2.5", "notes_url": "https://example.com/notes"},
            "available": true, "installable": true, "blocked": null,
            "checked_at": "2026-12-16T20:00:00Z", "check_error": null, "source": "GitHub Releases",
            "run": {"phase": "downloading", "from": "0.2.4", "to": "0.2.5", "progress": 45, "detail": "", "outcome": null},
            "settings": {"check": true, "check_every_hours": 6, "auto_install": false, "window": "03:00"}
        });
        let text = status_summary(&view);
        assert!(text.contains("version      0.2.4\n"), "{text}");
        assert!(
            text.contains("latest       0.2.5 (ready to install: `omzero server update apply`)"),
            "{text}"
        );
        assert!(
            text.contains("notes        https://example.com/notes"),
            "{text}"
        );
        assert!(
            text.contains("update       0.2.4 → 0.2.5: downloading (45%)"),
            "{text}"
        );
        assert!(
            text.ends_with(
                "settings     checks every 6 h; installs when an admin says; window 03:00"
            ),
            "{text}"
        );
        let fresh = json!({"current": "0.2.4", "latest": null, "checked_at": null, "source": "file:///srv/rel",
            "settings": {"check": false, "auto_install": true, "window": "04:30"}});
        let text = status_summary(&fresh);
        assert!(text.contains("latest       not checked yet"), "{text}");
        assert!(text.contains("checked      never"), "{text}");
        assert!(
            text.contains("automatic checks off; installs on its own; window 04:30"),
            "{text}"
        );
        let manual = json!({"current": "0.2.4", "latest": {"version": "1.0.0"}, "available": true,
            "installable": false, "blocked": "1.0.0 is a new major version", "settings": {}});
        let text = status_summary(&manual);
        assert!(text.contains("1.0.0 (needs the installer)"), "{text}");
        assert!(
            text.contains("why          1.0.0 is a new major version"),
            "{text}"
        );
        assert_eq!(
            settings_line(
                &json!({"check": true, "check_every_hours": 12, "auto_install": true, "window": "02:00"})
            ),
            "checks every 12 h; installs on its own; window 02:00"
        );
    }

    #[test]
    fn a_followed_update_ends_with_its_outcome_for_its_version() {
        let view = |to: &str, outcome: Value| json!({"run": {"from": "0.2.4", "to": to, "phase": "finished", "outcome": outcome, "detail": "why"}});
        assert_eq!(ended(&view("0.2.5", json!("done")), "0.2.5"), Some(true));
        assert_eq!(
            ended(&view("0.2.5", json!("rolled_back")), "0.2.5"),
            Some(false)
        );
        assert_eq!(ended(&view("0.2.5", json!("failed")), "0.2.5"), Some(false));
        assert_eq!(ended(&view("0.2.5", Value::Null), "0.2.5"), None);
        assert_eq!(
            ended(&view("0.2.3", json!("done")), "0.2.5"),
            None,
            "an older update is not this one"
        );
        assert_eq!(ended(&json!({"run": null}), "0.2.5"), None);
        assert_eq!(
            run_line(
                &json!({"from": "0.2.4", "to": "0.2.5", "phase": "finished", "outcome": "rolled_back", "detail": "no answer"})
            ),
            "0.2.4 → 0.2.5: rolled back: no answer"
        );
        assert_eq!(
            run_line(
                &json!({"from": "0.2.4", "to": "0.2.5", "phase": "health_check", "detail": ""})
            ),
            "0.2.4 → 0.2.5: health check"
        );
        assert_eq!(
            run_line(
                &json!({"from": "0.2.4", "to": "0.2.5", "phase": "downloading", "progress": 7, "detail": "downloading 0.2.5"})
            ),
            "0.2.4 → 0.2.5: downloading 0.2.5 (7%)"
        );
        assert_eq!(
            run_line(
                &json!({"from": "0.2.4", "to": "0.2.5", "phase": "finished", "outcome": "done", "detail": ""})
            ),
            "0.2.4 → 0.2.5: done"
        );
    }

    #[test]
    fn only_a_cli_of_its_own_replaces_itself_and_an_older_one_hears_about_it() {
        assert!(
            self_update_refusal(Path::new(
                "/usr/local/lib/omegastar-zero/versions/0.2.4+aaaaaaaa/omzero"
            ))
            .is_some()
        );
        assert!(
            self_update_refusal(Path::new("/home/me/.cache/omegastar-zero/bin/0.2.4/omzero"))
                .unwrap()
                .contains("npx omegastar-zero@latest")
        );
        assert_eq!(
            self_update_refusal(Path::new("/home/me/.local/bin/omzero")),
            None
        );
        let mine = Path::new("/home/me/.local/bin/omzero");
        let hint = older_hint(mine, "0.2.4", "0.2.5").unwrap();
        assert!(hint.starts_with("note: the server runs 0.2.5 and this omzero is 0.2.4; update it with `omzero self-update`"), "{hint}");
        assert_eq!(older_hint(mine, "0.2.5", "0.2.5"), None);
        assert_eq!(older_hint(mine, "0.2.6", "0.2.5"), None);
        assert_eq!(older_hint(mine, "0.2.4", "garbage"), None);
        let servers = Path::new("/usr/local/lib/omegastar-zero/versions/0.2.4+aaaaaaaa/omzero");
        assert_eq!(
            older_hint(servers, "0.2.4", "0.2.5"),
            None,
            "the server's own omzero follows the server"
        );
        let npx = Path::new("/root/.cache/omegastar-zero/bin/0.2.4/omzero");
        assert!(
            older_hint(npx, "0.2.4", "0.2.5")
                .unwrap()
                .ends_with("update it with `npx omegastar-zero@latest`")
        );
    }
}
