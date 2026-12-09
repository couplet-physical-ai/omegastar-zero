//! `omzero status`: the daemon and setup state of the server on this machine.

use std::process::Command;

use anyhow::Result;
use omz_setup::client::{fetch_state, health, pinned_client};
use omz_setup::pairing;
use omz_setup::state::Status;
use omz_setup::tls::fingerprint;

use crate::install::{View, follow, require_root};
use crate::pair::config;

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
        None => fingerprint(&config)?,
    };
    let base = format!("https://127.0.0.1:{}", config.listen.port());
    let client = pinned_client(&pinned)?;
    let health = health(&client, &base).await?;
    println!(
        "server:   {base} (version {}, fingerprint {pinned})",
        health.version
    );
    println!("mode:     {}", health.mode);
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
