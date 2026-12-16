use std::net::{AddrParseError, SocketAddr};
use std::path::{Path, PathBuf};
use std::{env, fmt, fs, io};

use serde::Deserialize;

use crate::acme::Acme;
use toml::de;

pub const DEFAULT_PATH: &str = "/etc/omegastar-zero/server.toml";
const DEFAULT_DATA_DIR: &str = "/var/lib/omegastar-zero";

/// The daemon's configuration: `server.toml` first, then `OMZ_*` environment overrides.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub listen: SocketAddr,
    /// PEM certificate chain; when unset with `tls_key`, a self-signed pair lives in `data_dir/tls`.
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    pub database_url: Option<Secret>,
    pub setup_token: Option<Secret>,
    /// Public DNS name; unset means the server is reached by IP with a pinned certificate.
    pub domain: Option<String>,
    pub data_dir: PathBuf,
    /// Built web app to serve at `/`; unset serves the API only.
    pub web_dir: Option<PathBuf>,
    pub keycloak: Service,
    pub vault: Service,
    pub zulip: Service,
    pub acme: Acme,
}

/// A bundled service reached over the local network, with its admin credentials.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Service {
    pub url: Option<String>,
    pub admin_user: Option<String>,
    pub admin_password: Option<Secret>,
}

/// A credential that never shows up in `Debug` output or logs.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(***)")
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read {path}")]
    Read {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid config file {path}")]
    Parse {
        path: PathBuf,
        #[source]
        source: de::Error,
    },
    #[error("invalid {var}")]
    Env {
        var: &'static str,
        #[source]
        source: AddrParseError,
    },
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: SocketAddr::from(([0, 0, 0, 0], 7443)),
            tls_cert: None,
            tls_key: None,
            database_url: None,
            setup_token: None,
            domain: None,
            data_dir: PathBuf::from(DEFAULT_DATA_DIR),
            web_dir: None,
            keycloak: Service::default(),
            vault: Service::default(),
            zulip: Service::default(),
            acme: Acme::default(),
        }
    }
}

impl Config {
    /// Reads `path` (a missing file means all defaults) and applies the process environment.
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        Self::load_with(path, |var| env::var(var).ok())
    }

    /// Like [`Config::load`], reading overrides from `env` instead of the process environment.
    pub fn load_with(
        path: &Path,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, ConfigError> {
        let text = match fs::read_to_string(path) {
            Ok(text) => text,
            Err(source) if source.kind() == io::ErrorKind::NotFound => String::new(),
            Err(source) => {
                return Err(ConfigError::Read {
                    path: path.to_owned(),
                    source,
                });
            }
        };
        let mut config: Self = toml::from_str(&text).map_err(|source| ConfigError::Parse {
            path: path.to_owned(),
            source,
        })?;
        config.apply_env(env)?;
        Ok(config)
    }

    fn apply_env(&mut self, env: impl Fn(&str) -> Option<String>) -> Result<(), ConfigError> {
        if let Some(listen) = env("OMZ_LISTEN") {
            self.listen = listen.parse().map_err(|source| ConfigError::Env {
                var: "OMZ_LISTEN",
                source,
            })?;
        }
        set_path(&mut self.tls_cert, env("OMZ_TLS_CERT"));
        set_path(&mut self.tls_key, env("OMZ_TLS_KEY"));
        set_secret(&mut self.database_url, env("OMZ_DATABASE_URL"));
        set_secret(&mut self.setup_token, env("OMZ_SETUP_TOKEN"));
        set(&mut self.domain, env("OMZ_DOMAIN"));
        if let Some(dir) = env("OMZ_DATA_DIR") {
            self.data_dir = PathBuf::from(dir);
        }
        set_path(&mut self.web_dir, env("OMZ_WEB_DIR"));
        self.keycloak.apply_env("KEYCLOAK", &env);
        self.vault.apply_env("VAULT", &env);
        self.zulip.apply_env("ZULIP", &env);
        self.acme.apply_env(&env);
        Ok(())
    }
}

impl Service {
    fn apply_env(&mut self, name: &str, env: &impl Fn(&str) -> Option<String>) {
        set(&mut self.url, env(&format!("OMZ_{name}_URL")));
        set(&mut self.admin_user, env(&format!("OMZ_{name}_ADMIN_USER")));
        set_secret(
            &mut self.admin_password,
            env(&format!("OMZ_{name}_ADMIN_PASSWORD")),
        );
    }
}

fn set(field: &mut Option<String>, value: Option<String>) {
    if value.is_some() {
        *field = value;
    }
}

fn set_path(field: &mut Option<PathBuf>, value: Option<String>) {
    if let Some(value) = value {
        *field = Some(PathBuf::from(value));
    }
}

