//! `server.toml` and the other files setup keeps: what the daemon needs to start the same way again.

use std::fmt;
use std::path::Path;

use omz_core::Config;
use omz_core::config::{Secret, Service};
use serde::{Deserialize, Serialize};
use toml::{Table, Value};

use crate::SetupError;
use crate::files::{random_hex, read_text, setup_token, write_private};

pub const KEYCLOAK_URL: &str = "http://127.0.0.1:8180/kc";
pub const VAULT_URL: &str = "http://127.0.0.1:8280/vault";
pub const ZULIP_URL: &str = "http://127.0.0.1:8380";
const KEYCLOAK_ADMIN: &str = "admin";
const SECRETS_FILE: &str = "secrets.json";

/// Applies `change` to the TOML table in `path` (a missing file is an empty table) and writes it back, mode 0600.
fn edit(path: &Path, change: impl FnOnce(&mut Table)) -> Result<(), SetupError> {
    let mut table: Table = if path.exists() {
        toml::from_str(&read_text(path)?).map_err(|source| SetupError::Toml {
            path: path.to_owned(),
            source,
        })?
    } else {
        Table::new()
    };
    change(&mut table);
    write_private(path, table.to_string().as_bytes())
}

fn set(table: &mut Table, section: Option<&str>, key: &str, value: Value) {
    let target = match section {
        None => table,
        Some(name) => {
            let entry = table
                .entry(name)
                .or_insert_with(|| Value::Table(Table::new()));
            let Some(inner) = entry.as_table_mut() else {
                return;
            };
            inner
        }
    };
    target.insert(key.to_owned(), value);
}

/// What `omzero install` writes: a setup token when there is none, and the port when one is given.
pub fn init(path: &Path, port: Option<u16>, web_dir: Option<&Path>) -> Result<(), SetupError> {
    let config = Config::load(path).map_err(|error| SetupError::Invalid {
        code: "invalid_config",
        message: error.to_string(),
    })?;
    let token = match config.setup_token {
        Some(_) => None,
        None => Some(setup_token()?),
    };
    edit(path, |table| {
        if let Some(token) = token {
            set(table, None, "setup_token", Value::String(token));
        }
        if let Some(port) = port {
            set(
                table,
                None,
                "listen",
                Value::String(format!("0.0.0.0:{port}")),
            );
        }
        if let Some(web_dir) = web_dir {
            set(
                table,
                None,
                "web_dir",
                Value::String(web_dir.display().to_string()),
            );
        }
    })
}

/// Fills in the bundled services' URLs, the generated admin credentials and a setup token where `config` lacks them,
/// and saves what it added to `path`.
pub(crate) fn complete(config: &mut Config, path: &Path) -> Result<(), SetupError> {
    let mut added: Vec<(Option<&str>, &str, String)> = Vec::new();
    if config.setup_token.is_none() {
        let token = setup_token()?;
        config.setup_token = Some(Secret::new(token.as_str()));
        added.push((None, "setup_token", token));
    }
    let services: [(&str, &mut Service, &str, Option<&str>, usize); 3] = [
        (
            "keycloak",
            &mut config.keycloak,
            KEYCLOAK_URL,
            Some(KEYCLOAK_ADMIN),
            24,
        ),
        ("vault", &mut config.vault, VAULT_URL, None, 32),
        ("zulip", &mut config.zulip, ZULIP_URL, None, 0),
    ];
    for (name, service, url, admin, password_bytes) in services {
        if service.url.is_none() {
            service.url = Some(url.to_owned());
            added.push((Some(name), "url", url.to_owned()));
        }
        if let (None, Some(admin)) = (&service.admin_user, admin) {
            service.admin_user = Some(admin.to_owned());
            added.push((Some(name), "admin_user", admin.to_owned()));
        }
        if service.admin_password.is_none() && password_bytes > 0 {
            let password = random_hex(password_bytes)?;
            service.admin_password = Some(Secret::new(password.as_str()));
            added.push((Some(name), "admin_password", password));
        }
    }
    if added.is_empty() {
        return Ok(());
    }
    edit(path, |table| {
        for (section, key, value) in added {
            set(table, section, key, Value::String(value));
        }
    })
}

pub(crate) fn save_database_url(path: &Path, url: &str) -> Result<(), SetupError> {
    edit(path, |table| {
        set(table, None, "database_url", Value::String(url.to_owned()));
    })
}

/// Deletes `domain` from `path`; a file without one stays as it is.
pub(crate) fn remove_domain(path: &Path) -> Result<(), SetupError> {
    edit(path, |table| {
        table.remove("domain");
    })
}

pub(crate) fn save_domain(path: &Path, domain: &str) -> Result<(), SetupError> {
    edit(path, |table| {
        set(table, None, "domain", Value::String(domain.to_owned()));
    })
}

