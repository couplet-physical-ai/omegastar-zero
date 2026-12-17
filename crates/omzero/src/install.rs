//! `omzero install`: puts the server on this Ubuntu machine and follows the setup progress.

use std::collections::HashMap;
use std::env::{self, consts::ARCH};
use std::fs;
use std::io::{self, BufRead, IsTerminal, Write};
use std::net::IpAddr;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use omz_core::Config;
use omz_setup::client::{fetch_state, health, pinned_client};
use omz_setup::pairing::{self, PairingCode};
use omz_setup::serverfile;
use omz_setup::state::{Need, SetupState, Status, StepId};
use omz_setup::tls::fingerprint;
use tokio::time::{sleep, timeout};

const BIN: &str = "/usr/local/bin/omzero";
/// The full-screen progress view; the release archive has it next to `omzero`.
const TUI: &str = "/usr/local/bin/omzero-tui";
const TUI_NAME: &str = "omzero-tui";
const ETC: &str = "/etc/omegastar-zero";
const UNIT_FILE: &str = "/etc/systemd/system/omegastar-zero.service";
const UNIT: &str = "omegastar-zero.service";
/// How long a fresh install waits for the pairing code: the first start may install K3s and download images.
const FIRST_START: Duration = Duration::from_mins(15);
/// How often the wait for the pairing code says it is still waiting.
const PROGRESS_EVERY: Duration = Duration::from_secs(30);
/// Where the web app from the release archive goes; the archive has it in `web/` next to the binary.
const WEB: &str = "/usr/local/share/omegastar-zero/web";

#[derive(Debug, clap::Args)]
pub(crate) struct Args {
    /// Public IP address clients reach this server at; skips looking it up
    #[arg(long)]
    public_ip: Option<IpAddr>,
    /// HTTPS port of the server [default: 7443]
    #[arg(long)]
    port: Option<u16>,
    /// Install without asking for confirmation
    #[arg(long)]
    yes: bool,
    /// Follow the progress of the server on this machine without installing anything
    #[arg(long)]
    watch: bool,
    /// Print progress as plain lines instead of the full-screen view
    #[arg(long)]
    plain: bool,
    /// The K3s credentials file [default: /etc/rancher/k3s/k3s.yaml]
    #[arg(long)]
    k3s_config: Option<PathBuf>,
    /// The K3s namespace of the services [default: omz]
    #[arg(long)]
    namespace: Option<String>,
}

impl Args {
    /// The daemon's environment file: the public IP and the K3s settings given.
    fn env_file(&self) -> Option<String> {
        let mut lines: Vec<String> = self
            .public_ip
            .iter()
            .map(|ip| format!("OMZ_PUBLIC_IP={ip}"))
            .collect();
        lines.extend(
            self.k3s_config
                .iter()
                .map(|path| format!("OMZ_K3S_CONFIG={}", path.display())),
        );
        lines.extend(
            self.namespace
                .iter()
                .map(|ns| format!("OMZ_NAMESPACE={ns}")),
        );
        (!lines.is_empty()).then(|| format!("{}\n", lines.join("\n")))
    }
}

/// How progress is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum View {
    /// The full-screen `omzero-tui` when this is a terminal and it is installed, else plain lines.
    Screen,
    Plain,
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(args: Args) -> Result<()> {
    require_root()?;
    let config_path = PathBuf::from(ETC).join("server.toml");
    let upgrade = !args.watch && set_up_before(&config_path);
    if !args.watch {
        check_platform(
            &fs::read_to_string("/etc/os-release").unwrap_or_default(),
            ARCH,
        )?;
        confirm(&args)?;
        install(&args, &config_path)?;
    }
    let config = Config::load(&config_path).context("reading the server config")?;
    if upgrade {
        println!("{UPGRADED}");
        return Ok(());
    }
    let view = if args.plain {
        View::Plain
    } else {
        View::Screen
    };
    follow(&config, view).await
}

/// What an upgrade ends with: the server was set up before, so there is no pairing code to wait for.
const UPGRADED: &str = "The server was set up before and now runs the new version. It brings its services up to date \
in the background, which can take a while the first time: follow it with `sudo omzero status` and \
`sudo omzero server runtime show`.";