fn set_secret(field: &mut Option<Secret>, value: Option<String>) {
    if let Some(value) = value {
        *field = Some(Secret(value));
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    use super::{Config, ConfigError, Secret};

    fn file(text: &str) -> tempfile::NamedTempFile {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(text.as_bytes()).unwrap();
        file
    }

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn missing_file_gives_defaults() {
        let config = Config::load(Path::new("/nonexistent/omz/server.toml")).unwrap();
        assert_eq!(config, Config::default());
    }

    #[test]
    fn file_values_are_read() {
        let file = file(
            r#"
            listen = "127.0.0.1:9000"
            database_url = "postgres://db/omz"
            domain = "work.example.com"
            data_dir = "/srv/omz"
            [keycloak]
            url = "http://127.0.0.1:8080"
            admin_user = "admin"
            admin_password = "pw"
            "#,
        );
        let config = Config::load(file.path()).unwrap();
        assert_eq!(config.listen.to_string(), "127.0.0.1:9000");
        assert_eq!(config.database_url, Some(Secret::new("postgres://db/omz")));
        assert_eq!(config.domain.as_deref(), Some("work.example.com"));
        assert_eq!(config.data_dir, PathBuf::from("/srv/omz"));
        assert_eq!(
            config.keycloak.url.as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert_eq!(config.keycloak.admin_user.as_deref(), Some("admin"));
        assert_eq!(
            config.keycloak.admin_password.as_ref().map(Secret::expose),
            Some("pw")
        );
    }

    #[test]
    fn env_overrides_file() {
        let file = file("listen = \"127.0.0.1:9000\"\ndomain = \"a.example.com\"\n");
        let config = Config::load_with(
            file.path(),
            env(&[
                ("OMZ_LISTEN", "127.0.0.1:9100"),
                ("OMZ_TLS_CERT", "/c.pem"),
                ("OMZ_TLS_KEY", "/k.pem"),
                ("OMZ_DATABASE_URL", "postgres://env/omz"),
                ("OMZ_SETUP_TOKEN", "tok"),
                ("OMZ_DOMAIN", "b.example.com"),
                ("OMZ_DATA_DIR", "/data/omz"),
                ("OMZ_WEB_DIR", "/web"),
                ("OMZ_VAULT_URL", "http://vault"),
                ("OMZ_ZULIP_ADMIN_USER", "zadmin"),
                ("OMZ_KEYCLOAK_ADMIN_PASSWORD", "kpw"),
            ]),
        )
        .unwrap();
        assert_eq!(config.listen.to_string(), "127.0.0.1:9100");
        assert_eq!(config.tls_cert, Some(PathBuf::from("/c.pem")));
        assert_eq!(config.tls_key, Some(PathBuf::from("/k.pem")));
        assert_eq!(config.database_url, Some(Secret::new("postgres://env/omz")));
        assert_eq!(config.setup_token, Some(Secret::new("tok")));
        assert_eq!(config.domain.as_deref(), Some("b.example.com"));
        assert_eq!(config.data_dir, PathBuf::from("/data/omz"));
        assert_eq!(config.web_dir, Some(PathBuf::from("/web")));
        assert_eq!(config.vault.url.as_deref(), Some("http://vault"));
        assert_eq!(config.zulip.admin_user.as_deref(), Some("zadmin"));
        assert_eq!(config.keycloak.admin_password, Some(Secret::new("kpw")));
    }

    #[test]
    fn unset_env_keeps_file_values() {
        let file = file("domain = \"a.example.com\"\n[zulip]\nurl = \"http://z\"\n");
        let config = Config::load_with(file.path(), env(&[])).unwrap();
        assert_eq!(config.domain.as_deref(), Some("a.example.com"));
        assert_eq!(config.zulip.url.as_deref(), Some("http://z"));
    }

    #[test]
    fn bad_values_are_errors() {
        for text in ["listen = 7\n", "unknown_key = 1\n"] {
            let bad = file(text);
            assert!(
                matches!(Config::load(bad.path()), Err(ConfigError::Parse { .. })),
                "{text}"
            );
        }
        let empty = file("");
        assert!(matches!(
            Config::load_with(empty.path(), env(&[("OMZ_LISTEN", "nope")])),
            Err(ConfigError::Env {
                var: "OMZ_LISTEN",
                ..
            })
        ));
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            Config::load(dir.path()),
            Err(ConfigError::Read { .. })
        ));
    }

    #[test]
    fn secrets_stay_out_of_debug_output() {
        let config = Config::load_with(
            Path::new("/nonexistent"),
            env(&[("OMZ_DATABASE_URL", "postgres://u:hunter2@db/omz")]),
        )
        .unwrap();
        let debug = format!("{config:?}");
        assert!(!debug.contains("hunter2"));
        assert!(debug.contains("database_url: Some(Secret(***))"));
        assert_eq!(
            config.database_url.as_ref().map(Secret::expose),
            Some("postgres://u:hunter2@db/omz")
        );
    }
}
