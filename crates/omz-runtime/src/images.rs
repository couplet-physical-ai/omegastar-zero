//! Every image a release runs, pinned in this one place.
//! A release that changes a line here rolls the service out on upgrade:
//! the daemon pulls the new image, recreates the service, waits for it to be healthy and keeps its data.

pub const KEYCLOAK: &str = "quay.io/keycloak/keycloak:26.8.2";
pub const VAULTWARDEN: &str = "docker.io/vaultwarden/server:1.37.5";
pub const ZULIP: &str = "docker.io/zulip/docker-zulip:11.6-0";
pub const REDIS: &str = "docker.io/library/redis:8.12.2-alpine";
pub const MEMCACHED: &str = "docker.io/library/memcached:1.6.47-alpine";
pub const RABBITMQ: &str = "docker.io/library/rabbitmq:4.1.8";
pub const JITSI_PROSODY: &str = "ghcr.io/jitsi/prosody:stable-11509-2";
pub const JITSI_JICOFO: &str = "ghcr.io/jitsi/jicofo:stable-11509-2";
pub const JITSI_JVB: &str = "ghcr.io/jitsi/jvb:stable-11509-2";
pub const JITSI_WEB: &str = "ghcr.io/jitsi/web:stable-11509-2";
pub const COTURN: &str = "docker.io/coturn/coturn:4.7.0";
/// The Tasks module's engine, started when the module is turned on.
pub const KANEO: &str = "ghcr.io/usekaneo/kaneo:2.53.0";
pub const ERP: &str = "ghcr.io/couplet-physical-ai/omz-erp:16.63.0-3";
pub const ERP_MARIADB: &str = "docker.io/library/mariadb:11.8.10";
/// The Sign module's signing engine, Documenso Community Edition (AGPL-3.0), run unmodified from its official image.
pub const DOCUMENSO: &str = "docker.io/documenso/documenso:v2.23.1";

/// Every bundled image, smallest first so most downloads finish early.
pub const BUNDLED: [&str; 6] = [MEMCACHED, REDIS, VAULTWARDEN, RABBITMQ, KEYCLOAK, ZULIP];

#[cfg(test)]
mod tests {
    use super::BUNDLED;

    #[test]
    fn every_image_is_pinned_to_a_registry_and_a_versioned_tag() {
        for image in BUNDLED {
            let (path, tag) = image.rsplit_once(':').unwrap();
            assert!(path.contains('/'), "{image}");
            assert!(tag.starts_with(|c: char| c.is_ascii_digit()), "{image}");
            assert!(tag != "latest", "{image}");
        }
    }
}
