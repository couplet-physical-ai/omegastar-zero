#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::process::{self, Command};
    use std::time::{Duration, Instant};

    use omz_core::Config;
    use omz_core::crypto::install_crypto_provider;
    use omz_server::serve;
    use omz_setup::client::{ClientError, fetch_state, health, pinned_client};
    use omz_setup::pairing;
    use omz_setup::state::{Need, StepId};
    use serde_json::{Value, json};
    use tokio::time::{sleep, timeout};

    #[tokio::test]
    #[expect(
        clippy::too_many_lines,
        reason = "one end-to-end walk through setup over pinned TLS"
    )]
    async fn serves_setup_over_pinned_https_until_sigterm() {
        install_crypto_provider();
        let dir = tempfile::tempdir().unwrap();
        let listen = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let mut config = Config {
            listen,
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };

        // The service URLs are given, so preparing needs no K3s node.
        config.keycloak.url = Some("http://192.0.2.10:30900/kc".to_owned());
        config.vault.url = Some("http://192.0.2.10:30901".to_owned());
        config.zulip.url = Some("http://192.0.2.10:30902".to_owned());
        config.runtime.keycloak_health_url =
            Some("http://192.0.2.10:30900/kc/health/ready".to_owned());
        let path = dir.path().join("server.toml");
        let server = tokio::spawn(async move { serve(config, &path).await });

        let deadline = Instant::now() + Duration::from_secs(20);
        let code = loop {
            if let Ok(code) = pairing::load(dir.path()) {
                break code;
            }
            assert!(Instant::now() < deadline, "no pairing code");
            sleep(Duration::from_millis(50)).await;
        };
        assert_eq!(code.p, listen.port());
        assert_eq!(code.t.len(), 43);
        let saved = Config::load(&dir.path().join("server.toml")).unwrap();
        assert_eq!(saved.setup_token.unwrap().expose(), code.t);
        assert!(saved.keycloak.admin_password.is_some());

        let base = format!("https://{listen}");
        let client = pinned_client(&code.f).unwrap();
        let healthy = loop {
            if let Ok(healthy) = health(&client, &base).await {
                break healthy;
            }
            assert!(Instant::now() < deadline, "no answer from {base}");
            sleep(Duration::from_millis(50)).await;
        };
        assert!(healthy.ok);
        assert_eq!(healthy.mode, "setup");

        let anonymous = fetch_state(&client, &base, None).await.unwrap();
        assert_eq!(anonymous.pairing_code, None);
        assert_eq!(anonymous.needs, Some(Need::Database));
        assert_eq!(anonymous.steps[0].id, StepId::Images);
        let holder = fetch_state(&client, &base, Some(&code.t)).await.unwrap();
        assert_eq!(holder.pairing_code.as_deref(), Some(code.encode().as_str()));
        assert!(matches!(
            fetch_state(&client, &base, Some("wrong")).await,
            Err(ClientError::Status { status: 401, .. })
        ));
        let stranger = pinned_client(&"0".repeat(64)).unwrap();
        assert!(matches!(
            health(&stranger, &base).await,
            Err(ClientError::Http(_))
        ));

        let post = |token: Option<&str>, url: &str| {
            let mut request = client
                .post(format!("{base}/api/setup/database"))
                .json(&json!({ "url": url }));
            if let Some(token) = token {
                request = request.header("authorization", format!("Setup {token}"));
            }
            request.send()
        };
        assert_eq!(
            post(None, "postgres://u:p@h/db").await.unwrap().status(),
            401
        );
        let bad = post(Some(&code.t), "nope").await.unwrap();
        assert_eq!(bad.status(), 400);
        let body: Value = bad.json().await.unwrap();
        assert_eq!(body["error"]["code"], json!("invalid_database_url"));

        let kill = Command::new("kill")
            .args(["-TERM", &process::id().to_string()])
            .status()
            .unwrap();
        assert!(kill.success());
        let stopped = timeout(Duration::from_secs(5), server).await;
        assert!(matches!(stopped, Ok(Ok(Ok(())))), "{stopped:?}");
    }
}
