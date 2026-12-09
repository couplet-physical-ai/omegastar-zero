use std::fmt::Debug;
use std::process::Stdio;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{AppState, Error, PersonRef, Result};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

use crate::storage::{
    self, delete_account, find_account, owner_account, owner_email, store_account, store_owner,
    store_owner_password, store_realm, stored_owner_account, stored_owner_password,
};
use crate::zulip::{
    create_user, deactivate_user, fetch_api_key, random_password, server_realm_name,
    set_current_avatar, set_role,
};

const DEFAULT_OWNER_EMAIL: &str = "chat-service@chat.invalid";
const DEFAULT_REALM_NAME: &str = "Workspace";
const PASSWORD_FILE: &str = "/tmp/omz-chat-owner-password";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
/// How much of a failed command's stdout and stderr its error keeps.
const OUTPUT_TAIL: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatRole {
    Owner,
    Admin,
    Member,
    Guest,
}

impl ChatRole {
    fn zulip_role(self) -> u16 {
        match self {
            Self::Owner => 100,
            Self::Admin => 200,
            Self::Member => 400,
            Self::Guest => 600,
        }
    }
}

#[derive(Debug, Clone)]
enum Realm {
    Exists(String),
    Missing,
}

pub async fn bootstrap(state: &AppState) -> Result<()> {
    let realm = match server_realm_name(state).await? {
        Some(name) => Realm::Exists(name),
        None => Realm::Missing,
    };
    let stored_owner = stored_owner_account(state).await?;
    if let (Realm::Exists(name), Some(_)) = (&realm, stored_owner) {
        store_realm(state, "", name).await?;
        return Ok(());
    }

    let email = owner_email(state)
        .await?
        .or_else(|| state.config().zulip.admin_user.clone())
        .unwrap_or_else(|| DEFAULT_OWNER_EMAIL.to_owned());
    let password = bootstrap_password(state, &realm).await?;
    store_owner_password(state, &password).await?;
    let realm_name = ensure_realm(state, realm, &email, &password).await?;
    let fetched = fetch_api_key(state, &email, &password).await?;
    store_owner(state, &fetched.email, &fetched.api_key).await?;
    store_realm(state, "", &realm_name).await
}

async fn bootstrap_password(state: &AppState, realm: &Realm) -> Result<String> {
    if let Some(password) = stored_owner_password(state).await? {
        return Ok(password);
    }
    match realm {
        Realm::Exists(_) => state
            .config()
            .zulip
            .admin_password
            .as_ref()
            .map(|password| password.expose().to_owned())
            .ok_or_else(bootstrap_credentials_error),
        Realm::Missing => random_password(),
    }
}

async fn ensure_realm(
    state: &AppState,
    realm: Realm,
    email: &str,
    password: &str,
) -> Result<String> {
    if let Realm::Exists(name) = realm {
        return Ok(name);
    }
    let name = storage::realm_name(state)
        .await?
        .unwrap_or_else(|| DEFAULT_REALM_NAME.to_owned());
    create_root_realm(email, &name, password, "podman").await?;
    Ok(name)
}

pub async fn provision(state: &AppState, person: &PersonRef, role: ChatRole) -> Result<()> {
    let owner = owner_account(state).await?;
    if let Some(account) = find_account(state, person.id).await? {
        return set_role(state, &owner, account.zulip_user_id, role.zulip_role()).await;
    }

    let password = random_password()?;
    let user_id = create_user(state, &owner, &person.email, &person.name, &password).await?;
    let fetched = fetch_api_key(state, &person.email, &password).await?;
    store_account(state, person.id, user_id, &fetched.email, &fetched.api_key).await?;
    set_role(state, &owner, user_id, role.zulip_role()).await
}

pub async fn deactivate(state: &AppState, person: &PersonRef) -> Result<()> {
    let Some(account) = find_account(state, person.id).await? else {
        return Ok(());
    };
    let owner = owner_account(state).await?;
    deactivate_user(state, &owner, account.zulip_user_id).await?;
    delete_account(state, person.id).await
}

