//! Runs a runtime's command line tool with a time limit, optional standard input and errors that never
//! show its arguments.

use std::ffi::OsStr;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

use crate::RuntimeError;

/// What a finished command printed and how it exited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    /// The exit code; `None` when a signal ended the command.
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }

    /// Standard output as trimmed text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).trim().to_owned()
    }
}

/// `program subcommand`, the way errors name a command; `k3s kubectl subcommand` for K3s's bundled tools.
pub(crate) fn label(program: &Path, args: &[String]) -> String {
    let name = program
        .file_name()
        .unwrap_or_else(|| OsStr::new("command"))
        .to_string_lossy();
    let mut words = args.iter().filter(|arg| !arg.starts_with('-'));
    match words.next() {
        Some(tool) if tool == "kubectl" || tool == "crictl" => match words.next() {
            Some(sub) => format!("{name} {tool} {sub}"),
            None => format!("{name} {tool}"),
        },
        Some(sub) => format!("{name} {sub}"),
        None => name.into_owned(),
    }
}

/// What a container wrote, every line of it: `logs` asks the runtime for the lines it wants.
pub(crate) fn log_text(stdout: &[u8], stderr: &[u8]) -> String {
    String::from_utf8_lossy(&[stdout, stderr].concat())
        .trim()
        .to_owned()
}

/// The last 12 lines of `bytes`.
pub(crate) fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.trim().lines().collect();
    let skip = lines.len().saturating_sub(12);
    lines.into_iter().skip(skip).collect::<Vec<_>>().join("\n")
}

/// Runs `program args`, feeding `input` to its standard input, and returns what it printed whatever its exit code.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn output(
    program: &Path,
    args: &[String],
    input: Option<&[u8]>,
    limit: Duration,
) -> Result<Output, RuntimeError> {
    let command = label(program, args);
    let run = async {
        let mut child = Command::new(program)
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
            stdin.write_all(input).await?;
            drop(stdin);
        }
        child.wait_with_output().await
    };
    match timeout(limit, run).await {
        Ok(Ok(out)) => Ok(Output {
            code: out.status.code(),
            stdout: out.stdout,
            stderr: out.stderr,
        }),
        Ok(Err(source)) => Err(RuntimeError::Spawn { command, source }),
        Err(_elapsed) => Err(RuntimeError::Timeout {
            command,
            seconds: limit.as_secs(),
        }),
    }
}

/// Like [`output`], failing on a non-zero exit with the end of standard error.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(
    program: &Path,
    args: &[String],
    input: Option<&[u8]>,
    limit: Duration,
) -> Result<String, RuntimeError> {
    let out = output(program, args, input, limit).await?;
    if out.success() {
        Ok(out.text())
    } else {
        Err(RuntimeError::Failed {
            command: label(program, args),
            output: tail(&out.stderr),
        })
    }
}

/// Owned arguments from string slices.
pub(crate) fn args<'a>(parts: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    parts.into_iter().map(str::to_owned).collect()
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Duration;

    use super::{Output, args, label, log_text, output, run, tail};
    use crate::RuntimeError;

    #[test]
    fn logs_keep_every_line_the_runtime_gave() {
        let out = (1..=40)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let text = log_text(format!("{out}\n").as_bytes(), b"warn\n");
        assert_eq!(text.lines().count(), 41);
        assert!(text.starts_with("line 1\n"), "{text}");
        assert!(text.ends_with("line 40\nwarn"), "{text}");
    }

    #[test]
    fn labels_name_the_subcommand_and_never_the_arguments() {
        let podman = Path::new("/usr/bin/podman");
        assert_eq!(
            label(podman, &args(["run", "-e", "X=secret"])),
            "podman run"
        );
        let k3s = Path::new("/usr/local/bin/k3s");
        assert_eq!(
            label(k3s, &args(["kubectl", "-i", "exec", "--namespace", "omz"])),
            "k3s kubectl exec"
        );
        assert_eq!(
            label(k3s, &args(["crictl", "pull", "image:1"])),
            "k3s crictl pull"
        );
        assert_eq!(label(k3s, &args(["kubectl", "-n"])), "k3s kubectl");
        assert_eq!(label(k3s, &args(["-n"])), "k3s");
        assert_eq!(label(Path::new("/"), &[]), "command");
    }

    #[test]
    fn the_tail_keeps_the_last_twelve_lines() {
        let text = (1..=20)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(tail(text.as_bytes()).lines().count(), 12);
        assert!(tail(text.as_bytes()).starts_with("9\n"));
        assert_eq!(tail(b"  one \n"), "one");
    }

    #[test]
    fn output_reports_success_and_text() {
        let out = Output {
            code: Some(0),
            stdout: b" ok \n".to_vec(),
            stderr: Vec::new(),
        };
        assert!(out.success());
        assert_eq!(out.text(), "ok");
        assert!(
            !Output {
                code: Some(1),
                ..out.clone()
            }
            .success()
        );
        assert!(!Output { code: None, ..out }.success());
    }

    #[tokio::test]
    async fn commands_get_their_input_and_fail_with_their_errors() {
        let sh = Path::new("/bin/sh");
        let echoed = run(
            sh,
            &args(["-c", "cat"]),
            Some(b"piped"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(echoed, "piped");
        let failed = run(
            sh,
            &args(["-c", "echo bad >&2; exit 4"]),
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(&failed, RuntimeError::Failed { output, .. } if output == "bad"),
            "{failed:?}"
        );
        let slow = output(
            sh,
            &args(["-c", "sleep 5"]),
            None,
            Duration::from_millis(50),
        )
        .await;
        assert!(matches!(slow, Err(RuntimeError::Timeout { .. })));
        let missing = output(
            Path::new("/nonexistent/tool"),
            &[],
            None,
            Duration::from_secs(5),
        )
        .await;
        assert!(matches!(missing, Err(RuntimeError::Spawn { .. })));
    }
}
