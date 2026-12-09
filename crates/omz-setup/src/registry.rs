//! Image sizes from the registry, read before pulling so the download shows real progress.

use std::collections::HashMap;
use std::env::consts::ARCH;
use std::time::Duration;

use omz_core::crypto::install_crypto_provider;
use reqwest::header::{ACCEPT, AUTHORIZATION, WWW_AUTHENTICATE};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use tracing::info;
use url::Url;

const MANIFEST_TYPES: &str = "application/vnd.oci.image.index.v1+json, \
    application/vnd.docker.distribution.manifest.list.v2+json, \
    application/vnd.oci.image.manifest.v1+json, \
    application/vnd.docker.distribution.manifest.v2+json";

/// Registry host, repository and tag of an image reference such as `docker.io/library/redis:alpine`.
#[derive(Debug, PartialEq, Eq)]
struct Reference<'a> {
    host: &'a str,
    repository: &'a str,
    tag: &'a str,
}

fn split(reference: &str) -> Option<Reference<'_>> {
    let (host, rest) = reference.split_once('/')?;
    let (repository, tag) = match rest.rsplit_once(':') {
        Some((repository, tag)) if !tag.contains('/') => (repository, tag),
        Some(_) | None => (rest, "latest"),
    };
    let host = if host == "docker.io" {
        "registry-1.docker.io"
    } else {
        host
    };
    Some(Reference {
        host,
        repository,
        tag,
    })
}

/// The token URL from a `WWW-Authenticate: Bearer realm="…",service="…",scope="…"` challenge.
fn token_url(challenge: &str) -> Option<Url> {
    let params = challenge.strip_prefix("Bearer ")?;
    let mut realm = None;
    let mut query = Vec::new();
    for part in params.split(',') {
        let (key, value) = part.trim().split_once('=')?;
        let value = value.trim_matches('"');
        if key == "realm" {
            realm = Some(value);
        } else {
            query.push((key, value));
        }
    }
    Url::parse_with_params(realm?, query).ok()
}

