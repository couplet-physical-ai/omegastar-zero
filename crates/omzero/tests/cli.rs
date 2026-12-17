#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::process::{Child, Command, Output, Stdio};
    use std::thread;
    use std::time::{Duration, Instant};

    use omz_core::crypto::install_crypto_provider;
    use serde_json::{Value, json};
    use tokio::time::sleep;

    fn omzero(args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_omzero"))
            .args(args)
            .env_remove("OMZ_CONFIG")
            .output()
            .unwrap()
    }

    #[test]
    fn version_prints_the_crate_version() {
        let output = omzero(&["version"]);
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("omzero {}\n", env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn serve_with_a_broken_config_exits_1() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("server.toml");
        fs::write(&config, "listen = 7\n").unwrap();
        let output = omzero(&["serve", "--config", config.to_str().unwrap()]);
        assert_eq!(output.status.code(), Some(1));
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr.contains("invalid config file"), "{stderr}");
    }

    fn free_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    /// Kills the server when a failed assertion unwinds past it.
    struct Running(Child);

    impl Drop for Running {
        fn drop(&mut self) {
            if let Err(error) = self.0.kill() {
                eprintln!("cannot kill omzero: {error}");
            }
        }
    }

    fn terminate(child: &Child) {
        let status = Command::new("kill")
            .args(["-TERM", &child.id().to_string()])
            .status()
            .unwrap();
        assert!(status.success());
    }

    async fn health(url: &str) -> Value {
        let client = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .build()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(response) = client.get(url).send().await {
                return response.json().await.unwrap();
            }
            assert!(Instant::now() < deadline, "no answer from {url}");
            sleep(Duration::from_millis(100)).await;
        }
    }

    #[tokio::test]
    async fn serve_answers_health_over_tls_and_stops_on_sigterm() {
        install_crypto_provider();
        let dir = tempfile::tempdir().unwrap();
        let port = free_port();
        let config = dir.path().join("server.toml");
        // Fill runtime URLs with test cluster addresses; these server tests do not run K3s.
        fs::write(
            &config,
            format!(
                "listen = \"127.0.0.1:{port}\"\ndata_dir = \"{}\"\n\
                 [runtime]\ndaemon_address = \"127.0.0.1\"\n\
                 keycloak_health_url = \"http://10.43.0.6:9180/kc/health/ready\"\n\
                 [keycloak]\nurl = \"http://10.43.0.6:8180/kc\"\n\
                 [vault]\nurl = \"http://10.43.0.7:8280/vault\"\n\
                 [zulip]\nurl = \"http://10.43.0.8:80\"\n",
                dir.path().display()
            ),
        )
        .unwrap();
        let mut running = Running(
            Command::new(env!("CARGO_BIN_EXE_omzero"))
                .args(["serve", "--config", config.to_str().unwrap()])
                .env_remove("OMZ_DATABASE_URL")
                .env("OMZ_PUBLIC_IP", "none")
                .env("RUST_LOG", "info")
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let child = &mut running.0;
        let stderr = child.stderr.take().unwrap();
        let log = thread::spawn(move || {
            BufReader::new(stderr)
                .lines()
                .map_while(Result::ok)
                .collect::<Vec<_>>()
        });

        let body = health(&format!("https://127.0.0.1:{port}/healthz")).await;
        assert_eq!(body["ok"], json!(true));
        assert_eq!(body["mode"], json!("setup"));
        assert_eq!(body["version"], json!(env!("CARGO_PKG_VERSION")));

        terminate(child);
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "omzero did not stop on SIGTERM");
            // An async sleep lets the client's HTTP/2 connection answer the server's goodbye.
            sleep(Duration::from_millis(100)).await;
        };
        assert!(status.success(), "{status}");
        let log = log.join().unwrap().join("\n");
        assert!(log.contains("fingerprint="), "{log}");
        assert!(log.contains("serving"), "{log}");
        assert!(dir.path().join("tls/cert.pem").exists());
    }
}