pub async fn set_avatar(
    state: &AppState,
    person: Uuid,
    bytes: Vec<u8>,
    content_type: &str,
) -> Result<()> {
    let account = storage::account(state, person).await?;
    set_current_avatar(state, &account, bytes, content_type).await
}

async fn create_root_realm(email: &str, name: &str, password: &str, podman: &str) -> Result<()> {
    let write_command = format!(
        "umask 077; cat > {PASSWORD_FILE}; chown zulip {PASSWORD_FILE}; chmod 600 {PASSWORD_FILE}"
    );
    let write_password = podman_exec(
        podman,
        &["exec", "-i", "omz-zulip", "sh", "-c", &write_command],
        Some(password.as_bytes()),
    )
    .await;
    write_password?;

    let create_command = format!(
        "cd /home/zulip/deployments/current && ./manage.py create_realm --string-id '' --password-file {PASSWORD_FILE} --automated {} {} 'Chat service'",
        shell_quote(name),
        shell_quote(email),
    );
    let creation = podman_exec(
        podman,
        &["exec", "omz-zulip", "su", "zulip", "-c", &create_command],
        None,
    )
    .await;
    let cleanup = podman_exec(
        podman,
        &["exec", "omz-zulip", "rm", "-f", PASSWORD_FILE],
        None,
    )
    .await;
    match (creation, cleanup) {
        (Ok(()), Ok(())) => set_owner_creation_role(email, podman).await,
        (Err(creation_error), Err(cleanup_error)) => {
            tracing::error!(error = ?cleanup_error, "failed to remove the temporary chat owner password");
            Err(creation_error)
        }
        (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
    }?;
    Ok(())
}

async fn set_owner_creation_role(email: &str, podman: &str) -> Result<()> {
    let command = format!(
        "cd /home/zulip/deployments/current && ./manage.py change_user_role -r '' {} can_create_users",
        shell_quote(email),
    );
    podman_exec(
        podman,
        &["exec", "omz-zulip", "su", "zulip", "-c", &command],
        None,
    )
    .await
}

async fn podman_exec(podman: &str, arguments: &[&str], input: Option<&[u8]>) -> Result<()> {
    let mut command = Command::new(podman);
    command
        .args(arguments)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(command_error_from)?;
    if let Some(input) = input {
        let mut stdin = child.stdin.take().ok_or_else(missing_stdin_error)?;
        stdin.write_all(input).await.map_err(command_error_from)?;
    }
    let output = timeout(COMMAND_TIMEOUT, child.wait_with_output())
        .await
        .map_err(command_error_from)?
        .map_err(command_error_from)?;
    if output.status.success() {
        Ok(())
    } else {
        Err(command_failed(
            &output.status.to_string(),
            &output.stdout,
            &output.stderr,
        ))
    }
}

/// The last [`OUTPUT_TAIL`] bytes of a command's output, as text.
fn tail(bytes: &[u8]) -> String {
    let start = bytes.len().saturating_sub(OUTPUT_TAIL);
    String::from_utf8_lossy(bytes.get(start..).unwrap_or_default())
        .trim()
        .to_owned()
}

fn command_failed(status: &str, stdout: &[u8], stderr: &[u8]) -> Error {
    let (stdout, stderr) = (tail(stdout), tail(stderr));
    tracing::error!(%status, %stdout, %stderr, "chat realm command failed");
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "chat_realm_bootstrap_failed",
        message: format!(
            "the Zulip realm bootstrap command failed ({status})\nstdout: {stdout}\nstderr: {stderr}"
        ),
        hint: "Check that the chat container is running and retry bootstrap.",
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn command_error_from(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "chat realm command could not run");
    command_error()
}

fn missing_stdin_error() -> Error {
    tracing::error!("chat realm command did not provide standard input");
    command_error()
}

fn command_error() -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "chat_realm_bootstrap_failed",
        message: "the Zulip realm bootstrap command failed".to_owned(),
        hint: "Check that the chat container is running and retry bootstrap.",
    }
}

