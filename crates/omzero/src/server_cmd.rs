//! `omzero server`: the domain, certificates, Google sign-in and service hosts of a set-up server.
//! Works with an admin profile from anywhere, and as root on the server itself (local root access).

use std::fs;
use std::io::{self, IsTerminal, Read};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::Subcommand;
use omz_mcp::ops::ApiRequest;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use crate::client::{Auth, Client, request, usage};
use crate::dynamic;
use crate::render::{Output, render};
use crate::update_cmd::{self, UpdateCommand};

const DOMAIN: &str = "/api/v1/server/domain";
const CERTIFICATE: &str = "/api/v1/server/certificate";
const GOOGLE: &str = "/api/v1/server/sso/google";
const HOSTNAMES: &str = "/api/v1/server/hostnames";
const POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Subcommand)]
pub(crate) enum ServerCommand {
    /// The server's domain and its certificate: show, check, set or remove
    Domain {
        #[command(subcommand)]
        command: DomainCommand,
    },
    /// Use your own certificate instead of Let's Encrypt, or stop using it
    Certificate {
        #[command(subcommand)]
        command: CertificateCommand,
    },
    /// Google sign-in: turn on with an OAuth client, or turn off
    Google {
        #[command(subcommand)]
        command: GoogleCommand,
    },
    /// Services with a host of their own (<prefix>.<domain>, or a dedicated port)
    Hostnames {
        #[command(subcommand)]
        command: HostnamesCommand,
    },
    /// Updates of the server: status, check, apply (download, switch, restart, roll back) and settings
    Update {
        #[command(subcommand)]
        command: UpdateCommand,
    },
    /// Any other `server.*` API operation, such as `runtime show`, made from the server's API description
    #[command(external_subcommand)]
    Api(Vec<String>),
}

#[derive(Debug, Subcommand)]
pub(crate) enum DomainCommand {
    /// Show the domain, certificate status, Google sign-in and service hosts
    Show,
    /// Check that a domain points to this server and port 443 is open, with what to fix
    Check {
        /// e.g. work.example.com
        domain: String,
        /// Leave out the advice Meetings needs
        #[arg(long)]
        no_meetings: bool,
    },
    /// Set or change the domain; certificates come from Let's Encrypt without a restart
    Set {
        /// e.g. work.example.com
        domain: String,
        /// Set it even when the check fails, e.g. on a private network with your own certificate
        #[arg(long)]
        skip_checks: bool,
        /// Do not turn on Meetings at meet.<domain>
        #[arg(long, conflicts_with = "meetings")]
        no_meetings: bool,
        /// Turn on Meetings even when the domain stays the same
        #[arg(long)]
        meetings: bool,
        /// Return at once instead of waiting for the certificate and the services
        #[arg(long)]
        no_wait: bool,
        /// How long to wait, in seconds
        #[arg(long, default_value_t = 180)]
        timeout: u64,
    },
    /// Remove the domain: back to the address and the pinned certificate
    Remove {
        #[arg(long)]
        no_wait: bool,
        #[arg(long, default_value_t = 180)]
        timeout: u64,
    },
}

#[derive(Debug, Subcommand)]
pub(crate) enum CertificateCommand {
    /// Use your own certificate for the DNS names it covers
    Set {
        /// The certificate chain in PEM, leaf first
        #[arg(long)]
        cert: PathBuf,
        /// Its private key in PEM
        #[arg(long)]
        key: PathBuf,
    },
    /// Stop using the uploaded certificate
    Remove,
    /// Replace the pinned self-signed certificate; every paired client must pin the new fingerprint
    RotatePinned,
}

#[derive(Debug, Subcommand)]
pub(crate) enum GoogleCommand {
    /// Turn on Google sign-in; the redirect URI to allow is in `omzero server domain show`
    Set {
        /// OAuth client ID, ….apps.googleusercontent.com
        #[arg(long)]
        client_id: String,
        /// OAuth client secret; read from standard input when absent
        #[arg(long, env = "OMZ_GOOGLE_CLIENT_SECRET", hide_env_values = true)]
        client_secret: Option<String>,
    },
    /// Turn off Google sign-in
    Remove,
}

