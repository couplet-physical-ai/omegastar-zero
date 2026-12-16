//! The ERP as one service of the server's runtime: MariaDB, two Redis and the five `ERPNext` processes in one pod,
//! talking over the pod's loopback. Podman runs the pod on the host network bound to the loopback;
//! K3s runs it as a Deployment with one replica, strategy `Recreate` and volume claims.
//! One-off steps run in the backend container, detached, and are followed until they end:
//! creating the site, configuring it, backing it up and restoring it.

use std::time::Duration;

use axum::http::StatusCode;
use omz_core::config::{RuntimeKind, Secret};
use omz_core::{Config, Error, Result};
use omz_runtime::{
    Backend, Container, Health, Mount, Output, Policy, Port, Probe, Runtime, RuntimeError,
    ServiceSpec, Target, Volume, images,
};
use tokio::time::{Instant, sleep};

use crate::store::Secrets;

pub(crate) const SERVICE: &str = "omz-erp";
pub(crate) const SITE: &str = "erp.local";
pub(crate) const HTTP_PORT: u16 = 8580;
const BACKEND_PORT: u16 = 8581;
const DB_PORT: u16 = 8583;
const CACHE_PORT: u16 = 8584;
const QUEUE_PORT: u16 = 8585;
/// The container one-off steps run in.
pub(crate) const BACKEND: &str = "erp-backend";
/// The ERP's processes, by the name the logs operation takes.
pub(crate) const PROCESSES: [&str; 8] = [
    "backend",
    "websocket",
    "worker",
    "scheduler",
    "frontend",
    "db",
    "cache",
    "queue",
];
const BENCH: &str = "/home/frappe/frappe-bench";
/// Where the site's backups go, inside the sites volume.
pub(crate) fn backups_dir() -> String {
    format!("{BENCH}/sites/{SITE}/private/backups")
}

/// Where step input and output files go, inside the sites volume.
pub(crate) const JOB_DIR: &str = "/home/frappe/frappe-bench/sites/.omz/jobs";
const POLL: Duration = Duration::from_secs(3);
/// How long the backend container may take to accept commands after a start.
const READY_LIMIT: Duration = Duration::from_secs(600);

/// What a step left behind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct JobOutput {
    pub(crate) success: bool,
    /// The end of its output.
    pub(crate) log: String,
}

/// The runtime of the server config and the ERP service in it.
#[derive(Debug, Clone)]
pub(crate) struct Place {
    runtime: Runtime,
    kind: RuntimeKind,
}

impl Place {
    pub(crate) fn new(config: &Config) -> Self {
        let runtime = Runtime::from_config(config);
        Self {
            kind: runtime.kind(),
            runtime,
        }
    }

    pub(crate) fn is_k3s(&self) -> bool {
        self.kind == RuntimeKind::K3s
    }

    pub(crate) fn spec(&self, secrets: &Secrets) -> ServiceSpec {
        spec(secrets, self.kind)
    }

