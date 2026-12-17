#[cfg(test)]
mod tests {
    use std::fs;
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Output, Stdio};
    use std::thread;
    use std::time::{Duration, Instant};

    use omz_setup::pairing::{self, PairingCode};

    fn omzero(args: &[&str], config: &Path) -> Output {
        Command::new(env!("CARGO_BIN_EXE_omzero"))
            .args(args)
            .env("OMZ_CONFIG", config)
            .output()
            .unwrap()
    }

    fn config_in(dir: &Path, port: u16) -> PathBuf {
        let path = dir.join("server.toml");
        // Fill runtime URLs with test cluster addresses; these server tests do not run K3s.
        fs::write(
            &path,
            format!(
                "listen = \"127.0.0.1:{port}\"\ndata_dir = \"{}\"\n\
                 [runtime]\ndaemon_address = \"127.0.0.1\"\n\
                 keycloak_health_url = \"http://10.43.0.6:9180/kc/health/ready\"\n\
                 [keycloak]\nurl = \"http://10.43.0.6:8180/kc\"\n\
                 [vault]\nurl = \"http://10.43.0.7:8280/vault\"\n\
                 [zulip]\nurl = \"http://10.43.0.8:80\"\n",
                dir.display()
            ),
        )
        .unwrap();
        path
    }

    #[test]
    fn pair_prints_the_saved_code() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_in(dir.path(), 7443);
        let missing = omzero(&["pair"], &config);
        assert_eq!(missing.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&missing.stderr).contains("no pairing code"));

        let code = PairingCode {
            v: 1,
            h: vec!["203.0.113.7".into()],
            p: 7443,
            t: "tok".into(),
            f: "ab".into(),
        };
        fs::write(pairing::path(dir.path()), code.encode()).unwrap();
        let output = omzero(&["pair"], &config);
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("{}\n", code.encode())
        );
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .contains("https://203.0.113.7:7443/install#t=tok")
        );
    }

    #[test]
    fn install_needs_root() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_in(dir.path(), 7443);
        for args in [&["install", "--yes"][..], &["install", "--watch"][..]] {
            let output = omzero(args, &config);
            assert_eq!(output.status.code(), Some(1), "{args:?}");
            assert!(
                String::from_utf8_lossy(&output.stderr).contains("the installer needs root"),
                "{args:?}"
            );
        }
    }

    struct Running(Child);

    impl Drop for Running {
        fn drop(&mut self) {
            if let Err(error) = self.0.kill() {
                eprintln!("cannot kill omzero: {error}");
            }
        }
    }

    #[test]
    fn status_shows_the_setup_progress_of_the_local_server() {
        let dir = tempfile::tempdir().unwrap();
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let config = config_in(dir.path(), port);
        let _server = Running(
            Command::new(env!("CARGO_BIN_EXE_omzero"))
                .args(["serve", "--config", config.to_str().unwrap()])
                .env_remove("OMZ_DATABASE_URL")
                .env("OMZ_PUBLIC_IP", "203.0.113.7")
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        let stdout = loop {
            let output = omzero(&["status"], &config);
            if output.status.success() {
                break String::from_utf8(output.stdout).unwrap();
            }
            assert!(Instant::now() < deadline, "{output:?}");
            thread::sleep(Duration::from_millis(100));
        };
        let code = pairing::load(dir.path()).unwrap();
        assert!(code.h.first().is_some_and(|host| host == "203.0.113.7"));
        assert!(stdout.contains("mode:     setup"), "{stdout}");
        assert!(
            stdout.contains(&format!("pairing:  {}", code.encode())),
            "{stdout}"
        );
        assert!(stdout.contains("needs:    Database"), "{stdout}");
        assert!(stdout.contains("Download service images"), "{stdout}");
        assert!(
            stdout.contains(&format!("https://127.0.0.1:{port}")),
            "{stdout}"
        );
    }
}