/// Credentials only the containers use, generated once.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Secrets {
    pub(crate) zulip_key: String,
    pub(crate) rabbitmq_password: String,
    pub(crate) redis_password: String,
    pub(crate) memcached_password: String,
}

impl fmt::Debug for Secrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secrets(***)")
    }
}

impl Secrets {
    pub(crate) fn load_or_create(data_dir: &Path) -> Result<Self, SetupError> {
        let path = data_dir.join(SECRETS_FILE);
        if path.exists() {
            return serde_json::from_str(&read_text(&path)?)
                .map_err(|source| SetupError::Json { path, source });
        }
        let secrets = Self {
            zulip_key: random_hex(32)?,
            rabbitmq_password: random_hex(24)?,
            redis_password: random_hex(24)?,
            memcached_password: random_hex(24)?,
        };
        let json = serde_json::to_vec_pretty(&secrets).map_err(|source| SetupError::Json {
            path: path.clone(),
            source,
        })?;
        write_private(&path, &json)?;
        Ok(secrets)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    use omz_core::Config;
    use omz_core::config::Secret;

    use super::{
        KEYCLOAK_URL, Secrets, VAULT_URL, ZULIP_URL, complete, init, save_database_url, save_domain,
    };

    #[test]
    fn complete_fills_and_saves_only_what_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.toml");
        fs::write(
            &path,
            "listen = \"0.0.0.0:7443\"\n[vault]\nadmin_password = \"mine\"\n",
        )
        .unwrap();
        let mut config = Config::load(&path).unwrap();
        complete(&mut config, &path).unwrap();

        assert_eq!(config.keycloak.url.as_deref(), Some(KEYCLOAK_URL));
        assert_eq!(config.keycloak.admin_user.as_deref(), Some("admin"));
        assert_eq!(
            config
                .keycloak
                .admin_password
                .as_ref()
                .unwrap()
                .expose()
                .len(),
            48
        );
        assert_eq!(config.vault.url.as_deref(), Some(VAULT_URL));
        assert_eq!(config.vault.admin_password, Some(Secret::new("mine")));
        assert_eq!(config.zulip.url.as_deref(), Some(ZULIP_URL));
        assert_eq!(config.zulip.admin_user, None);
        assert_eq!(config.zulip.admin_password, None);
        assert!(config.setup_token.is_some());

        let reloaded = Config::load(&path).unwrap();
        assert_eq!(reloaded, config);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let mut again = reloaded.clone();
        complete(&mut again, &path).unwrap();
        assert_eq!(again, reloaded);
    }

    #[test]
    fn init_keeps_the_token_and_sets_the_port() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.toml");
        init(&path, None, None).unwrap();
        let first = Config::load(&path).unwrap();
        assert_eq!(first.listen.port(), 7443);
        assert_eq!(first.web_dir, None);
        init(&path, Some(8443), Some(Path::new("/srv/web"))).unwrap();
        let second = Config::load(&path).unwrap();
        assert_eq!(second.setup_token, first.setup_token);
        assert!(second.setup_token.is_some());
        assert_eq!(second.listen.to_string(), "0.0.0.0:8443");
        assert_eq!(second.web_dir.as_deref(), Some(Path::new("/srv/web")));
        fs::write(&path, "listen = 7\n").unwrap();
        assert!(init(&path, None, None).is_err());
    }

    #[test]
    fn database_and_domain_land_in_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.toml");
        fs::write(&path, "[keycloak]\nurl = \"http://kc\"\n").unwrap();
        save_database_url(&path, "postgres://u:p@db/omz").unwrap();
        save_domain(&path, "work.example.com").unwrap();
        let config = Config::load(&path).unwrap();
        assert_eq!(
            config.database_url,
            Some(Secret::new("postgres://u:p@db/omz"))
        );
        assert_eq!(config.domain.as_deref(), Some("work.example.com"));
        assert_eq!(config.keycloak.url.as_deref(), Some("http://kc"));
        fs::write(&path, "not = [toml").unwrap();
        assert!(save_domain(&path, "x.example.com").is_err());
    }

    #[test]
    fn container_secrets_are_made_once() {
        let dir = tempfile::tempdir().unwrap();
        let first = Secrets::load_or_create(dir.path()).unwrap();
        let second = Secrets::load_or_create(dir.path()).unwrap();
        assert_eq!(first, second);
        assert_ne!(first.redis_password, first.rabbitmq_password);
        assert_eq!(format!("{first:?}"), "Secrets(***)");
        fs::write(dir.path().join("secrets.json"), "{").unwrap();
        assert!(Secrets::load_or_create(dir.path()).is_err());
    }
}