    /// Starts the service, or keeps it when it already runs with the same spec.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn up(&self, secrets: &Secrets) -> Result<()> {
        self.runtime
            .ensure(&self.spec(secrets), Policy::IfChanged)
            .await
            .map(drop)
            .map_err(|error| runtime_error(&error))
    }

    /// Stops every process and keeps the data.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn down(&self, secrets: &Secrets) -> Result<()> {
        self.runtime
            .stop(&self.spec(secrets))
            .await
            .map_err(|error| runtime_error(&error))
    }

    /// Removes the processes; the volumes and their data stay.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn remove(&self, secrets: &Secrets) -> Result<()> {
        self.runtime
            .remove(&self.spec(secrets))
            .await
            .map_err(|error| runtime_error(&error))
    }

    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn health(&self, secrets: &Secrets) -> Health {
        self.runtime
            .health(&self.spec(secrets))
            .await
            .unwrap_or(Health::Missing)
    }

    /// Runs `argv` in the backend container.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn exec(&self, argv: &[&str], input: Option<&[u8]>) -> Result<String> {
        let out = self
            .runtime
            .exec(target(BACKEND), argv, input)
            .await
            .map_err(|error| runtime_error(&error))?;
        checked(&out, argv.first().copied().unwrap_or("command"))
    }

    /// Runs `argv` in the backend container and answers what it wrote, byte for byte.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn exec_bytes(&self, argv: &[&str]) -> Result<Vec<u8>> {
        let out = self
            .runtime
            .exec(target(BACKEND), argv, None)
            .await
            .map_err(|error| runtime_error(&error))?;
        if out.success() {
            return Ok(out.stdout);
        }
        Err(refused(&out, argv.first().copied().unwrap_or("command")))
    }

    /// The last `lines` lines of `process`, one of [`PROCESSES`].
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn logs(&self, process: &str, lines: u32) -> String {
        let container = format!("erp-{process}");
        self.runtime.logs(target(&container), lines).await
    }

    /// Waits until the backend container takes commands.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn wait_ready(&self) -> Result<()> {
        let deadline = Instant::now() + READY_LIMIT;
        loop {
            if self.exec(&["true"], None).await.is_ok() {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(slow("start"));
            }
            sleep(POLL).await;
        }
    }

    /// Runs the step `omz-erp <args>` detached in the backend container,
    /// and follows it until it ends or `limit` passes. The step id names its log and exit status files.
    /// A status check that fails, such as a `podman exec` that hangs on a loaded machine, is tried again
    /// until `limit`: the step itself keeps running.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn job(&self, id: &str, args: &[&str], limit: Duration) -> Result<JobOutput> {
        let mut command = vec!["omz-erp", "job", id];
        command.extend_from_slice(args);
        self.exec(&command, None).await?;
        let deadline = Instant::now() + limit;
        loop {
            sleep(POLL).await;
            match self.exec(&["omz-erp", "job-status", id], None).await {
                Ok(status) => {
                    if let Some(done) = job_output(&status) {
                        return Ok(done);
                    }
                }
                Err(error) if Instant::now() < deadline => {
                    tracing::warn!(job = id, error = %error, "the ERP step's status did not answer; asking again");
                }
                Err(error) => return Err(error),
            }
            if Instant::now() >= deadline {
                return Err(slow(args.first().copied().unwrap_or("step")));
            }
        }
    }

    /// Writes `content` to `path` in the sites volume, readable by the ERP user only.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn put_file(&self, path: &str, content: &[u8]) -> Result<()> {
        self.exec(&["omz-erp", "put", path], Some(content))
            .await
            .map(drop)
    }

    /// Reads and deletes `path` in the sites volume.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) async fn take_file(&self, path: &str) -> Result<String> {
        self.exec(&["omz-erp", "take", path], None).await
    }
}

fn target(container: &str) -> Target<'_> {
    Target {
        service: SERVICE,
        container,
    }
}

/// `done <code>` on the first line once the step ended, then the end of its log.
pub(crate) fn job_output(status: &str) -> Option<JobOutput> {
    let (first, log) = status.split_once('\n').unwrap_or((status, ""));
    let code = first.trim().strip_prefix("done ")?;
    Some(JobOutput {
        success: code.trim() == "0",
        log: log.to_owned(),
    })
}

fn checked(out: &Output, what: &str) -> Result<String> {
    if out.success() {
        return Ok(out.text());
    }
    Err(refused(out, what))
}

fn refused(out: &Output, what: &str) -> Error {
    let all = [out.stdout.as_slice(), out.stderr.as_slice()].concat();
    failed(what, &tail_lines(&String::from_utf8_lossy(&all)))
}

/// The configuration every `ERPNext` process reads.
pub(crate) fn env() -> Vec<(String, String)> {
    [
        ("OMZ_ERP_SITE", SITE.to_owned()),
        ("OMZ_ERP_DB_HOST", "127.0.0.1".to_owned()),
        ("OMZ_ERP_DB_PORT", DB_PORT.to_string()),
        ("OMZ_ERP_REDIS_CACHE", format!("127.0.0.1:{CACHE_PORT}")),
        ("OMZ_ERP_REDIS_QUEUE", format!("127.0.0.1:{QUEUE_PORT}")),
        ("OMZ_ERP_BACKEND_PORT", BACKEND_PORT.to_string()),
        ("OMZ_ERP_HTTP_PORT", HTTP_PORT.to_string()),
        ("OMZ_ERP_WORKERS", "2".to_owned()),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), value))
    .collect()
}