/// Whether the server at `config_path` was set up before: setup saved its database there.
fn set_up_before(config_path: &Path) -> bool {
    Config::load_with(config_path, |_| None).is_ok_and(|config| config.database_url.is_some())
}

#[cfg_attr(test, mutants::skip)]
pub(crate) fn require_root() -> Result<()> {
    let uid = fs::metadata("/proc/self").map_or(u32::MAX, |meta| meta.uid());
    if uid == 0 {
        Ok(())
    } else {
        bail!("the installer needs root: run it again with sudo")
    }
}

/// Accepts Ubuntu 24.04 on `x86_64` only, which the bundled chat server needs.
pub(crate) fn check_platform(os_release: &str, arch: &str) -> Result<()> {
    let field = |key: &str| {
        os_release
            .lines()
            .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
            .map_or_default(|value| value.trim_matches('"').to_owned())
    };
    if field("ID") == "ubuntu" && field("VERSION_ID") == "24.04" && arch == "x86_64" {
        return Ok(());
    }
    let name = Some(field("PRETTY_NAME"))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "an unknown system".to_owned());
    bail!(
        "omzero install supports Ubuntu 24.04 on x86_64 only; this machine runs {name} on {arch}. \
         Create an Ubuntu 24.04 x86_64 server and run the installer there."
    )
}

#[cfg_attr(test, mutants::skip)]
fn confirm(args: &Args) -> Result<()> {
    if args.yes {
        return Ok(());
    }
    if !io::stdin().is_terminal() {
        bail!("pass --yes to install without a prompt");
    }
    print!(
        "This installs K3s when it is missing and the omegastar-zero service on this machine, and starts them. Continue? [y/N] "
    );
    io::stdout().flush()?;
    let mut answer = String::new();
    io::stdin().lock().read_line(&mut answer)?;
    if matches!(answer.trim(), "y" | "Y" | "yes") {
        Ok(())
    } else {
        bail!("cancelled")
    }
}

/// Runs `program` with a time limit, failing on a non-zero exit.
#[cfg_attr(test, mutants::skip)]
fn sh(program: &str, args: &[&str], seconds: u32) -> Result<()> {
    let status = Command::new("timeout")
        .args(["--kill-after=10", &seconds.to_string(), program])
        .args(args)
        .env("DEBIAN_FRONTEND", "noninteractive")
        .stdin(Stdio::null())
        .status()
        .with_context(|| format!("running {program}"))?;
    if status.success() {
        Ok(())
    } else {
        bail!("`{program} {}` failed ({status})", args.join(" "))
    }
}

/// Runs `program` like [`sh`] but keeps its output to itself: answers its standard output on success, and puts
/// what it printed in the error when it fails.
#[cfg_attr(test, mutants::skip)]
fn sh_quiet(program: &str, args: &[&str], seconds: u32) -> Result<String> {
    let out = Command::new("timeout")
        .args(["--kill-after=10", &seconds.to_string(), program])
        .args(args)
        .env("DEBIAN_FRONTEND", "noninteractive")
        .stdin(Stdio::null())
        .output()
        .with_context(|| format!("running {program}"))?;
    quiet_result(program, &out)
}