#[derive(Debug, Subcommand)]
pub(crate) enum HostnamesCommand {
    /// List the service hosts
    List,
    /// Give a service its own host, e.g. `set erp --prefix erp --upstream 10.0.0.5:8080`
    Set {
        /// The service's id
        service: String,
        /// One DNS label: served at <prefix>.<domain>
        #[arg(long)]
        prefix: String,
        /// Where the service listens for plain HTTP: host:port
        #[arg(long)]
        upstream: String,
        /// Dedicated port without a domain; the lowest free one from 7446 when absent
        #[arg(long)]
        port: Option<u16>,
    },
    /// Stop serving a service at its own host and port
    Remove { service: String },
}

fn read_file(path: &PathBuf) -> Result<String> {
    fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))
}

fn domain_request(command: &DomainCommand) -> ApiRequest {
    match command {
        DomainCommand::Show => request("GET", DOMAIN, None),
        DomainCommand::Check {
            domain,
            no_meetings,
        } => request(
            "POST",
            &format!("{DOMAIN}/check"),
            Some(json!({"domain": domain, "meetings": !no_meetings})),
        ),
        DomainCommand::Set {
            domain,
            skip_checks,
            no_meetings,
            meetings: yes,
            ..
        } => {
            // Null leaves Meetings to the server: on for a new domain, unchanged for the same one.
            let choice = if *no_meetings {
                Some(false)
            } else {
                yes.then_some(true)
            };
            let body = json!({"domain": domain, "skip_checks": skip_checks, "meetings": choice});
            request("PUT", DOMAIN, Some(body))
        }
        DomainCommand::Remove { .. } => request("DELETE", DOMAIN, None),
    }
}

fn service_path(service: &str) -> Result<String> {
    let valid = !service.is_empty()
        && service
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if valid {
        Ok(format!("{HOSTNAMES}/{service}"))
    } else {
        Err(usage(format!("{service:?} is not a service id")).into())
    }
}

/// `omzero server <words>` as the generated command `server <words>`.
fn api_words(words: &[String]) -> Vec<String> {
    let mut all = vec!["server".to_owned()];
    all.extend_from_slice(words);
    all
}

/// The request a command sends.
pub(crate) fn to_request(command: &ServerCommand) -> Result<ApiRequest> {
    Ok(match command {
        ServerCommand::Domain { command } => domain_request(command),
        ServerCommand::Certificate {
            command: CertificateCommand::Set { cert, key },
        } => request(
            "PUT",
            CERTIFICATE,
            Some(json!({"cert_pem": read_file(cert)?, "key_pem": read_file(key)?})),
        ),
        ServerCommand::Certificate {
            command: CertificateCommand::Remove,
        } => request("DELETE", CERTIFICATE, None),
        ServerCommand::Certificate {
            command: CertificateCommand::RotatePinned,
        } => request("POST", &format!("{CERTIFICATE}/pinned/rotate"), None),
        ServerCommand::Google {
            command:
                GoogleCommand::Set {
                    client_id,
                    client_secret,
                },
        } => {
            let secret = client_secret
                .as_deref()
                .map(str::trim)
                .filter(|secret| !secret.is_empty())
                .ok_or_else(|| {
                    usage("give the client secret with --client-secret or on standard input")
                })?;
            request(
                "PUT",
                GOOGLE,
                Some(json!({"client_id": client_id, "client_secret": secret})),
            )
        }
        ServerCommand::Google {
            command: GoogleCommand::Remove,
        } => request("DELETE", GOOGLE, None),
        ServerCommand::Hostnames { command } => match command {
            HostnamesCommand::List => request("GET", HOSTNAMES, None),
            HostnamesCommand::Set {
                service,
                prefix,
                upstream,
                port,
            } => request(
                "PUT",
                &service_path(service)?,
                Some(json!({"prefix": prefix, "upstream": upstream, "port": port})),
            ),
            HostnamesCommand::Remove { service } => {
                request("DELETE", &service_path(service)?, None)
            }
        },
        ServerCommand::Update { command } => update_cmd::to_request(command),
        ServerCommand::Api(words) => {
            return Err(usage(format!(
                "server {} runs as a generated command",
                words.join(" ")
            ))
            .into());
        }
    })
}

fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or_default()
}

/// `Let's Encrypt R11, until 2027-03-16, for work.example.com`.
fn certificate_line(cert: &Value) -> String {
    let names: Vec<&str> = cert
        .get("names")
        .and_then(Value::as_array)
        .map_or_default(|names| names.iter().filter_map(Value::as_str).collect());
    let until = text(cert, "/not_after").get(..10).unwrap_or_default();
    format!(
        "{} ({}), until {until}, for {}",
        text(cert, "/issuer"),
        text(cert, "/source"),
        names.join(", ")
    )
}

fn hostname_line(host: &Value) -> String {
    let certificate = match host.get("certificate") {
        Some(cert) if !cert.is_null() => format!(", certificate {}", text(cert, "/status")),
        Some(_) | None => String::new(),
    };
    format!(
        "  {:12} {} -> {} (port {}){certificate}",
        text(host, "/service"),
        text(host, "/url"),
        text(host, "/upstream"),
        host.get("port").map_or_default(Value::to_string)
    )
}

/// The domain view as lines for people.
pub(crate) fn domain_summary(view: &Value) -> String {
    let domain = match text(view, "/domain") {
        "" => "none: answering by address".to_owned(),
        name => format!("{name} ({})", text(view, "/status")),
    };
    let mut lines = vec![
        format!("domain       {domain}"),
        format!("url          {}", text(view, "/public_url")),
        format!("address      {}", text(view, "/public_ip")),
        format!("pinned       {}", text(view, "/fingerprint")),
    ];
    if let Some(cert) = view.get("certificate").filter(|cert| !cert.is_null()) {
        lines.push(format!("certificate  {}", certificate_line(cert)));
    }
    if let Some(cert) = view
        .get("custom_certificate")
        .filter(|cert| !cert.is_null())
    {
        lines.push(format!("uploaded     {}", certificate_line(cert)));
    }
    let error = text(view, "/error/message");
    if !error.is_empty() {
        lines.push(format!("error        {error}"));
    }
    let google = if view.pointer("/google/enabled") == Some(&json!(true)) {
        "on"
    } else {
        "off"
    };
    lines.push(format!("google       {google}"));
    let redirect = text(view, "/google/redirect_uri");
    if !redirect.is_empty() {
        lines.push(format!("redirect URI {redirect}"));
    }
    let apply = text(view, "/apply/status");
    if apply != "idle" {
        lines.push(format!(
            "services     {apply}: {}",
            text(view, "/apply/detail")
        ));
    }
    for service in view
        .get("services")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let on = service.get("enabled") == Some(&json!(true));
        lines.push(format!(
            "{:12} {}",
            text(service, "/label").to_lowercase(),
            if on { "on" } else { "off" }
        ));
    }
    let hosts = view.get("hostnames").and_then(Value::as_array);
    if let Some(hosts) = hosts.filter(|hosts| !hosts.is_empty()) {
        lines.push("service hosts:".to_owned());
        lines.extend(hosts.iter().map(hostname_line));
    }
    lines.join("\n")
}