fn secret_env(secrets: &Secrets) -> Vec<(String, Secret)> {
    vec![
        (
            "OMZ_ERP_DB_ROOT_PASSWORD".to_owned(),
            Secret::new(secrets.db_root.clone()),
        ),
        (
            "OMZ_ERP_REDIS_PASSWORD".to_owned(),
            Secret::new(secrets.redis.clone()),
        ),
        (
            "OMZ_ERP_ADMIN_PASSWORD".to_owned(),
            Secret::new(secrets.admin.clone()),
        ),
    ]
}

fn mount(volume: &str, path: &str) -> Mount {
    Mount {
        volume: volume.to_owned(),
        path: path.to_owned(),
    }
}

/// Whether a Redis keeps its data across restarts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Keep {
    Data,
    Nothing,
}

fn redis_script(port: u16, keep: Keep) -> String {
    let persistence = if keep == Keep::Data {
        r"dir /data\nappendonly yes\n"
    } else {
        r#"save \"\"\nappendonly no\nmaxmemory 256mb\nmaxmemory-policy allkeys-lru\n"#
    };
    format!(
        r#"printf "bind 127.0.0.1\nport {port}\nrequirepass %s\n{persistence}" "$REDIS_PASSWORD" > /tmp/redis.conf; exec redis-server /tmp/redis.conf"#
    )
}

/// MariaDB, on the pod's loopback. It has no readiness probe: K3s probes the pod's address, where MariaDB
/// does not listen, so a TCP probe would keep the pod from ever being ready. The backend waits for MariaDB itself,
/// and the front end's probe says when the ERP answers.
fn database(secrets: &Secrets) -> Container {
    let mut db = Container::new("erp-db", images::ERP_MARIADB);
    db.args = [
        "--port=8583",
        "--bind-address=127.0.0.1",
        "--character-set-server=utf8mb4",
        "--collation-server=utf8mb4_unicode_ci",
        "--skip-character-set-client-handshake",
        "--skip-innodb-read-only-compressed",
    ]
    .map(str::to_owned)
    .to_vec();
    db.secret_env = vec![(
        "MARIADB_ROOT_PASSWORD".to_owned(),
        Secret::new(secrets.db_root.clone()),
    )];
    db.mounts = vec![mount("omz-erp-db", "/var/lib/mysql")];
    db.memory_mib = Some(1536);
    db
}

fn redis(secrets: &Secrets, name: &str, port: u16, keep: Keep) -> Container {
    let mut container = Container::new(name, images::REDIS);
    container.args = vec!["sh".to_owned(), "-euc".to_owned(), redis_script(port, keep)];
    container.secret_env = vec![(
        "REDIS_PASSWORD".to_owned(),
        Secret::new(secrets.redis.clone()),
    )];
    if keep == Keep::Data {
        container.mounts = vec![mount("omz-erp-redis", "/data")];
    }
    container.memory_mib = Some(512);
    container
}