fn quiet_result(program: &str, out: &Output) -> Result<String> {
    let stdout = String::from_utf8_lossy(&out.stdout);
    if out.status.success() {
        return Ok(stdout.into_owned());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let printed = [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    bail!("`{program}` failed ({}): {printed}", out.status)
}

#[cfg_attr(test, mutants::skip)]
fn has_k3s() -> bool {
    Command::new("k3s")
        .arg("--version")
        .output()
        .is_ok_and(|out| out.status.success())
}

#[cfg_attr(test, mutants::skip)]
fn step(text: &str) {
    println!("==> {text}");
}

#[cfg_attr(test, mutants::skip)]
fn install(args: &Args, config_path: &Path) -> Result<()> {
    install_k3s()?;
    install_daemon(args, config_path)
}

/// The services run on K3s: installs it with its own script when this machine has none.
/// K3s reads the drop-in that turns off its Traefik and service load balancer first;
/// a K3s that ran before restarts once to drop them.
#[cfg_attr(test, mutants::skip)]
fn install_k3s() -> Result<()> {
    let drop_in = Path::new(K3S_DROP_IN);
    if let Some(dir) = drop_in.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let changed = write_if_changed(drop_in, K3S_DISABLE, 0o644)?;
    if has_k3s() {
        step("K3s is installed");
        if changed {
            step(
                "Restarting K3s without Traefik and its load balancer, which hold ports 80 and 443",
            );
            sh("systemctl", &["restart", "k3s"], 300).context("restarting K3s")?;
        }
        let tries = if changed { "60" } else { "1" };
        let released = sh_quiet("sh", &["-c", TRAEFIK_RELEASE, "sh", tries], 300)
            .context("removing Traefik's service")?;
        if !released.trim().is_empty() {
            step("Released Traefik's leftover service");
        }
        return Ok(());
    }
    step("Installing K3s");
    sh("sh", &["-c", K3S_INSTALL], 1800).context("installing K3s")?;
    sh("k3s", &["--version"], 60).context("K3s must be installed on this machine")
}

#[cfg_attr(test, mutants::skip)]
fn install_daemon(args: &Args, config_path: &Path) -> Result<()> {
    step("Installing the omzero binary");
    let current = env::current_exe().context("finding this executable")?;
    let mut changed = install_file(&current, Path::new(BIN))?;
    let tui = current.with_file_name(TUI_NAME);
    if tui.is_file() {
        install_file(&tui, Path::new(TUI))?;
    }
    let web = env::current_exe()
        .context("finding this executable")?
        .with_file_name("web");
    let web_dir = install_web(&web, Path::new(WEB))?.then_some(Path::new(WEB));
    for dir in [ETC, "/var/lib/omegastar-zero"] {
        fs::create_dir_all(dir).with_context(|| format!("creating {dir}"))?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    let before = fs::read_to_string(config_path).unwrap_or_default();
    serverfile::init(config_path, args.port, web_dir).context("writing server.toml")?;
    changed |= before != fs::read_to_string(config_path).unwrap_or_default();
    if let Some(env) = args.env_file() {
        changed |= write_if_changed(&PathBuf::from(ETC).join("env"), &env, 0o600)?;
    }
    changed |= write_if_changed(Path::new(UNIT_FILE), &unit(config_path), 0o644)?;
    step("Starting the omegastar-zero service");
    sh("systemctl", &["daemon-reload"], 120)?;
    sh("systemctl", &["enable", UNIT], 120)?;
    if !changed {
        return sh("systemctl", &["start", UNIT], 120);
    }
    let stale = pairing::path(&Config::load(config_path)?.data_dir);
    if let Err(error) = fs::remove_file(&stale)
        && error.kind() != io::ErrorKind::NotFound
    {
        return Err(error).with_context(|| format!("removing {}", stale.display()));
    }
    sh("systemctl", &["restart", UNIT], 120)
}

/// Copies the executable `source` to `target` (mode 0755) unless it is already there; true when it was different.
fn install_file(source: &Path, target: &Path) -> Result<bool> {
    let bytes = fs::read(source).with_context(|| format!("reading {}", source.display()))?;
    if fs::read(target).is_ok_and(|installed| installed == bytes) {
        return Ok(false);
    }
    let partial = target.with_extension("new");
    fs::write(&partial, &bytes).with_context(|| format!("writing {}", partial.display()))?;
    fs::set_permissions(&partial, fs::Permissions::from_mode(0o755))?;
    fs::rename(&partial, target).with_context(|| format!("installing {}", target.display()))?;
    Ok(true)
}

/// The progress view: next to this executable, else where `omzero install` puts it.
fn tui_path(exe: Option<&Path>, installed: &Path) -> Option<PathBuf> {
    exe.map(|exe| exe.with_file_name(TUI_NAME))
        .into_iter()
        .chain([installed.to_owned()])
        .find(|path| path.is_file())
}

/// Shows the full-screen view until the person quits or setup is done; false when it is missing or failed.
#[cfg_attr(test, mutants::skip)]
fn screen(code: &PairingCode, base: &str) -> bool {
    if !io::stdout().is_terminal() || !io::stdin().is_terminal() {
        return false;
    }
    let exe = env::current_exe().ok();
    let Some(tui) = tui_path(exe.as_deref(), Path::new(TUI)) else {
        return false;
    };
    let status = Command::new(&tui)
        .env("OMZ_TUI_URL", base)
        .env("OMZ_TUI_FINGERPRINT", &code.f)
        .env("OMZ_TUI_SETUP_TOKEN", &code.t)
        .status();
    match status {
        Ok(status) if status.success() => true,
        Ok(status) => {
            println!("The progress screen stopped ({status}); following with plain lines.");
            false
        }
        Err(error) => {
            println!(
                "Could not start {}: {error}; following with plain lines.",
                tui.display()
            );
            false
        }
    }
}

/// Replaces `target` with a copy of the directory `source`; false, touching nothing, when there is no `source`.
fn install_web(source: &Path, target: &Path) -> Result<bool> {
    if !source.is_dir() {
        return Ok(false);
    }
    let partial = target.with_extension("new");
    remove_dir(&partial)?;
    copy_tree(source, &partial)?;
    remove_dir(target)?;
    fs::rename(&partial, target).with_context(|| format!("installing {}", target.display()))?;
    Ok(true)
}

fn remove_dir(dir: &Path) -> Result<()> {
    match fs::remove_dir_all(dir) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            Err(error).with_context(|| format!("removing {}", dir.display()))
        }
        Ok(()) | Err(_) => Ok(()),
    }
}

fn copy_tree(source: &Path, target: &Path) -> Result<()> {
    fs::create_dir_all(target).with_context(|| format!("creating {}", target.display()))?;
    fs::set_permissions(target, fs::Permissions::from_mode(0o755))?;
    for entry in fs::read_dir(source).with_context(|| format!("reading {}", source.display()))? {
        let entry = entry?;
        let to = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to)
                .with_context(|| format!("copying {}", entry.path().display()))?;
        }
    }
    Ok(())
}