/// The preflight answer as lines for people.
pub(crate) fn check_summary(check: &Value) -> String {
    let ready = check.get("ready") == Some(&json!(true));
    let list = |key: &str| {
        check
            .get(key)
            .and_then(Value::as_array)
            .map_or_default(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
    };
    let mut lines = vec![
        format!(
            "{} {}",
            text(check, "/domain"),
            if ready { "is ready" } else { "is not ready" }
        ),
        format!("resolves to  {}", list("resolves_to")),
        format!("this server  {}", list("expected_ips")),
        format!("port 443     {}", text(check, "/port_443")),
    ];
    for advice in check
        .get("advice")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        lines.push(format!("- {}", advice.as_str().unwrap_or_default()));
    }
    lines.join("\n")
}

/// What everyone who pinned the old certificate has to do after a rotation.
fn rotated_notice(fingerprint: &str) -> String {
    format!(
        "the pinned certificate is new: {fingerprint}\n\
         desktop apps, phones and other CLI profiles that pinned the old one must pair or log in again"
    )
}

/// Whether a change is still under way: services moving, or the domain's certificate on its way.
fn settled(view: &Value) -> bool {
    text(view, "/apply/status") != "running" && text(view, "/status") != "issuing"
}

/// Why the command fails although the server answered: a domain that is not ready, or a change that ended in an error.
fn failure(command: &ServerCommand, answer: &Value) -> Option<String> {
    let ServerCommand::Domain { command } = command else {
        return None;
    };
    let domain = text(answer, "/domain");
    match command {
        DomainCommand::Check { .. } => (answer.get("ready") == Some(&Value::Bool(false)))
            .then(|| format!("{domain} is not ready for the server")),
        DomainCommand::Set { .. } | DomainCommand::Remove { .. } => {
            if text(answer, "/status") == "error" {
                Some(format!(
                    "no certificate for {domain}: {}",
                    text(answer, "/error/message")
                ))
            } else if text(answer, "/apply/status") == "failed" {
                Some(format!(
                    "the services did not follow: {}",
                    text(answer, "/apply/detail")
                ))
            } else {
                None
            }
        }
        DomainCommand::Show => None,
    }
}

/// Reads the secret from standard input when it was not given and input is piped in.
#[cfg_attr(test, mutants::skip)]
fn with_stdin_secret(command: ServerCommand) -> Result<ServerCommand> {
    match command {
        ServerCommand::Google {
            command:
                GoogleCommand::Set {
                    client_id,
                    client_secret: None,
                },
        } if !io::stdin().is_terminal() => {
            let mut secret = String::new();
            io::stdin()
                .read_to_string(&mut secret)
                .context("reading the client secret from standard input")?;
            Ok(ServerCommand::Google {
                command: GoogleCommand::Set {
                    client_id,
                    client_secret: Some(secret),
                },
            })
        }
        other @ (ServerCommand::Domain { .. }
        | ServerCommand::Certificate { .. }
        | ServerCommand::Google { .. }
        | ServerCommand::Hostnames { .. }
        | ServerCommand::Update { .. }
        | ServerCommand::Api(_)) => Ok(other),
    }
}

/// How long `command` waits for the change to settle, if it does.
fn wait_for(command: &ServerCommand) -> Option<Duration> {
    match command {
        ServerCommand::Domain {
            command:
                DomainCommand::Set {
                    no_wait: false,
                    timeout,
                    ..
                }
                | DomainCommand::Remove {
                    no_wait: false,
                    timeout,
                },
        } => Some(Duration::from_secs(*timeout)),
        ServerCommand::Domain { .. }
        | ServerCommand::Certificate { .. }
        | ServerCommand::Google { .. }
        | ServerCommand::Hostnames { .. }
        | ServerCommand::Update { .. }
        | ServerCommand::Api(_) => None,
    }
}