/// The ERP service. Every process listens on the pod's loopback, and only the web front faces out.
/// With podman it is on the host's loopback. With K3s it is on the pod address, where the cluster Service
/// reaches it.
pub(crate) fn spec(secrets: &Secrets, kind: RuntimeKind) -> ServiceSpec {
    let mut containers = vec![
        database(secrets),
        redis(secrets, "erp-cache", CACHE_PORT, Keep::Nothing),
        redis(secrets, "erp-queue", QUEUE_PORT, Keep::Data),
    ];
    let mut variables = env();
    let front = match kind {
        RuntimeKind::Podman => "127.0.0.1",
        RuntimeKind::K3s => "0.0.0.0",
    };
    variables.push(("OMZ_ERP_LISTEN".to_owned(), front.to_owned()));
    for (process, command, memory) in [
        ("backend", "backend", 2048),
        ("websocket", "websocket", 512),
        ("worker", "queue", 2048),
        ("scheduler", "scheduler", 512),
        ("frontend", "frontend", 256),
    ] {
        let mut container = Container::new(&format!("erp-{process}"), images::ERP);
        container.args = vec!["omz-erp".to_owned(), command.to_owned()];
        container.env.clone_from(&variables);
        container.secret_env = secret_env(secrets);
        container.mounts = vec![
            mount("omz-erp-sites", &format!("{BENCH}/sites")),
            mount("omz-erp-logs", &format!("{BENCH}/logs")),
        ];
        container.memory_mib = Some(memory);
        if process == "frontend" {
            container.readiness = Some(Probe::Tcp { port: HTTP_PORT });
        }
        containers.push(container);
    }
    ServiceSpec {
        name: SERVICE.to_owned(),
        hostname: None,
        host_network: true,
        containers,
        ports: vec![Port {
            name: "http".to_owned(),
            port: HTTP_PORT,
            host_port: None,
        }],
        volumes: [
            ("omz-erp-db", 20),
            ("omz-erp-redis", 1),
            ("omz-erp-sites", 20),
            ("omz-erp-logs", 1),
        ]
        .map(|(name, size_gib)| Volume {
            name: name.to_owned(),
            size_gib,
        })
        .to_vec(),
        host_aliases: Vec::new(),
    }
}

/// The last lines of `text`, for error messages.
pub(crate) fn tail_lines(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(5);
    lines.get(start..).unwrap_or_default().join("\n")
}

pub(crate) fn failed(what: &str, output: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "erp_runtime_failed",
        message: if output.is_empty() {
            format!("the ERP could not {what}")
        } else {
            format!("the ERP could not {what}: {output}")
        },
        hint: "Read erp.admin_logs for the process that failed, fix the cause, then retry.",
    }
}

fn slow(what: &str) -> Error {
    Error::Domain {
        status: StatusCode::GATEWAY_TIMEOUT,
        code: "erp_job_timeout",
        message: format!("the ERP step {what} did not finish in time"),
        hint: "Read erp.admin_logs (process backend), then retry.",
    }
}

fn runtime_error(error: &RuntimeError) -> Error {
    tracing::warn!(error = %error.chain(), "the ERP runtime failed");
    failed("finish a runtime step", &error.chain())
}

#[cfg(test)]
mod tests {
    use omz_core::config::RuntimeKind;
    use omz_runtime::{Output, Probe, images};

    use super::{
        HTTP_PORT, Keep, PROCESSES, SERVICE, backups_dir, checked, env, failed, job_output, redis,
        redis_script, spec, tail_lines,
    };
    use crate::store::Secrets;

    fn secrets() -> Secrets {
        Secrets {
            db_root: "root-pw".to_owned(),
            redis: "redis-pw".to_owned(),
            admin: "admin-pw".to_owned(),
            hook: "hook".to_owned(),
            service_key: None,
            sso: None,
        }
    }