#[derive(Debug, Deserialize)]
struct Token {
    token: Option<String>,
    access_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Manifest {
    #[serde(default)]
    layers: Vec<Blob>,
    #[serde(default)]
    manifests: Vec<Entry>,
}

#[derive(Debug, Deserialize)]
struct Blob {
    digest: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct Entry {
    digest: String,
    platform: Option<Platform>,
}

#[derive(Debug, Deserialize)]
struct Platform {
    architecture: String,
    os: String,
}

/// What a manifest says: the layer sizes of an image, or for a list, the digest of this machine's image.
#[derive(Debug, PartialEq, Eq)]
enum Parsed {
    Layers(HashMap<String, u64>),
    Platform(String),
    Unknown,
}

fn oci_arch(arch: &str) -> &str {
    match arch {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// Layer ids are the first 12 hex digits of the digest, as podman reports them.
fn layer_id(digest: &str) -> String {
    digest
        .trim_start_matches("sha256:")
        .chars()
        .take(12)
        .collect()
}

fn parse_manifest(json: &str, arch: &str) -> Parsed {
    let Ok(manifest) = serde_json::from_str::<Manifest>(json) else {
        return Parsed::Unknown;
    };
    if !manifest.layers.is_empty() {
        return Parsed::Layers(
            manifest
                .layers
                .into_iter()
                .map(|blob| (layer_id(&blob.digest), blob.size))
                .collect(),
        );
    }
    manifest
        .manifests
        .into_iter()
        .find(|entry| {
            entry
                .platform
                .as_ref()
                .is_some_and(|p| p.os == "linux" && p.architecture == oci_arch(arch))
        })
        .map_or(Parsed::Unknown, |entry| Parsed::Platform(entry.digest))
}

/// Fetches one manifest, answering the registry's token challenge for anonymous pulls.
#[cfg_attr(test, mutants::skip)]
async fn fetch(
    client: &Client,
    image: &Reference<'_>,
    reference: &str,
) -> Result<String, reqwest::Error> {
    let url = format!(
        "https://{}/v2/{}/manifests/{reference}",
        image.host, image.repository
    );
    let first = client
        .get(&url)
        .header(ACCEPT, MANIFEST_TYPES)
        .send()
        .await?;
    if first.status() != StatusCode::UNAUTHORIZED {
        return first.error_for_status()?.text().await;
    }
    let Some(token_url) = first
        .headers()
        .get(WWW_AUTHENTICATE)
        .and_then(|value| value.to_str().ok())
        .and_then(token_url)
    else {
        return first.error_for_status()?.text().await;
    };
    let token: Token = client
        .get(token_url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let bearer = token.token.or(token.access_token).unwrap_or_default();
    client
        .get(&url)
        .header(ACCEPT, MANIFEST_TYPES)
        .header(AUTHORIZATION, format!("Bearer {bearer}"))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await
}

/// Compressed layer sizes of `reference` for this machine, by layer id. Empty when the registry does not say.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn layer_sizes(reference: &str) -> HashMap<String, u64> {
    let Some(image) = split(reference) else {
        return HashMap::new();
    };
    install_crypto_provider();
    let Ok(client) = Client::builder().timeout(Duration::from_secs(20)).build() else {
        return HashMap::new();
    };
    let mut target = image.tag.to_owned();
    for _ in 0..2 {
        let parsed = match fetch(&client, &image, &target).await {
            Ok(json) => parse_manifest(&json, ARCH),
            Err(error) => {
                info!(%error, image = reference, "no layer sizes from the registry");
                Parsed::Unknown
            }
        };
        match parsed {
            Parsed::Layers(sizes) => return sizes,
            Parsed::Platform(digest) => target = digest,
            Parsed::Unknown => break,
        }
    }
    HashMap::new()
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{Parsed, Reference, layer_id, parse_manifest, split, token_url};

    #[test]
    fn references_split_into_registry_repository_and_tag() {
        assert_eq!(
            split("docker.io/library/redis:alpine"),
            Some(Reference {
                host: "registry-1.docker.io",
                repository: "library/redis",
                tag: "alpine"
            })
        );
        assert_eq!(
            split("quay.io/keycloak/keycloak:26.8.2"),
            Some(Reference {
                host: "quay.io",
                repository: "keycloak/keycloak",
                tag: "26.8.2"
            })
        );
        assert_eq!(
            split("localhost:5000/omz/app"),
            Some(Reference {
                host: "localhost:5000",
                repository: "omz/app",
                tag: "latest"
            })
        );
        assert_eq!(
            split("registry.example.com/team:x/app"),
            Some(Reference {
                host: "registry.example.com",
                repository: "team:x/app",
                tag: "latest"
            })
        );
        assert_eq!(split("redis"), None);
    }

    #[test]
    fn token_challenges_become_token_urls() {
        let challenge = r#"Bearer realm="https://auth.example.com/token",service="registry.example.com",scope="repository:library/redis:pull""#;
        assert_eq!(
            token_url(challenge).unwrap().as_str(),
            "https://auth.example.com/token?service=registry.example.com&scope=repository%3Alibrary%2Fredis%3Apull"
        );
        assert_eq!(token_url("Basic realm=\"x\""), None);
        assert_eq!(token_url("Bearer service=\"x\""), None);
        assert_eq!(token_url("Bearer nonsense"), None);
    }

    #[test]
    fn image_manifests_give_layer_sizes() {
        let json = r#"{"schemaVersion":2,"config":{"size":5,"digest":"sha256:e43ea683fd34aa"},
          "layers":[{"size":29731993,"digest":"sha256:817807f3c64e0b90b6"},
                    {"size":466,"digest":"sha256:e68d240c2e26ee"}]}"#;
        assert_eq!(
            parse_manifest(json, "x86_64"),
            Parsed::Layers(HashMap::from([
                ("817807f3c64e".to_owned(), 29_731_993),
                ("e68d240c2e26".to_owned(), 466)
            ]))
        );
        assert_eq!(layer_id("sha256:0123456789abcdef"), "0123456789ab");
        assert_eq!(parse_manifest("nope", "x86_64"), Parsed::Unknown);
        assert_eq!(parse_manifest("{}", "x86_64"), Parsed::Unknown);
    }

    #[test]
    fn manifest_lists_point_at_this_machines_image() {
        let json = r#"{"manifests":[
          {"digest":"sha256:arm","platform":{"architecture":"arm64","os":"linux"}},
          {"digest":"sha256:win","platform":{"architecture":"amd64","os":"windows"}},
          {"digest":"sha256:amd","platform":{"architecture":"amd64","os":"linux"}},
          {"digest":"sha256:unk","platform":{"architecture":"unknown","os":"unknown"}}]}"#;
        assert_eq!(
            parse_manifest(json, "x86_64"),
            Parsed::Platform("sha256:amd".into())
        );
        assert_eq!(
            parse_manifest(json, "aarch64"),
            Parsed::Platform("sha256:arm".into())
        );
        assert_eq!(parse_manifest(json, "riscv64"), Parsed::Unknown);
    }
}
