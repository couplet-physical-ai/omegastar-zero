//! `omzero`: the Omegastar Zero daemon, installer and client in one command.

mod account;
mod bridge;
mod client;
mod dynamic;
mod install;
mod local;
mod modules_cmd;
mod pair;
mod render;
mod server_cmd;
mod setup_cmd;
mod status;

use std::io::{self, IsTerminal};
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use client::{ApiError, Auth, Client, UsageError};
use omz_core::Config;
use omz_core::config::DEFAULT_PATH;
use render::{Output, render};
use tracing_subscriber::EnvFilter;

/// Log filter without `RUST_LOG`. The platform certificate verifier logs every certificate it rejects,
/// which `omzero login` expects for self-signed servers and reports itself.
const DEFAULT_LOG: &str = "info,rustls_platform_verifier=off";

#[derive(Debug, Parser)]
#[command(
    name = "omzero",
    version,
    about = "Omegastar Zero: daemon, installer and client"
)]
struct Cli {
    /// Print raw JSON answers instead of tables
    #[arg(long, global = true)]
    json: bool,
    /// Call the server on this machine as local root (automatic when run as root there)
    #[arg(long, global = true)]
    local: bool,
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
    Status(status::Args),
    /// Serve MCP on stdio, forwarded to the server's /mcp; `mcp config` prints client snippets
    Mcp {
        #[command(subcommand)]
        action: Option<McpAction>,
    },
    /// Sign in with email and password and save a profile with a new personal API key,
    /// e.g. `omzero login https://203.0.113.7:7443 --email you@example.com`
    #[command(group(clap::ArgGroup::new("server").required(true).args(["target", "url"])))]
    Login {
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
        #[arg(long)]
        email: String,
        #[arg(long, env = "OMZ_PASSWORD", hide_env_values = true)]
        password: String,
        /// Profile name; the server's host by default
        #[arg(long)]
        profile: Option<String>,
    },
    /// Manage saved servers
    Profile {
        #[command(subcommand)]
        command: account::ProfileCommand,
    },
    /// Set up a new server step by step
    Setup {
        #[command(subcommand)]
        command: setup_cmd::SetupCommand,
    },
    /// The domain, certificates, Google sign-in and service hosts of a set-up server
    Server {
        #[command(subcommand)]
        command: server_cmd::ServerCommand,
    },
    /// Install, list, update, switch and remove service modules
    Modules {
        #[command(subcommand)]
        command: modules_cmd::ModulesCommand,
    },
    /// Send one request to the API, e.g. `omzero api GET /api/modules`
    Api {
        method: String,
        path: String,
        /// JSON body, or @file to read it from a file
        #[arg(long, conflicts_with_all = ["file", "field"])]
        data: Option<String>,
        /// Send a multipart form with this file: `<field>=@<path>`; repeat for more files
        #[arg(long, value_name = "FIELD=@PATH")]
        file: Vec<String>,
        /// A text field of the multipart form: `<name>=<value>`; repeat for more
        #[arg(long, value_name = "NAME=VALUE")]
        field: Vec<String>,
    },
    /// Any API operation: `omzero <tag> <op> [--<param> value]... [--data json|@file]`
    #[command(external_subcommand)]
    Dynamic(Vec<String>),
}

#[derive(Debug, Subcommand)]
enum McpAction {
    /// Print MCP client configuration snippets for the current profile
    Config,
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| DEFAULT_LOG.into()))
        .with_writer(io::stderr)
        .with_ansi(io::stderr().is_terminal())
        .init();
    let cli = Cli::parse();
    if cli.local {
        local::force();
    }
    match run(cli).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            if let Some(api) = error.downcast_ref::<ApiError>() {
                eprintln!("error: {api}");
            } else {
                eprintln!("error: {error:#}");
            }
            if error.is::<UsageError>() {
                ExitCode::from(2)
            } else {
                ExitCode::FAILURE
            }
        }
    }
}

async fn run(cli: Cli) -> Result<()> {
    let output = if cli.json {
        Output::Json
    } else {
        Output::Human
    };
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
        Command::Status(args) => status::run(args).await?,
        Command::Mcp { action: None } => bridge::run().await?,
        Command::Mcp {
            action: Some(McpAction::Config),
        } => print!("{}", bridge::config()?),
        Command::Login {
            target,
            url,
            fingerprint,
            yes,
            email,
            password,
            profile,
        } => {
            let (url, fingerprint) = account::server(
                target.or(url).unwrap_or_default(),
                fingerprint,
                if yes {
                    account::Trust::Yes
                } else {
                    account::Trust::Ask
                },
            )
            .await?;
            account::login(account::Login {
                url,
                fingerprint,
                email,
                password,
                profile,
            })
            .await?;
        }
        Command::Profile { command } => account::profile(command)?,
        Command::Setup { command } => setup_cmd::run(command, output).await?,
        Command::Api {
            method,
            path,
            data,
            file,
            field,
        } => {
            let api = dynamic::raw(&method, &path, data.as_deref(), &file, &field)?;
            let answer = Client::from_env()?.send(&api, Auth::Best).await?;
            let text = render(&answer, output);
            if !text.is_empty() {
                println!("{text}");
            }
        }
        Command::Modules { command } => modules_cmd::run(command, output).await?,
        Command::Server { command } => return server_cmd::run(command, output).await,
        Command::Dynamic(args) => dynamic::run(&args, output).await?,
    }
    Ok(())
}