    #[test]
    fn one_pod_runs_everything_on_its_loopback() {
        let found = spec(&secrets(), RuntimeKind::Podman);
        assert_eq!(found.name, SERVICE);
        assert!(found.host_network);
        let names: Vec<&str> = found.containers.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names.len(), PROCESSES.len());
        for process in PROCESSES {
            assert!(
                names.contains(&format!("erp-{process}").as_str()),
                "{process}"
            );
        }
        let db = &found.containers[0];
        assert_eq!(db.image, images::ERP_MARIADB);
        assert!(db.args.contains(&"--bind-address=127.0.0.1".to_owned()));
        assert_eq!(db.readiness, None);
        assert_eq!(db.secret_env[0].1.expose(), "root-pw");
    }

    #[test]
    fn the_web_front_listens_on_the_pod_loopback() {
        let found = spec(&secrets(), RuntimeKind::Podman);
        let front = found
            .containers
            .iter()
            .find(|c| c.name == "erp-frontend")
            .unwrap();
        assert_eq!(front.image, images::ERP);
        assert_eq!(front.args, ["omz-erp", "frontend"]);
        assert_eq!(front.readiness, Some(Probe::Tcp { port: HTTP_PORT }));
        assert!(
            front
                .env
                .contains(&("OMZ_ERP_LISTEN".to_owned(), "127.0.0.1".to_owned()))
        );
        assert!(
            front
                .secret_env
                .iter()
                .all(|(key, _)| key.starts_with("OMZ_ERP_"))
        );
        assert_eq!(found.ports[0].port, HTTP_PORT);
        assert_eq!(found.volumes.len(), 4);
        let text = serde_json::to_string(&found).unwrap();
        assert!(
            !text.contains("root-pw") && !text.contains("redis-pw"),
            "{text}"
        );
        let k3s = spec(&secrets(), RuntimeKind::K3s);
        let front = k3s
            .containers
            .iter()
            .find(|c| c.name == "erp-frontend")
            .unwrap();
        assert!(
            front
                .env
                .contains(&("OMZ_ERP_LISTEN".to_owned(), "0.0.0.0".to_owned()))
        );
        assert_ne!(k3s.fingerprint(), found.fingerprint());
    }

    #[test]
    fn a_command_answers_its_output_or_why_it_failed() {
        let ran = Output {
            code: Some(0),
            stdout: b" erp.local\n".to_vec(),
            stderr: Vec::new(),
        };
        assert_eq!(checked(&ran, "bench").unwrap(), "erp.local");
        let refused = Output {
            code: Some(1),
            stdout: b"erp.local\n".to_vec(),
            stderr: b"Site erp.local does not exist\n".to_vec(),
        };
        let error = checked(&refused, "bench").unwrap_err().to_string();
        assert!(
            error.contains("bench") && error.contains("does not exist"),
            "{error}"
        );
        let killed = Output { code: None, ..ran };
        assert!(checked(&killed, "bench").is_err());
    }

    #[test]
    fn redis_keeps_the_queue_and_not_the_cache() {
        let kept = redis(&secrets(), "erp-queue", 8585, Keep::Data);
        assert_eq!(
            kept.mounts
                .iter()
                .map(|mount| (mount.volume.as_str(), mount.path.as_str()))
                .collect::<Vec<_>>(),
            [("omz-erp-redis", "/data")]
        );
        assert_eq!(
            redis(&secrets(), "erp-cache", 8584, Keep::Nothing).mounts,
            []
        );
        let queue = redis_script(8585, Keep::Data);
        assert!(
            queue.contains("appendonly yes") && queue.contains("port 8585"),
            "{queue}"
        );
        let cache = redis_script(8584, Keep::Nothing);
        assert!(
            cache.contains("appendonly no") && cache.contains("maxmemory"),
            "{cache}"
        );
        assert!(env().contains(&("OMZ_ERP_DB_PORT".to_owned(), "8583".to_owned())));
        assert_eq!(
            backups_dir(),
            "/home/frappe/frappe-bench/sites/erp.local/private/backups"
        );
    }

    #[test]
    fn steps_report_their_end() {
        assert_eq!(job_output("running\nlog"), None);
        assert_eq!(job_output(""), None);
        let done = job_output("done 0\nthe site exists\n").unwrap();
        assert!(done.success);
        assert_eq!(done.log, "the site exists\n");
        let broken = job_output("done 1").unwrap();
        assert!(!broken.success);
        assert_eq!(broken.log, "");
    }

    #[test]
    fn failures_keep_the_last_lines() {
        assert_eq!(tail_lines("a\nb\nc\nd\ne\nf\n"), "b\nc\nd\ne\nf");
        assert_eq!(tail_lines(""), "");
        assert_eq!(failed("start", "").to_string(), "the ERP could not start");
        assert_eq!(
            failed("start", "boom").to_string(),
            "the ERP could not start: boom"
        );
    }
}
