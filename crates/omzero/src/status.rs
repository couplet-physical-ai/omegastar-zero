//! `omzero status`: the daemon and setup state of the server on this machine.

use std::collections::BTreeMap;
use std::process::Command;

use anyhow::{Context, Result};
use omz_setup::client::{fetch_state, health, pinned_client};
use omz_setup::pairing;
use omz_setup::state::Status;
use omz_setup::tls::fingerprint;

use crate::install::{View, follow, require_root};
use crate::pair::config;

/// Why `omzero status` fails on a machine without the server, and what to use there instead.
const NOT_HERE: &str = "no Omegastar Zero server is installed on this machine. Run `sudo omzero status` on the server, \
or `omzero setup status` here for a server you paired with";

#[derive(Debug, clap::Args)]
pub(crate) struct Args {
    /// Follow the setup progress until it is done
    #[arg(long)]
    watch: bool,
    /// With --watch, print plain lines instead of the full-screen view
    #[arg(long)]
    plain: bool,
}

#[cfg_attr(test, mutants::skip)]
fn service_state() -> String {
    Command::new("systemctl")
        .args(["is-active", "omegastar-zero.service"])
        .output()
        .map_or_else(
            |error| format!("unknown ({error})"),
            |out| String::from_utf8_lossy(&out.stdout).trim().to_owned(),
        )
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(args: Args) -> Result<()> {
    let config = config()?;
    if args.watch {
        require_root()?;
        let view = if args.plain {
            View::Plain
        } else {
            View::Screen
        };
        return follow(&config, view).await;
    }
    println!("service:  {}", service_state());
    let code = pairing::load(&config.data_dir).ok();
    let pinned = match &code {
        Some(code) => code.f.clone(),
        None => fingerprint(&config).context(NOT_HERE)?,
    };
    let base = format!("https://127.0.0.1:{}", config.listen.port());
    let client = pinned_client(&pinned)?;
    let health = health(&client, &base).await?;
    println!(
        "server:   {base} (version {}, fingerprint {pinned})",
        health.version
    );
    println!("mode:     {}", health.mode);
    if let Some(line) = services_line(&health.services) {
        println!("{line}");
    }
    if health.mode != "setup" {
        return Ok(());
    }
    let state = fetch_state(&client, &base, code.as_ref().map(|code| code.t.as_str())).await?;
    if let Some(code) = state.pairing_code.as_deref() {
        println!("pairing:  {code}");
    }
    if let Some(needs) = state.needs {
        println!("needs:    {needs:?}");
    }
    for step in &state.steps {
        let word = match step.status {
            Status::Pending => "pending",
            Status::Running => "running",
            Status::Done => "done",
            Status::Failed => "failed",
        };
        println!(
            "  {word:<8} {:<26} {:>3}%  {}",
            step.label, step.progress, step.detail
        );
    }
    Ok(())
}

/// `services: keycloak up, zulip starting`, or nothing during setup.
fn services_line(services: &BTreeMap<String, String>) -> Option<String> {
    if services.is_empty() {
        return None;
    }
    let states: Vec<String> = services
        .iter()
        .map(|(name, state)| format!("{name} {state}"))
        .collect();
    Some(format!("services: {}", states.join(", ")))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::services_line;

    #[test]
    fn services_print_on_one_line() {
        assert_eq!(services_line(&BTreeMap::new()), None);
        let services = BTreeMap::from([
            ("zulip".to_owned(), "starting".to_owned()),
            ("keycloak".to_owned(), "up".to_owned()),
        ]);
        assert_eq!(
            services_line(&services).as_deref(),
            Some("services: keycloak up, zulip starting")
        );
    }
}
