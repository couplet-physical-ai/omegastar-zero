use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::{env, fmt};

use serde::{Deserialize, Deserializer, Serialize};

use crate::{ProfileError, Result};

/// The profile used when neither `OMZ_PROFILE` nor `current` names one.
pub const DEFAULT_PROFILE: &str = "default";

/// The whole profile file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Profiles {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    #[serde(default)]
    pub profiles: BTreeMap<String, Profile>,
}

/// One server. An empty value counts as absent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Profile {
    #[serde(default)]
    pub url: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "blank"
    )]
    pub fingerprint: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "blank"
    )]
    pub api_key: Option<Secret>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "blank"
    )]
    pub setup_token: Option<Secret>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "blank"
    )]
    pub session: Option<Secret>,
}

fn blank<'de, D: Deserializer<'de>, T: From<String>>(d: D) -> Result<Option<T>, D::Error> {
    let value = String::deserialize(d)?;
    Ok(Some(value).filter(|v| !v.is_empty()).map(T::from))
}

/// A credential that never shows up in `Debug` output.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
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

impl From<String> for Secret {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(***)")
    }
}

/// The `OMZ_*` variables that win over the file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Overrides {
    pub profile: Option<String>,
    pub url: Option<String>,
    pub api_key: Option<Secret>,
    pub fingerprint: Option<String>,
}

impl Overrides {
    /// Reads `OMZ_PROFILE`, `OMZ_URL`, `OMZ_API_KEY` and `OMZ_FINGERPRINT`; empty values count as unset.
    pub fn from_env() -> Self {
        let var = |name| env::var(name).ok().filter(|v: &String| !v.is_empty());
        Self {
            profile: var("OMZ_PROFILE"),
            url: var("OMZ_URL"),
            api_key: var("OMZ_API_KEY").map(Secret::from),
            fingerprint: var("OMZ_FINGERPRINT"),
        }
    }
}

/// The profile a command runs with, after overrides.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub name: String,
    pub profile: Profile,
}

/// `$XDG_CONFIG_HOME/omegastar-zero/profiles.toml`, else `~/.config/omegastar-zero/profiles.toml`.
pub fn default_path() -> Result<PathBuf> {
    path_from(env::var_os("XDG_CONFIG_HOME"), env::var_os("HOME"))
}

/// [`default_path`] for given values of `XDG_CONFIG_HOME` and `HOME`.
pub fn path_from(
    xdg_config_home: Option<impl Into<PathBuf>>,
    home: Option<impl Into<PathBuf>>,
) -> Result<PathBuf> {
    let config = match (xdg_config_home.map(Into::into), home.map(Into::into)) {
        (Some(xdg), _) if xdg.is_absolute() => xdg,
        (_, Some(home)) => home.join(".config"),
        (Some(_) | None, None) => return Err(ProfileError::NoHome),
    };
    Ok(config.join("omegastar-zero").join("profiles.toml"))
}

impl Profiles {
    /// Reads the file at [`default_path`]; a missing file is an empty one.
    pub fn load() -> Result<Self> {
        Self::load_from(&default_path()?)
    }

    /// Reads `path`; a missing file is an empty one.
    pub fn load_from(path: &Path) -> Result<Self> {
        match fs::read_to_string(path) {
            Ok(text) => toml::from_str(&text).map_err(|source| ProfileError::Parse {
                path: path.to_owned(),
                source,
            }),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(source) => Err(ProfileError::Read {
                path: path.to_owned(),
                source,
            }),
        }
    }

    /// Writes the file at [`default_path`], as [`Profiles::save_to`] does.
    pub fn save(&self) -> Result<()> {
        self.save_to(&default_path()?)
    }

