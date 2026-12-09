#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::process::{self, Command};
    use std::time::{Duration, Instant};

    use omz_core::Config;
    use omz_core::crypto::install_crypto_provider;
    use omz_server::serve;
    use serde_json::{Value, json};
    use tokio::time::{sleep, timeout};

    #[tokio::test]
    async fn serves_https_until_sigterm() {
        install_crypto_provider();
        let dir = tempfile::tempdir().unwrap();
        let listen = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let config = Config {
            listen,
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };
        let server = tokio::spawn(serve(config));

        let client = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .build()
            .unwrap();
        let url = format!("https://{listen}/healthz");
        let deadline = Instant::now() + Duration::from_secs(10);
        let body: Value = loop {
            if let Ok(response) = client.get(&url).send().await {
                break response.json().await.unwrap();
            }
            assert!(Instant::now() < deadline, "no answer from {url}");
            sleep(Duration::from_millis(50)).await;
        };
        assert_eq!(body["ok"], json!(true));

        let kill = Command::new("kill")
            .args(["-TERM", &process::id().to_string()])
            .status()
            .unwrap();
        assert!(kill.success());
        let stopped = timeout(Duration::from_secs(5), server).await;
        assert!(matches!(stopped, Ok(Ok(Ok(())))), "{stopped:?}");
    }
}
