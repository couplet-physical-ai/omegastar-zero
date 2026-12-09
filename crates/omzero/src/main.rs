//! `omzero`: the Omegastar Zero daemon, installer and client in one command.

mod install;
mod pair;
mod status;

use std::io::{self, IsTerminal};
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use omz_core::Config;
use omz_core::config::DEFAULT_PATH;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "omzero",
    version,
    about = "Omegastar Zero: daemon, installer and client"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Run the server daemon
    Serve {
        /// Config file. A missing file means defaults, with `OMZ_*` environment overrides
        #[arg(long, env = "OMZ_CONFIG", default_value = DEFAULT_PATH)]
        config: PathBuf,
    },
    /// Print the version
    Version,
    /// Install the server on this machine
    Install(install::Args),
    /// Print the pairing code of the server on this machine
    Pair,
    /// Show the service and setup state of the server on this machine
    Status,
    /// Bridge the server's MCP endpoint to stdio
    Mcp,
}

#[derive(Debug, thiserror::Error)]
#[error("`omzero {0}` is not yet implemented")]
struct NotImplemented(&'static str);

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with_writer(io::stderr)
        .with_ansi(io::stderr().is_terminal())
        .init();
    match run(Cli::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error:#}");
            if error.is::<NotImplemented>() {
                ExitCode::from(2)
            } else {
                ExitCode::FAILURE
            }
        }
    }
}

async fn run(cli: Cli) -> Result<()> {
    match cli.command {
        Command::Serve { config } => {
            let path = config;
            let config =
                Config::load(&path).with_context(|| format!("loading {}", path.display()))?;
            omz_server::serve(config, &path).await?;
        }
        Command::Version => println!("omzero {}", env!("CARGO_PKG_VERSION")),
        Command::Install(args) => install::run(args).await?,
        Command::Pair => pair::run()?,
        Command::Status => status::run().await?,
        Command::Mcp => return Err(NotImplemented("mcp").into()),
    }
    Ok(())
}