    /// Writes the file with mode 0600, creating its directory; a reader never sees half a file.
    pub fn save_to(&self, path: &Path) -> Result<()> {
        let text = toml::to_string_pretty(self)?;
        let write_error = |source| ProfileError::Write {
            path: path.to_owned(),
            source,
        };
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(write_error)?;
        }
        let temp = path.with_extension("toml.tmp");
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp)
            .and_then(|mut file| file.write_all(text.as_bytes()))
            .and_then(|()| fs::rename(&temp, path))
            .map_err(write_error)
    }

    /// The profile `current` names, or [`DEFAULT_PROFILE`] when `current` is unset.
    pub fn current_profile(&self) -> Option<&Profile> {
        self.profiles
            .get(self.current.as_deref().unwrap_or(DEFAULT_PROFILE))
    }

    /// Adds or replaces profile `name` and makes it the current one.
    pub fn upsert(&mut self, name: impl Into<String>, profile: Profile) {
        let name = name.into();
        self.profiles.insert(name.clone(), profile);
        self.current = Some(name);
    }

    /// Name of the profile in use: the override, else `current`, else [`DEFAULT_PROFILE`].
    pub fn current_name<'a>(&'a self, overrides: &'a Overrides) -> &'a str {
        overrides
            .profile
            .as_deref()
            .or(self.current.as_deref())
            .unwrap_or(DEFAULT_PROFILE)
    }

    /// The profile in use with the `OMZ_*` overrides applied.
    /// `OMZ_URL` alone is enough to run without a file.
    pub fn resolve(&self, overrides: &Overrides) -> Result<Resolved> {
        let name = self.current_name(overrides);
        let mut profile = match (self.profiles.get(name), &overrides.url) {
            (Some(profile), _) => profile.clone(),
            (None, Some(_)) => Profile::default(),
            (None, None) if overrides.profile.is_some() || !self.profiles.is_empty() => {
                return Err(ProfileError::UnknownProfile {
                    name: name.to_owned(),
                });
            }
            (None, None) => return Err(ProfileError::NoServer),
        };
        if let Some(url) = &overrides.url {
            url.clone_into(&mut profile.url);
        }
        if overrides.api_key.is_some() {
            profile.api_key.clone_from(&overrides.api_key);
        }
        if overrides.fingerprint.is_some() {
            profile.fingerprint.clone_from(&overrides.fingerprint);
        }
        if profile.url.is_empty() {
            return Err(ProfileError::NoServer);
        }
        Ok(Resolved {
            name: name.to_owned(),
            profile,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::process::Command;
    use std::{env, fs};

    use super::{Overrides, Profile, Profiles, Secret, default_path, path_from};
    use crate::ProfileError;

    fn sample() -> Profiles {
        let mut file = Profiles {
            current: Some("work".into()),
            ..Profiles::default()
        };
        file.profiles.insert(
            "work".into(),
            Profile {
                url: "https://203.0.113.7:7443".into(),
                fingerprint: Some("ab".repeat(32)),
                api_key: Some(Secret::new("omz_k_one")),
                setup_token: None,
                session: Some(Secret::new("omz_s_two")),
            },
        );
        file.profiles.insert(
            "home".into(),
            Profile {
                url: "https://work.example.com".into(),
                ..Profile::default()
            },
        );
        file
    }

    #[test]
    fn round_trip_keeps_every_field_and_writes_0600() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/omegastar-zero/profiles.toml");
        sample().save_to(&path).unwrap();
        assert_eq!(Profiles::load_from(&path).unwrap(), sample());
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert!(!path.with_extension("toml.tmp").exists());
    }

    #[test]
    fn reads_the_contract_example_and_treats_empty_as_unset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.toml");
        fs::write(
            &path,
            "current = \"default\"\n[profiles.default]\nurl = \"https://203.0.113.7:7443\"\n\
             fingerprint = \"\"\napi_key = \"omz_live_x\"\nsetup_token = \"tok\"\n",
        )
        .unwrap();
        let file = Profiles::load_from(&path).unwrap();
        let profile = &file.profiles["default"];
        assert_eq!(profile.fingerprint, None);
        assert_eq!(
            profile.api_key.as_ref().map(Secret::expose),
            Some("omz_live_x")
        );
        assert_eq!(
            profile.setup_token.as_ref().map(Secret::expose),
            Some("tok")
        );
        assert_eq!(file.current.as_deref(), Some("default"));
    }

    #[test]
    fn current_profile_and_upsert() {
        let mut file = sample();
        assert_eq!(
            file.current_profile().unwrap().url,
            "https://203.0.113.7:7443"
        );
        file.current = None;
        assert!(file.current_profile().is_none());
        file.upsert(
            "default",
            Profile {
                url: "https://a.example".into(),
                ..Profile::default()
            },
        );
        assert_eq!(file.current.as_deref(), Some("default"));
        assert_eq!(file.current_profile().unwrap().url, "https://a.example");
        file.upsert(
            "home",
            Profile {
                url: "https://b.example".into(),
                ..Profile::default()
            },
        );
        assert_eq!(file.profiles.len(), 3);
        assert_eq!(file.current_profile().unwrap().url, "https://b.example");
    }

    #[test]
    fn secrets_stay_out_of_debug_output() {
        let shown = format!("{:?}", sample());
        assert!(!shown.contains("omz_k_one"), "{shown}");
        assert!(shown.contains("Secret(***)"), "{shown}");
    }

    #[test]
    fn missing_file_is_empty_and_garbage_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            Profiles::load_from(dir.path()),
            Err(ProfileError::Read { .. })
        ));
        let path = dir.path().join("profiles.toml");
        assert_eq!(Profiles::load_from(&path).unwrap(), Profiles::default());
        fs::write(&path, "current = [").unwrap();
        assert!(matches!(
            Profiles::load_from(&path),
            Err(ProfileError::Parse { .. })
        ));
    }

    #[test]
    fn env_overrides_win_over_the_file() {
        let overrides = Overrides {
            profile: Some("home".into()),
            url: None,
            api_key: Some(Secret::new("omz_k_env")),
            fingerprint: Some("cd".repeat(32)),
        };
        let resolved = sample().resolve(&overrides).unwrap();
        assert_eq!(resolved.name, "home");
        assert_eq!(resolved.profile.url, "https://work.example.com");
        assert_eq!(
            resolved.profile.api_key.as_ref().map(Secret::expose),
            Some("omz_k_env")
        );
        assert_eq!(resolved.profile.fingerprint, Some("cd".repeat(32)));

        let url_only = Overrides {
            url: Some("https://198.51.100.1:7443".into()),
            ..Overrides::default()
        };
        let resolved = sample().resolve(&url_only).unwrap();
        assert_eq!(resolved.name, "work");
        assert_eq!(resolved.profile.url, "https://198.51.100.1:7443");
        assert_eq!(
            resolved.profile.api_key.as_ref().map(Secret::expose),
            Some("omz_k_one")
        );
        assert_eq!(resolved.profile.fingerprint, Some("ab".repeat(32)));
    }

    #[test]
    fn url_alone_runs_without_a_file() {
        let overrides = Overrides {
            url: Some("https://198.51.100.1:7443".into()),
            api_key: Some(Secret::new("omz_k_env")),
            ..Overrides::default()
        };
        let resolved = Profiles::default().resolve(&overrides).unwrap();
        assert_eq!(resolved.name, "default");
        assert_eq!(resolved.profile.url, "https://198.51.100.1:7443");
        assert_eq!(
            resolved.profile.api_key.as_ref().map(Secret::expose),
            Some("omz_k_env")
        );
    }

    #[test]
    fn unknown_or_missing_profiles_are_errors() {
        let named = Overrides {
            profile: Some("nope".into()),
            ..Overrides::default()
        };
        assert!(matches!(
            sample().resolve(&named),
            Err(ProfileError::UnknownProfile { name }) if name == "nope"
        ));
        assert!(matches!(
            Profiles::default().resolve(&named),
            Err(ProfileError::UnknownProfile { .. })
        ));
        assert!(matches!(
            Profiles::default().resolve(&Overrides::default()),
            Err(ProfileError::NoServer)
        ));
        let mut blank = Profiles::default();
        blank.profiles.insert("default".into(), Profile::default());
        assert!(matches!(
            blank.resolve(&Overrides::default()),
            Err(ProfileError::NoServer)
        ));
    }

    /// `std::env::set_var` is unsafe, so the environment cases run in a child copy of this test.
    #[test]
    fn environment_and_default_path() {
        if env::var_os("OMZ_PROFILE_TEST_CHILD").is_none() {
            let dir = tempfile::tempdir().unwrap();
            let status = Command::new(env::current_exe().unwrap())
                .args(["--exact", "file::tests::environment_and_default_path"])
                .env("OMZ_PROFILE_TEST_CHILD", "1")
                .env("XDG_CONFIG_HOME", dir.path())
                .env("OMZ_PROFILE", "home")
                .env("OMZ_URL", "")
                .env("OMZ_API_KEY", "omz_k_env")
                .env("OMZ_FINGERPRINT", "ef".repeat(32))
                .status()
                .unwrap();
            assert!(status.success());
            let saved = dir.path().join("omegastar-zero/profiles.toml");
            assert_eq!(Profiles::load_from(&saved).unwrap(), sample());
            return;
        }
        let overrides = Overrides::from_env();
        assert_eq!(
            overrides,
            Overrides {
                profile: Some("home".into()),
                url: None,
                api_key: Some(Secret::new("omz_k_env")),
                fingerprint: Some("ef".repeat(32)),
            }
        );
        let xdg = PathBuf::from(env::var_os("XDG_CONFIG_HOME").unwrap());
        assert_eq!(
            default_path().unwrap(),
            xdg.join("omegastar-zero/profiles.toml")
        );
        sample().save().unwrap();
        assert_eq!(Profiles::load().unwrap(), sample());
    }

    #[test]
    fn path_prefers_an_absolute_xdg_config_home() {
        let cases = [
            (
                Some("/x"),
                Some("/home/a"),
                Some("/x/omegastar-zero/profiles.toml"),
            ),
            (
                Some("relative"),
                Some("/home/a"),
                Some("/home/a/.config/omegastar-zero/profiles.toml"),
            ),
            (
                None,
                Some("/home/a"),
                Some("/home/a/.config/omegastar-zero/profiles.toml"),
            ),
            (Some("/x"), None, Some("/x/omegastar-zero/profiles.toml")),
            (None, None, None),
        ];
        for (xdg, home, expected) in cases {
            let got = path_from(xdg, home).ok();
            assert_eq!(
                got.as_deref().and_then(|p| p.to_str()),
                expected,
                "{xdg:?} {home:?}"
            );
        }
    }
}
