//! The daemon's systemd unit and the one-shot update unit beside it.
//!
//! The daemon runs as root under its unit, so it may start the update unit itself.
//! That needs no polkit rule and no sudoers entry.
//! The update unit runs outside the daemon's process group, so it lives through the restart it asks for.
//! It can then still roll back.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::UpdateError;

/// Where unit files live.
pub const UNIT_DIR: &str = "/etc/systemd/system";
/// The installer's daemon unit.
pub const UNIT: &str = "omegastar-zero.service";

/// The unit this process runs under, from `/proc/self/cgroup` (`0::/system.slice/<unit>`).
pub fn own_unit() -> Option<String> {
    unit_of_cgroup(&fs::read_to_string("/proc/self/cgroup").ok()?)
}

/// The service unit a cgroup file names.
pub fn unit_of_cgroup(cgroup: &str) -> Option<String> {
    cgroup.lines().find_map(|line| {
        let path = line.rsplit_once(':')?.1;
        let unit = path.rsplit('/').find(|part| part.ends_with(".service"))?;
        Some(unit.to_owned())
    })
}

/// `omegastar-zero.service` → `omegastar-zero-update.service`.
pub fn update_unit(unit: &str) -> String {
    format!("{}-update.service", unit.trim_end_matches(".service"))
}

/// The update unit's file: runs `<bin> update-finish --job <job>` once.
pub fn update_unit_file(unit: &str, bin: &Path, job: &Path) -> String {
    format!(
        "# Written by omzero: switches {unit} to a downloaded release, restarts it and rolls back when it does not\n\
         # come up. The daemon starts it; nothing else does.\n\
         [Unit]\n\
         Description=Omegastar Zero server update for {unit}\n\
         \n\
         [Service]\n\
         Type=oneshot\n\
         ExecStart={} update-finish --job {}\n\
         TimeoutStartSec=20min\n",
        bin.display(),
        job.display()
    )
}

/// Writes the update unit for `unit` when it is missing or different; true when systemd must reload.
pub fn write_update_unit(unit: &str, bin: &Path, job: &Path) -> Result<bool, UpdateError> {
    let path = PathBuf::from(UNIT_DIR).join(update_unit(unit));
    let text = update_unit_file(unit, bin, job);
    if fs::read_to_string(&path).is_ok_and(|old| old == text) {
        return Ok(false);
    }
    fs::write(&path, text).map_err(UpdateError::io(&path))?;
    Ok(true)
}

/// Runs a command with a time limit, failing with what it printed.
pub fn run(program: &str, args: &[&str], seconds: u32) -> Result<String, UpdateError> {
    let command = format!("{program} {}", args.join(" "));
    let out = Command::new("timeout")
        .args(["--kill-after=10", &seconds.to_string(), program])
        .args(args)
        .output()
        .map_err(|source| UpdateError::Io {
            path: PathBuf::from(program),
            source,
        })?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if out.status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    let output = [stdout, stderr, out.status.to_string()]
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("; ");
    Err(UpdateError::Command { command, output })
}

/// Makes systemd read changed unit files.
#[cfg_attr(test, mutants::skip)]
pub fn reload() -> Result<(), UpdateError> {
    run("systemctl", &["daemon-reload"], 60).map(drop)
}

/// Starts the update unit of `unit` and returns at once.
#[cfg_attr(test, mutants::skip)]
pub fn start_update(unit: &str) -> Result<(), UpdateError> {
    run(
        "systemctl",
        &["start", "--no-block", &update_unit(unit)],
        60,
    )
    .map(drop)
}

/// What the update unit does to the daemon's unit, so tests can stand in for systemd.
pub trait Units {
    /// Restarts `unit` and waits for systemd to have started it.
    fn restart(&self, unit: &str) -> Result<(), UpdateError>;
    /// How `unit` is, in a line: its state, last exit and restarts, and its last log lines.
    fn describe(&self, unit: &str) -> String;
}

/// The real systemd.
#[derive(Debug, Clone, Copy, Default)]
pub struct Systemd;

impl Units for Systemd {
    #[cfg_attr(test, mutants::skip)]
    fn restart(&self, unit: &str) -> Result<(), UpdateError> {
        run("systemctl", &["restart", unit], 300).map(drop)
    }

    #[cfg_attr(test, mutants::skip)]
    fn describe(&self, unit: &str) -> String {
        let state = run(
            "systemctl",
            &[
                "show",
                unit,
                "--property=ActiveState,SubState,Result,ExecMainStatus,NRestarts",
            ],
            30,
        )
        .unwrap_or_else(|error| error.chain());
        let log = run(
            "journalctl",
            &[
                "--unit",
                unit,
                "--lines",
                "8",
                "--no-pager",
                "--output",
                "cat",
            ],
            30,
        )
        .unwrap_or_default();
        describe_text(&state, &log)
    }
}

/// `active/running, exit 0, restarted 2 times; last log: …`.
pub fn describe_text(show: &str, log: &str) -> String {
    let field = |key: &str| {
        show.lines()
            .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
            .unwrap_or_default()
    };
    let mut text = format!(
        "{}/{}, result {}, exit status {}, restarted {} times",
        field("ActiveState"),
        field("SubState"),
        field("Result"),
        field("ExecMainStatus"),
        field("NRestarts")
    );
    let last: Vec<&str> = log.lines().filter(|line| !line.trim().is_empty()).collect();
    if !last.is_empty() {
        text = format!("{text}; last log: {}", last.join(" | "));
    }
    text
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{describe_text, unit_of_cgroup, update_unit, update_unit_file};

    #[test]
    fn the_unit_comes_from_the_cgroup() {
        assert_eq!(
            unit_of_cgroup("0::/system.slice/omegastar-zero.service\n").as_deref(),
            Some("omegastar-zero.service")
        );
        assert_eq!(
            unit_of_cgroup("12:pids:/system.slice/omz-test.service\n1:name=systemd:/user.slice\n")
                .as_deref(),
            Some("omz-test.service")
        );
        assert_eq!(
            unit_of_cgroup("0::/user.slice/user-1000.slice/session-3.scope\n"),
            None
        );
        assert_eq!(unit_of_cgroup(""), None);
    }

    #[test]
    fn the_update_unit_runs_the_finish_step_of_the_job_once() {
        assert_eq!(
            update_unit("omegastar-zero.service"),
            "omegastar-zero-update.service"
        );
        let text = update_unit_file(
            "omegastar-zero.service",
            Path::new("/usr/local/lib/omegastar-zero/current/omzero"),
            Path::new("/var/lib/omegastar-zero/update/job.json"),
        );
        assert!(text.contains("Type=oneshot\n"));
        assert!(text.contains(
            "ExecStart=/usr/local/lib/omegastar-zero/current/omzero update-finish --job /var/lib/omegastar-zero/update/job.json\n"
        ));
        assert!(
            text.contains("Description=Omegastar Zero server update for omegastar-zero.service\n")
        );
        assert!(!text.contains("[Install]"), "nothing starts it at boot");
    }

    #[test]
    fn a_unit_is_described_in_a_line() {
        let show = "ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\nNRestarts=4\n";
        assert_eq!(
            describe_text(show, "\nerror: cannot bind\n"),
            "activating/auto-restart, result exit-code, exit status 1, restarted 4 times; last log: error: cannot bind"
        );
        assert_eq!(
            describe_text("", ""),
            "/, result , exit status , restarted  times"
        );
    }
}