fn write_if_changed(path: &Path, contents: &str, mode: u32) -> Result<bool> {
    if fs::read_to_string(path).is_ok_and(|old| old == contents) {
        return Ok(false);
    }
    fs::write(path, contents).with_context(|| format!("writing {}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(true)
}

/// K3s's own installer, which starts it as the `k3s` service.
const K3S_INSTALL: &str = "curl -sfL https://get.k3s.io | sh -";

/// Traefik's service keeps the load balancer's finalizer once the load balancer is off, so its removal never ends
/// and K3s retries the uninstall for good. Releases it once the removal has started, checking `$1` times 2 seconds apart.
const TRAEFIK_RELEASE: &str = r#"for _ in $(seq "$1"); do
  k3s kubectl get --raw=/readyz >/dev/null 2>&1 || { sleep 2; continue; }
  k3s kubectl -n kube-system get service traefik >/dev/null 2>&1 || exit 0
  if [ -n "$(k3s kubectl -n kube-system get service traefik -o jsonpath='{.metadata.deletionTimestamp}')" ]; then
    exec k3s kubectl -n kube-system patch service traefik --type=merge -p '{"metadata":{"finalizers":null}}'
  fi
  sleep 2
done"#;

/// The K3s configuration drop-in the installer writes.
const K3S_DROP_IN: &str = "/etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml";

/// K3s's bundled Traefik answers ports 80 and 443 through its service load balancer, ahead of the server's own
/// listener, so the domain and Let's Encrypt never reach the server. The services use neither.
const K3S_DISABLE: &str = "# Written by the omegastar-zero installer: the server answers ports 80 and 443 on this node.\n\
disable:\n  - traefik\n  - servicelb\n";

pub(crate) fn unit(config_path: &Path) -> String {
    format!(
        "[Unit]\n\
         Description=Omegastar Zero server\n\
         Wants=network-online.target\n\
         After=network-online.target k3s.service\n\
         \n\
         [Service]\n\
         EnvironmentFile=-{ETC}/env\n\
         ExecStart={BIN} serve --config {}\n\
         Restart=always\n\
         RestartSec=2\n\
         KillMode=process\n\
         LimitNOFILE=65536\n\
         \n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        config_path.display()
    )
}

/// Whether the server on this machine answers in ready mode, judged by its own certificate.
#[cfg_attr(test, mutants::skip)]
async fn is_ready(config: &Config) -> bool {
    let base = format!("https://127.0.0.1:{}", config.listen.port());
    let Ok(pinned) = fingerprint(config) else {
        return false;
    };
    let Ok(client) = pinned_client(&pinned) else {
        return false;
    };
    health(&client, &base)
        .await
        .is_ok_and(|health| health.mode == "ready")
}

/// The pairing code once the server wrote it; `None` when setup is already complete.
/// Says every [`PROGRESS_EVERY`] that it is still waiting.
async fn wait_for_code(config: &Config, limit: Duration) -> Result<Option<PairingCode>> {
    let started = Instant::now();
    let mut said = Duration::ZERO;
    let found = timeout(limit, async {
        loop {
            if let Ok(code) = pairing::load(&config.data_dir) {
                return Some(code);
            }
            if is_ready(config).await {
                return None;
            }
            let waited = started.elapsed();
            if waited >= said + PROGRESS_EVERY {
                said = waited;
                println!("{}", still_starting(waited));
            }
            sleep(Duration::from_millis(500)).await;
        }
    })
    .await;
    match found {
        Ok(code) => Ok(code),
        Err(elapsed) => Err(anyhow::Error::new(elapsed).context(format!(
            "the server wrote no pairing code in {}; see `journalctl -u omegastar-zero`",
            minutes(limit)
        ))),
    }
}

fn still_starting(waited: Duration) -> String {
    format!(
        "Waiting for the server to start ({} so far). The first start downloads the service images.",
        minutes(waited)
    )
}

/// `4m 05s`.
fn minutes(time: Duration) -> String {
    let secs = time.as_secs();
    format!("{}m {:02}s", secs / 60, secs % 60)
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn follow(config: &Config, view: View) -> Result<()> {
    let Some(code) = wait_for_code(config, FIRST_START).await? else {
        println!("Setup is complete. Sign in with the app.");
        return Ok(());
    };
    let base = format!("https://127.0.0.1:{}", code.p);
    if view == View::Screen && screen(&code, &base) {
        return Ok(());
    }
    let client = pinned_client(&code.f)?;
    println!();
    println!("Pairing code: {}", code.encode());
    println!("In a browser:  {}", code.install_url());
    println!();
    let mut printer = Printer::default();
    loop {
        match fetch_state(&client, &base, None).await {
            Ok(state) => {
                for line in printer.lines(&state) {
                    println!("{line}");
                }
                if state.done {
                    println!("Setup is complete. Sign in with the app.");
                    return Ok(());
                }
            }
            Err(error) => {
                if let Some(line) = printer.waiting(&format!("{error:#}")) {
                    println!("{line}");
                }
            }
        }
        sleep(Duration::from_secs(1)).await;
    }
}

/// Turns successive progress objects into lines: one per status change, and every 10 % of a running step.
#[derive(Debug, Default)]
pub(crate) struct Printer {
    seen: HashMap<StepId, (Status, u8)>,
    needs: Option<Need>,
    error: Option<String>,
}

impl Printer {
    pub(crate) fn lines(&mut self, state: &SetupState) -> Vec<String> {
        self.error = None;
        let mut lines = Vec::new();
        for step in &state.steps {
            let bucket = if step.status == Status::Running {
                step.progress / 10
            } else {
                0
            };
            if step.status == Status::Pending
                || self.seen.insert(step.id, (step.status, bucket)) == Some((step.status, bucket))
            {
                continue;
            }
            let word = match step.status {
                Status::Pending => "pending",
                Status::Running => "running",
                Status::Done => "done",
                Status::Failed => "failed",
            };
            let mut line = format!("[{word}] {}", step.label);
            if step.status == Status::Running && step.progress > 0 {
                line = format!("{line} {}%", step.progress);
            }
            if !step.detail.is_empty() {
                line = format!("{line}: {}", step.detail);
            }
            lines.push(line);
        }
        if self.needs != state.needs {
            self.needs = state.needs;
            lines.extend(state.needs.map(waiting_for));
        }
        lines
    }

    /// A line for a failed request, once per distinct message.
    pub(crate) fn waiting(&mut self, error: &str) -> Option<String> {
        if self.error.as_deref() == Some(error) {
            return None;
        }
        self.error = Some(error.to_owned());
        Some(format!("Waiting for the server: {error}"))
    }
}

fn waiting_for(need: Need) -> String {
    let what = match need {
        Need::Database => "the PostgreSQL connection string",
        Need::Domain => "a domain, or the choice to skip it",
        Need::Sso => "Google sign-in settings, or the choice to skip them",
        Need::Admin => "the first admin account",
    };
    format!("Waiting for {what}: continue in the app with the pairing code above.")
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use omz_setup::state::{SetupState, Status, Step, StepId};

    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::ExitStatusExt;
    use std::process::{ExitStatus, Output};
    use std::time::Duration;

    use omz_core::Config;
    use omz_setup::pairing::{self, PairingCode};

    use clap::Parser;

    use super::{
        Args, FIRST_START, Printer, UPGRADED, check_platform, install_file, install_web, minutes,
        quiet_result, remove_dir, set_up_before, still_starting, tui_path, unit, wait_for_code,
        write_if_changed,
    };

    #[derive(Debug, Parser)]
    struct Cli {
        #[command(flatten)]
        args: Args,
    }

    fn parse(line: &[&str]) -> Result<Args, clap::Error> {
        Cli::try_parse_from([&["install"], line].concat()).map(|cli| cli.args)
    }

    #[test]
    fn quiet_commands_show_their_output_only_when_they_fail() {
        let out = |code: i32, stdout: &str, stderr: &str| Output {
            status: ExitStatus::from_raw(code << 8),
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
        };
        assert_eq!(
            quiet_result("sh", &out(0, "service/traefik patched\n", "")).unwrap(),
            "service/traefik patched\n"
        );
        assert_eq!(quiet_result("sh", &out(0, "", "")).unwrap(), "");
        let error = quiet_result("sh", &out(1, "", "Error from server (Forbidden)\n"))
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("`sh` failed") && error.ends_with(": Error from server (Forbidden)"),
            "{error}"
        );
    }

    #[test]
    fn the_environment_file_carries_the_public_ip_and_the_k3s_settings() {
        assert_eq!(parse(&[]).unwrap().env_file(), None);
        assert_eq!(
            parse(&["--public-ip", "203.0.113.7"])
                .unwrap()
                .env_file()
                .as_deref(),
            Some("OMZ_PUBLIC_IP=203.0.113.7\n")
        );
        let all = parse(&[
            "--public-ip",
            "203.0.113.7",
            "--k3s-config",
            "/srv/k3s.yaml",
            "--namespace",
            "team",
        ])
        .unwrap();
        assert_eq!(
            all.env_file().as_deref(),
            Some("OMZ_PUBLIC_IP=203.0.113.7\nOMZ_K3S_CONFIG=/srv/k3s.yaml\nOMZ_NAMESPACE=team\n")
        );
        assert_eq!(
            parse(&["--namespace", "team"])
                .unwrap()
                .env_file()
                .as_deref(),
            Some("OMZ_NAMESPACE=team\n")
        );
        assert!(parse(&["--runtime", "k3s"]).is_err());
    }

    #[test]
    fn removing_a_missing_dir_is_fine_but_other_failures_are_not() {
        let dir = tempfile::tempdir().unwrap();
        assert!(remove_dir(&dir.path().join("missing")).is_ok());
        let file = dir.path().join("file");
        fs::write(&file, "x").unwrap();
        assert!(remove_dir(&file.join("below")).is_err());
    }

    #[test]
    fn the_web_app_is_replaced_as_a_whole() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("web");
        let target = dir.path().join("share/web");
        assert!(!install_web(&source, &target).unwrap());
        assert!(!target.exists());
        fs::create_dir_all(source.join("assets")).unwrap();
        fs::write(source.join("index.html"), "v1").unwrap();
        fs::write(source.join("assets/app.js"), "js").unwrap();
        fs::create_dir_all(target.join("old")).unwrap();
        fs::write(target.join("old/stale.js"), "x").unwrap();
        assert!(install_web(&source, &target).unwrap());
        assert_eq!(fs::read_to_string(target.join("index.html")).unwrap(), "v1");
        assert_eq!(
            fs::read_to_string(target.join("assets/app.js")).unwrap(),
            "js"
        );
        assert!(!target.join("old").exists());
        assert!(!dir.path().join("share/web.new").exists());
        let mode = fs::metadata(target.join("assets"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o755);
        fs::write(source.join("index.html"), "v2").unwrap();
        assert!(install_web(&source, &target).unwrap());
        assert_eq!(fs::read_to_string(target.join("index.html")).unwrap(), "v2");
    }

    #[test]
    fn files_are_written_only_when_they_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("env");
        assert!(write_if_changed(&path, "A=1\n", 0o600).unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), "A=1\n");
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert!(!write_if_changed(&path, "A=1\n", 0o600).unwrap());
        assert!(write_if_changed(&path, "A=2\n", 0o644).unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), "A=2\n");
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644);
    }

    #[test]
    fn executables_are_copied_only_when_they_differ() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("omzero-tui");
        let target = dir.path().join("bin/omzero-tui");
        fs::create_dir_all(dir.path().join("bin")).unwrap();
        fs::write(&source, "v1").unwrap();
        assert!(install_file(&source, &target).unwrap());
        assert_eq!(fs::read_to_string(&target).unwrap(), "v1");
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755);
        assert!(!dir.path().join("bin/omzero-tui.new").exists());
        assert!(!install_file(&source, &target).unwrap());
        fs::write(&source, "v2").unwrap();
        assert!(install_file(&source, &target).unwrap());
        assert_eq!(fs::read_to_string(&target).unwrap(), "v2");
        assert!(install_file(&dir.path().join("missing"), &target).is_err());
    }

    #[test]
    fn the_progress_view_is_found_beside_the_executable_first() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("release/omzero");
        let installed = dir.path().join("bin/omzero-tui");
        fs::create_dir_all(dir.path().join("release")).unwrap();
        fs::create_dir_all(dir.path().join("bin")).unwrap();
        assert_eq!(tui_path(Some(&exe), &installed), None);
        fs::write(&installed, "x").unwrap();
        assert_eq!(tui_path(Some(&exe), &installed), Some(installed.clone()));
        assert_eq!(tui_path(None, &installed), Some(installed.clone()));
        fs::write(dir.path().join("release/omzero-tui"), "x").unwrap();
        assert_eq!(
            tui_path(Some(&exe), &installed),
            Some(dir.path().join("release/omzero-tui"))
        );
    }

    #[test]
    fn an_upgrade_is_a_server_with_a_database_and_waits_for_no_code() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.toml");
        assert!(!set_up_before(&path));
        fs::write(&path, "setup_token = \"tok\"\n").unwrap();
        assert!(!set_up_before(&path));
        fs::write(
            &path,
            "database_url = \"postgres://omz:pw@db.example.com/omz\"\n",
        )
        .unwrap();
        assert!(set_up_before(&path));
        fs::write(&path, "not toml [").unwrap();
        assert!(!set_up_before(&path));
        assert!(UPGRADED.contains("omzero server runtime show"));
    }

    #[test]
    fn the_wait_for_the_first_start_is_long_and_says_how_long_so_far() {
        assert_eq!(FIRST_START.as_secs(), 900);
        assert_eq!(minutes(Duration::from_secs(245)), "4m 05s");
        assert_eq!(minutes(Duration::from_millis(900)), "0m 00s");
        assert_eq!(
            still_starting(Duration::from_secs(60)),
            "Waiting for the server to start (1m 00s so far). The first start downloads the service images."
        );
    }

    #[tokio::test]
    async fn the_pairing_code_is_awaited_for_a_limited_time() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };
        let none = wait_for_code(&config, Duration::from_millis(50)).await;
        assert_eq!(
            none.unwrap_err().to_string(),
            "the server wrote no pairing code in 0m 00s; see `journalctl -u omegastar-zero`",
            "times out"
        );
        let code = PairingCode {
            v: 1,
            h: vec!["203.0.113.7".into()],
            p: 7443,
            t: "tok".into(),
            f: "ab".into(),
        };
        fs::write(pairing::path(dir.path()), code.encode()).unwrap();
        let found = wait_for_code(&config, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(found.map(|code| code.encode()), Some(code.encode()));
    }

    #[test]
    fn only_ubuntu_24_04_on_x86_64_is_accepted() {
        let ubuntu = "PRETTY_NAME=\"Ubuntu 24.04.5 LTS\"\nID=ubuntu\nVERSION_ID=\"24.04\"\n";
        assert!(check_platform(ubuntu, "x86_64").is_ok());
        let arm = check_platform(ubuntu, "aarch64").unwrap_err().to_string();
        assert!(arm.contains("Ubuntu 24.04.5 LTS on aarch64"), "{arm}");
        let old = ubuntu.replace("24.04", "22.04");
        assert!(check_platform(&old, "x86_64").is_err());
        let debian = "ID=debian\nVERSION_ID=\"24.04\"\n";
        let message = check_platform(debian, "x86_64").unwrap_err().to_string();
        assert!(message.contains("an unknown system on x86_64"), "{message}");
    }

    #[test]
    fn the_unit_restarts_the_daemon_with_its_config() {
        let text = unit(Path::new("/etc/omegastar-zero/server.toml"));
        assert!(text.contains(
            "ExecStart=/usr/local/bin/omzero serve --config /etc/omegastar-zero/server.toml\n"
        ));
        assert!(text.contains("Restart=always\n"));
        assert!(text.contains("KillMode=process\n"));
        assert!(text.contains("EnvironmentFile=-/etc/omegastar-zero/env\n"));
        assert!(text.contains("WantedBy=multi-user.target\n"));
        assert!(text.contains("After=network-online.target k3s.service\n"));
    }

    fn state(images: (Status, u8, &str), database: Status) -> SetupState {
        let mut steps: Vec<Step> = [StepId::Images, StepId::Database].map(Step::new).to_vec();
        steps[0].status = images.0;
        steps[0].progress = images.1;
        images.2.clone_into(&mut steps[0].detail);
        steps[1].status = database;
        SetupState::from_steps(steps)
    }

    #[test]
    fn printer_reports_changes_once() {
        let mut printer = Printer::default();
        let first = printer.lines(&state(
            (Status::Running, 3, "redis 1 of 40 MB"),
            Status::Pending,
        ));
        assert_eq!(
            first,
            [
                "[running] Download service images 3%: redis 1 of 40 MB",
                "Waiting for the PostgreSQL connection string: continue in the app with the pairing code above."
            ]
        );
        assert_eq!(
            printer.lines(&state(
                (Status::Running, 7, "redis 3 of 40 MB"),
                Status::Pending
            )),
            Vec::<String>::new()
        );
        assert_eq!(
            printer.lines(&state((Status::Running, 12, "zulip"), Status::Pending)),
            ["[running] Download service images 12%: zulip"]
        );
        assert_eq!(
            printer.lines(&state((Status::Done, 100, "6 images"), Status::Running)),
            [
                "[done] Download service images: 6 images",
                "[running] Connect the database"
            ]
        );
        assert_eq!(
            printer.lines(&state((Status::Done, 100, "6 images"), Status::Failed)),
            [
                "[failed] Connect the database",
                "Waiting for the PostgreSQL connection string: continue in the app with the pairing code above."
            ]
        );
    }

    #[test]
    fn printer_repeats_no_error() {
        let mut printer = Printer::default();
        assert_eq!(
            printer.waiting("refused").as_deref(),
            Some("Waiting for the server: refused")
        );
        assert_eq!(printer.waiting("refused"), None);
        assert!(printer.waiting("timeout").is_some());
        printer.lines(&state((Status::Pending, 0, ""), Status::Pending));
        assert!(printer.waiting("timeout").is_some());
    }
}
