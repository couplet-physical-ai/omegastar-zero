use std::path::Path;

use omz_profile::{DEFAULT_PROFILE, Profile, Profiles, Secret};
use serde::{Deserialize, Serialize};

use crate::server::AppError;

/// The current profile as the web view sees it (`app/src/host.ts`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ProfileView {
    pub(crate) url: String,
    pub(crate) fingerprint: Option<String>,
    pub(crate) api_key: Option<String>,
    pub(crate) setup_token: Option<String>,
    pub(crate) session: Option<String>,
}

fn secret(value: Option<String>) -> Option<Secret> {
    value.filter(|v| !v.is_empty()).map(Secret::from)
}

fn exposed(value: Option<&Secret>) -> Option<String> {
    value.map(|v| v.expose().to_owned())
}

impl From<&Profile> for ProfileView {
    fn from(profile: &Profile) -> Self {
        Self {
            url: profile.url.clone(),
            fingerprint: profile.fingerprint.clone(),
            api_key: exposed(profile.api_key.as_ref()),
            setup_token: exposed(profile.setup_token.as_ref()),
            session: exposed(profile.session.as_ref()),
        }
    }
}

impl From<ProfileView> for Profile {
    fn from(view: ProfileView) -> Self {
        Self {
            url: view.url,
            fingerprint: view.fingerprint.filter(|v| !v.is_empty()),
            api_key: secret(view.api_key),
            setup_token: secret(view.setup_token),
            session: secret(view.session),
        }
    }
}

/// The current profile in the file at `path`, or `None` when the file names no server.
pub(crate) fn load_current(path: &Path) -> Result<Option<Profile>, AppError> {
    let profiles = Profiles::load_from(path)?;
    Ok(profiles
        .current_profile()
        .filter(|profile| !profile.url.is_empty())
        .cloned())
}

/// Replaces the current profile (or creates the default one), keeping every other profile.
pub(crate) fn save_current(path: &Path, profile: Profile) -> Result<(), AppError> {
    let mut profiles = Profiles::load_from(path)?;
    let name = profiles
        .current
        .clone()
        .unwrap_or_else(|| DEFAULT_PROFILE.to_owned());
    profiles.upsert(name, profile);
    Ok(profiles.save_to(path)?)
}

#[cfg(test)]
mod tests {
    use omz_profile::{Profile, Profiles, Secret};

    use super::{ProfileView, load_current, save_current};

    fn view() -> ProfileView {
        ProfileView {
            url: "https://203.0.113.7:7443".to_owned(),
            fingerprint: Some("ab".repeat(32)),
            api_key: Some("omz_k_1".to_owned()),
            setup_token: Some("tok".to_owned()),
            session: Some("omz_s_1".to_owned()),
        }
    }

    #[test]
    fn views_round_trip_through_profiles() {
        let profile = Profile::from(view());
        assert_eq!(profile.session, Some(Secret::new("omz_s_1")));
        assert_eq!(profile.setup_token, Some(Secret::new("tok")));
        assert_eq!(profile.api_key, Some(Secret::new("omz_k_1")));
        assert_eq!(ProfileView::from(&profile), view());
    }

    #[test]
    fn blank_values_become_absent() {
        let profile = Profile::from(ProfileView {
            url: "https://x".to_owned(),
            fingerprint: Some(String::new()),
            api_key: Some(String::new()),
            setup_token: Some(String::new()),
            session: None,
        });
        assert_eq!(
            profile,
            Profile {
                url: "https://x".to_owned(),
                ..Profile::default()
            }
        );
    }

    #[test]
    fn saving_replaces_only_the_current_profile() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("omegastar-zero").join("profiles.toml");
        assert_eq!(load_current(&path).unwrap(), None);

        let mut existing = Profiles::default();
        existing.upsert(
            "other",
            Profile {
                url: "https://other".to_owned(),
                ..Profile::default()
            },
        );
        existing.upsert(
            "work",
            Profile {
                url: "https://old".to_owned(),
                ..Profile::default()
            },
        );
        existing.save_to(&path).unwrap();

        save_current(&path, view().into()).unwrap();
        let saved = Profiles::load_from(&path).unwrap();
        assert_eq!(saved.current.as_deref(), Some("work"));
        assert_eq!(saved.profiles["other"].url, "https://other");
        assert_eq!(
            load_current(&path).unwrap().map(|p| ProfileView::from(&p)),
            Some(view())
        );
    }

    #[test]
    fn a_fresh_file_gets_the_default_profile() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.toml");
        save_current(&path, view().into()).unwrap();
        assert_eq!(
            Profiles::load_from(&path).unwrap().current.as_deref(),
            Some("default")
        );
    }

    #[test]
    fn a_current_profile_without_url_counts_as_none() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profiles.toml");
        let mut profiles = Profiles::default();
        profiles.upsert("default", Profile::default());
        profiles.save_to(&path).unwrap();
        assert_eq!(load_current(&path).unwrap(), None);
    }
}