fn bootstrap_credentials_error() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "chat_owner_credentials_missing",
        message: "chat owner credentials are required to bootstrap the existing realm".to_owned(),
        hint: "Configure the chat service owner email and password, then retry.",
    }
}

#[cfg(test)]
mod tests {
    use std::env::temp_dir;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use omz_core::Error;

    use super::{ChatRole, OUTPUT_TAIL, create_root_realm, podman_exec, shell_quote};
    use uuid::Uuid;

    #[test]
    fn zulip_roles_use_the_documented_numeric_values() {
        let cases = [
            (ChatRole::Owner, 100),
            (ChatRole::Admin, 200),
            (ChatRole::Member, 400),
            (ChatRole::Guest, 600),
        ];
        for (role, expected) in cases {
            assert_eq!(role.zulip_role(), expected);
        }
    }

    #[test]
    fn owner_email_is_shell_quoted_before_podman_exec() {
        assert_eq!(shell_quote("admin@example.test"), "'admin@example.test'");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[tokio::test]
    async fn realm_creation_executes_all_commands_and_pipes_the_password() {
        let directory = temp_dir().join(format!("chat-podman-{}", Uuid::now_v7()));
        fs::create_dir(&directory).unwrap();
        let executable = directory.join("podman");
        let log = directory.join("commands.log");
        let password_file = directory.join("password.txt");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> {}\nif [ \"$2\" = \"-i\" ]; then cat > {}; fi\n",
            shell_quote(log.to_str().unwrap()),
            shell_quote(password_file.to_str().unwrap()),
        );
        fs::write(&executable, script).unwrap();
        let mut permissions = fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&executable, permissions).unwrap();

        create_root_realm(
            "owner@example.test",
            "Mock Realm",
            "owner-password",
            executable.to_str().unwrap(),
        )
        .await
        .unwrap();

        let commands = fs::read_to_string(&log).unwrap();
        let commands: Vec<_> = commands.lines().collect();
        assert_eq!(commands.len(), 4);
        assert!(commands[0].contains("exec -i omz-zulip sh -c"));
        assert!(commands[1].contains("create_realm --string-id '' --password-file"));
        assert!(commands[1].contains("'Mock Realm' 'owner@example.test' 'Chat service'"));
        assert!(commands[2].contains("rm -f /tmp/omz-chat-owner-password"));
        assert!(
            commands[3].contains("change_user_role -r '' 'owner@example.test' can_create_users")
        );
        assert_eq!(
            fs::read_to_string(&password_file).unwrap(),
            "owner-password"
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn failed_commands_keep_the_end_of_their_output() {
        let directory = temp_dir().join(format!("chat-podman-{}", Uuid::now_v7()));
        fs::create_dir(&directory).unwrap();
        let executable = directory.join("podman");
        let script = format!(
            "#!/bin/sh\nprintf 'x%.0s' $(seq {OUTPUT_TAIL})\necho ' realm exists'\necho 'boom' >&2\nexit 3\n"
        );
        fs::write(&executable, script).unwrap();
        let mut permissions = fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&executable, permissions).unwrap();

        let error = podman_exec(executable.to_str().unwrap(), &["exec"], None)
            .await
            .unwrap_err();
        let Error::Domain { code, message, .. } = error else {
            panic!("a domain error: {error:?}");
        };
        assert_eq!(code, "chat_realm_bootstrap_failed");
        let tail = format!("{} realm exists", "x".repeat(OUTPUT_TAIL - 14));
        assert_eq!(
            message,
            format!(
                "the Zulip realm bootstrap command failed (exit status: 3)\nstdout: {tail}\nstderr: boom"
            )
        );
        fs::remove_dir_all(directory).unwrap();
    }
}
