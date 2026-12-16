use std::error::Error as _;
use std::io;
use std::path::PathBuf;

/// Why a runtime operation failed. Commands are named by their program and subcommand only,
/// never their arguments.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("cannot run `{command}`")]
    Spawn {
        command: String,
        #[source]
        source: io::Error,
    },
    #[error("`{command}` did not finish within {seconds} s")]
    Timeout { command: String, seconds: u64 },
    #[error("`{command}` failed: {output}")]
    Failed { command: String, output: String },
    #[error("cannot write {path}")]
    File {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("the value of {key} holds a line break, which an env file cannot carry")]
    EnvValue { key: String },
    #[error("unexpected answer from `{command}`")]
    Answer {
        command: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("the {service} Service has no {what}")]
    NoAddress { service: String, what: &'static str },
}

impl RuntimeError {
    /// The error and its causes on one line.
    pub fn chain(&self) -> String {
        let mut text = self.to_string();
        let mut source = self.source();
        while let Some(cause) = source {
            text = format!("{text}: {cause}");
            source = cause.source();
        }
        text
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use super::RuntimeError;

    #[test]
    fn the_chain_names_every_cause() {
        let error = RuntimeError::Spawn {
            command: "podman run".to_owned(),
            source: io::Error::other("no such file"),
        };
        assert_eq!(error.chain(), "cannot run `podman run`: no such file");
    }
}
