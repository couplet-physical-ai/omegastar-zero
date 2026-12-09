#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::process::ExitCode;

use omz_app::Login;

/// `--smoke <url> <fingerprint>` checks the pinned connection (and signs in when `OMZ_SMOKE_EMAIL` and
/// `OMZ_SMOKE_PASSWORD` are set) instead of opening a window.
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "the smoke check reports to the terminal"
)]
fn smoke(url: &str, fingerprint: &str) -> ExitCode {
    let email = env::var("OMZ_SMOKE_EMAIL").ok();
    let password = env::var("OMZ_SMOKE_PASSWORD").ok();
    let login = email
        .as_deref()
        .zip(password.as_deref())
        .map(|(email, password)| Login { email, password });
    match omz_app::smoke(url, fingerprint, login) {
        Ok(lines) => {
            for line in lines {
                println!("{line}");
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("smoke failed: {error}");
            ExitCode::FAILURE
        }
    }
}

// Opening a window needs a display, so no test can run this.
#[cfg_attr(test, mutants::skip)]
fn main() -> Result<ExitCode, tauri::Error> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.as_slice() {
        [flag, url, fingerprint] if flag == "--smoke" => Ok(smoke(url, fingerprint)),
        _ => omz_app::run().map(|()| ExitCode::SUCCESS),
    }
}