/// Polls the domain until the change settles or `limit` passes, telling people what changes.
#[cfg_attr(test, mutants::skip)]
async fn wait(client: &Client, mut view: Value, limit: Duration) -> Result<Value> {
    let deadline = Instant::now() + limit;
    let mut said = String::new();
    while !settled(&view) && Instant::now() < deadline {
        let now = format!(
            "certificate {}, services {}",
            text(&view, "/status"),
            text(&view, "/apply/status")
        );
        if now != said {
            eprintln!("waiting: {now}");
            said = now;
        }
        sleep(POLL).await;
        view = client
            .send(&request("GET", DOMAIN, None), Auth::Best)
            .await?;
    }
    if !settled(&view) {
        eprintln!("still under way; follow it with `omzero server domain show`");
    }
    Ok(view)
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(command: ServerCommand, output: Output) -> Result<()> {
    let command = match command {
        ServerCommand::Api(words) => return dynamic::run(&api_words(&words), output).await,
        ServerCommand::Update { command } => return update_cmd::run(command, output).await,
        other @ (ServerCommand::Domain { .. }
        | ServerCommand::Certificate { .. }
        | ServerCommand::Google { .. }
        | ServerCommand::Hostnames { .. }) => other,
    };
    let command = with_stdin_secret(command)?;
    let client = Client::from_env()?;
    let mut answer = client.send(&to_request(&command)?, Auth::Best).await?;
    if let Some(limit) = wait_for(&command) {
        answer = wait(&client, answer, limit).await?;
    }
    if matches!(
        command,
        ServerCommand::Certificate {
            command: CertificateCommand::RotatePinned
        }
    ) {
        let pin = text(&answer, "/fingerprint");
        if let Some(name) = client.repin(pin)? {
            eprintln!("profile {name} now pins the new certificate");
        }
        eprintln!("{}", rotated_notice(pin));
    }
    let text = match (&command, output) {
        (_, Output::Json) => render(&answer, output),
        (
            ServerCommand::Domain {
                command: DomainCommand::Check { .. },
            },
            Output::Human,
        ) => check_summary(&answer),
        (
            ServerCommand::Hostnames {
                command: HostnamesCommand::Remove { service },
            },
            Output::Human,
        ) => format!("{service} has no host of its own now"),
        (
            ServerCommand::Hostnames {
                command: HostnamesCommand::List,
            },
            Output::Human,
        ) => answer
            .as_array()
            .map(|hosts| {
                hosts
                    .iter()
                    .map(hostname_line)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|lines| !lines.is_empty())
            .unwrap_or_else(|| "no service hosts".to_owned()),
        (
            ServerCommand::Hostnames {
                command: HostnamesCommand::Set { .. },
            },
            Output::Human,
        ) => hostname_line(&answer),
        (_, Output::Human) => domain_summary(&answer),
    };
    if !text.is_empty() {
        println!("{text}");
    }
    if let Some(reason) = failure(&command, &answer) {
        bail!(reason);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Duration;

    use omz_mcp::ops::Payload;
    use serde_json::{Value, json};

    use clap::Parser;

    use super::{
        CertificateCommand, DomainCommand, GoogleCommand, HostnamesCommand, ServerCommand,
        api_words, check_summary, domain_summary, failure, hostname_line, rotated_notice, settled,
        to_request, wait_for,
    };

    #[derive(Debug, Parser)]
    struct Server {
        #[command(subcommand)]
        command: ServerCommand,
    }

    #[test]
    fn other_server_operations_go_to_the_generated_commands() {
        let parsed = Server::try_parse_from(["server", "runtime", "logs", "zulip", "--lines", "5"])
            .unwrap()
            .command;
        let ServerCommand::Api(words) = &parsed else {
            panic!("not an API operation: {parsed:?}");
        };
        assert_eq!(
            api_words(words),
            ["server", "runtime", "logs", "zulip", "--lines", "5"]
        );
        assert!(to_request(&parsed).is_err());
        assert_eq!(wait_for(&parsed), None);
        let known = Server::try_parse_from(["server", "hostnames", "list"]).unwrap();
        assert!(matches!(known.command, ServerCommand::Hostnames { .. }));
    }

    fn sent(command: &ServerCommand) -> (String, String, Option<Value>) {
        let request = to_request(command).unwrap();
        let body = match request.body {
            Some(Payload::Json(body)) => Some(body),
            Some(Payload::Form(_)) | None => None,
        };
        (request.method, request.uri, body)
    }

    fn domain(command: DomainCommand) -> ServerCommand {
        ServerCommand::Domain { command }
    }

    fn set(meetings: Option<bool>) -> ServerCommand {
        domain(DomainCommand::Set {
            domain: "work.example.com".into(),
            skip_checks: true,
            no_meetings: meetings == Some(false),
            meetings: meetings == Some(true),
            no_wait: false,
            timeout: 5,
        })
    }

    #[test]
    fn a_service_host_line_shows_its_certificate_only_when_it_has_one() {
        let host = json!({
            "service": "chat",
            "url": "https://203.0.113.7:7446",
            "upstream": "127.0.0.1:9991",
            "port": 7446,
            "certificate": null
        });
        assert_eq!(
            hostname_line(&host),
            "  chat         https://203.0.113.7:7446 -> 127.0.0.1:9991 (port 7446)"
        );
        let mut issued = host;
        issued["certificate"] = json!({"status": "active"});
        assert!(hostname_line(&issued).ends_with("(port 7446), certificate active"));
    }

    #[test]
    fn a_domain_that_is_not_ready_or_a_change_that_ends_in_an_error_fails_the_command() {
        let check = domain(DomainCommand::Check {
            domain: "work.example.com".into(),
            no_meetings: false,
        });
        let not_ready = json!({"domain": "work.example.com", "ready": false});
        assert_eq!(
            failure(&check, &not_ready).unwrap(),
            "work.example.com is not ready for the server"
        );
        assert_eq!(failure(&check, &json!({"ready": true})), None);
        let done = json!({"domain": "w", "status": "active", "apply": {"status": "done"}});
        assert_eq!(failure(&set(None), &done), None);
        let refused = json!({
            "domain": "w",
            "status": "error",
            "error": {"code": "acme_failed", "message": "refused"},
            "apply": {"status": "done"}
        });
        assert_eq!(
            failure(&set(None), &refused).unwrap(),
            "no certificate for w: refused"
        );
        let stuck =
            json!({"status": "none", "apply": {"status": "failed", "detail": "Keycloak is down"}});
        let remove = domain(DomainCommand::Remove {
            no_wait: false,
            timeout: 1,
        });
        assert_eq!(
            failure(&remove, &stuck).unwrap(),
            "the services did not follow: Keycloak is down"
        );
        assert_eq!(failure(&domain(DomainCommand::Show), &refused), None);
        let list = ServerCommand::Hostnames {
            command: HostnamesCommand::List,
        };
        assert_eq!(failure(&list, &refused), None);
    }

    #[test]
    fn domain_commands_map_to_the_server_api() {
        assert_eq!(
            sent(&domain(DomainCommand::Show)),
            ("GET".into(), "/api/v1/server/domain".into(), None)
        );
        let check = domain(DomainCommand::Check {
            domain: "work.example.com".into(),
            no_meetings: true,
        });
        assert_eq!(
            sent(&check),
            (
                "POST".into(),
                "/api/v1/server/domain/check".into(),
                Some(json!({"domain": "work.example.com", "meetings": false}))
            )
        );
        let body = |command| sent(&command).2.unwrap();
        assert_eq!(
            body(set(None)),
            json!({"domain": "work.example.com", "skip_checks": true, "meetings": null})
        );
        assert_eq!(body(set(Some(false)))["meetings"], false);
        assert_eq!(body(set(Some(true)))["meetings"], true);
        assert_eq!(sent(&set(None)).0, "PUT");
        let remove = domain(DomainCommand::Remove {
            no_wait: true,
            timeout: 1,
        });
        assert_eq!(
            sent(&remove),
            ("DELETE".into(), "/api/v1/server/domain".into(), None)
        );
    }

    #[test]
    fn domain_changes_wait_unless_told_not_to() {
        assert_eq!(wait_for(&set(None)), Some(Duration::from_secs(5)));
        let quick = domain(DomainCommand::Remove {
            no_wait: true,
            timeout: 9,
        });
        assert_eq!(wait_for(&quick), None);
        let remove = domain(DomainCommand::Remove {
            no_wait: false,
            timeout: 9,
        });
        assert_eq!(wait_for(&remove), Some(Duration::from_secs(9)));
        assert_eq!(wait_for(&domain(DomainCommand::Show)), None);
        let list = ServerCommand::Hostnames {
            command: HostnamesCommand::List,
        };
        assert_eq!(wait_for(&list), None);
    }

    #[test]
    fn certificates_are_read_from_files() {
        let dir = tempfile::tempdir().unwrap();
        let cert = dir.path().join("cert.pem");
        let key = dir.path().join("key.pem");
        fs::write(&cert, "CERT").unwrap();
        fs::write(&key, "KEY").unwrap();
        let command = ServerCommand::Certificate {
            command: CertificateCommand::Set {
                cert: cert.clone(),
                key: dir.path().join("missing.pem"),
            },
        };
        assert!(to_request(&command).is_err());
        let command = ServerCommand::Certificate {
            command: CertificateCommand::Set { cert, key },
        };
        assert_eq!(
            sent(&command),
            (
                "PUT".into(),
                "/api/v1/server/certificate".into(),
                Some(json!({"cert_pem": "CERT", "key_pem": "KEY"}))
            )
        );
        let remove = ServerCommand::Certificate {
            command: CertificateCommand::Remove,
        };
        assert_eq!(sent(&remove).0, "DELETE");
    }

    #[test]
    fn rotating_the_pinned_certificate_is_one_post_that_says_who_must_pair_again() {
        let parsed = Server::try_parse_from(["server", "certificate", "rotate-pinned"])
            .unwrap()
            .command;
        assert_eq!(
            sent(&parsed),
            (
                "POST".into(),
                "/api/v1/server/certificate/pinned/rotate".into(),
                None
            )
        );
        assert_eq!(wait_for(&parsed), None);
        assert_eq!(failure(&parsed, &json!({"status": "error"})), None);
        let notice = rotated_notice("cd12");
        assert!(notice.starts_with("the pinned certificate is new: cd12\n"));
        assert!(notice.ends_with("must pair or log in again"));
    }

    #[test]
    fn google_needs_a_secret() {
        let google = |secret: Option<&str>| ServerCommand::Google {
            command: GoogleCommand::Set {
                client_id: "id".into(),
                client_secret: secret.map(str::to_owned),
            },
        };
        assert!(to_request(&google(None)).is_err());
        assert!(to_request(&google(Some(" \n"))).is_err());
        assert_eq!(
            sent(&google(Some("s\n"))),
            (
                "PUT".into(),
                "/api/v1/server/sso/google".into(),
                Some(json!({"client_id": "id", "client_secret": "s"}))
            )
        );
        let remove = ServerCommand::Google {
            command: GoogleCommand::Remove,
        };
        assert_eq!(
            sent(&remove),
            ("DELETE".into(), "/api/v1/server/sso/google".into(), None)
        );
    }

    #[test]
    fn hostname_commands_check_the_service_id() {
        let put = ServerCommand::Hostnames {
            command: HostnamesCommand::Set {
                service: "erp".into(),
                prefix: "books".into(),
                upstream: "10.0.0.5:8080".into(),
                port: None,
            },
        };
        assert_eq!(
            sent(&put),
            (
                "PUT".into(),
                "/api/v1/server/hostnames/erp".into(),
                Some(json!({"prefix": "books", "upstream": "10.0.0.5:8080", "port": null}))
            )
        );
        for bad in ["", "Erp", "a/b", "../x"] {
            let remove = ServerCommand::Hostnames {
                command: HostnamesCommand::Remove {
                    service: bad.into(),
                },
            };
            assert!(to_request(&remove).is_err(), "{bad}");
        }
        let remove = ServerCommand::Hostnames {
            command: HostnamesCommand::Remove {
                service: "my-erp2".into(),
            },
        };
        assert_eq!(sent(&remove).1, "/api/v1/server/hostnames/my-erp2");
        let list = ServerCommand::Hostnames {
            command: HostnamesCommand::List,
        };
        assert_eq!(
            sent(&list),
            ("GET".into(), "/api/v1/server/hostnames".into(), None)
        );
    }

    fn view() -> Value {
        json!({
            "domain": "work.example.com",
            "status": "active",
            "public_url": "https://work.example.com",
            "public_ip": "203.0.113.7",
            "fingerprint": "ab12",
            "certificate": {
                "source": "acme", "issuer": "R11",
                "names": ["work.example.com"], "not_after": "2027-03-16T00:00:00Z"
            },
            "custom_certificate": null,
            "error": null,
            "google": {"enabled": false, "redirect_uri": "https://work.example.com/kc/realms/omz/broker/google/endpoint"},
            "apply": {"status": "done", "detail": "services use https://work.example.com"},
            "services": [{"id": "meet", "label": "Meetings", "enabled": true}],
            "hostnames": [{
                "service": "erp", "prefix": "erp", "upstream": "10.0.0.5:8080", "port": 7446,
                "host": "erp.work.example.com", "url": "https://erp.work.example.com",
                "certificate": {"status": "active", "not_after": null}
            }]
        })
    }

    #[test]
    fn the_domain_reads_as_lines() {
        let text = domain_summary(&view());
        for line in [
            "domain       work.example.com (active)",
            "url          https://work.example.com",
            "certificate  R11 (acme), until 2027-03-16, for work.example.com",
            "google       off",
            "redirect URI https://work.example.com/kc/realms/omz/broker/google/endpoint",
            "services     done: services use https://work.example.com",
            "meetings     on",
            "  erp          https://erp.work.example.com -> 10.0.0.5:8080 (port 7446), certificate active",
        ] {
            assert!(text.contains(line), "{line}\n---\n{text}");
        }
        assert!(!text.contains("uploaded"));
        let mut bare = view();
        bare["domain"] = Value::Null;
        bare["apply"]["status"] = json!("idle");
        bare["google"]["enabled"] = json!(true);
        bare["error"] = json!({"code": "certificate_failed", "message": "no"});
        bare["custom_certificate"] = bare["certificate"].clone();
        bare["hostnames"] = json!([]);
        let text = domain_summary(&bare);
        assert!(
            text.contains("domain       none: answering by address"),
            "{text}"
        );
        assert!(text.contains("google       on"));
        assert!(text.contains("error        no"));
        assert!(text.contains("uploaded     R11"));
        assert!(!text.contains("services     "));
        assert!(!text.contains("service hosts"));
    }

    #[test]
    fn the_check_reads_as_lines_with_advice() {
        let check = json!({
            "domain": "work.example.com", "ready": false,
            "resolves_to": [], "expected_ips": ["203.0.113.7", "10.0.0.4"],
            "port_443": "unknown", "advice": ["Add an A record.", "Open 443."]
        });
        assert_eq!(
            check_summary(&check),
            "work.example.com is not ready\nresolves to  \nthis server  203.0.113.7, 10.0.0.4\n\
             port 443     unknown\n- Add an A record.\n- Open 443."
        );
        let ready = json!({"domain": "a.example.com", "ready": true});
        assert!(check_summary(&ready).starts_with("a.example.com is ready"));
    }

    #[test]
    fn changes_settle_when_services_and_certificate_are_done() {
        assert!(settled(&view()));
        let mut moving = view();
        moving["apply"]["status"] = json!("running");
        assert!(!settled(&moving));
        let mut issuing = view();
        issuing["status"] = json!("issuing");
        assert!(!settled(&issuing));
    }
}
