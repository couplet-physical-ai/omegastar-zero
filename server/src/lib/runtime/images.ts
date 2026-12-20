//! Every image a release runs, pinned in this one place.
//! A release that changes a line here rolls the service out on upgrade:
//! the daemon pulls the new image, recreates the service, waits for it to be healthy and keeps its data.

export const KEYCLOAK = "quay.io/keycloak/keycloak:26.8.2";
export const VAULTWARDEN = "docker.io/vaultwarden/server:1.37.5";
export const ZULIP = "docker.io/zulip/docker-zulip:11.6-0";
export const REDIS = "docker.io/library/redis:8.12.2-alpine";
export const MEMCACHED = "docker.io/library/memcached:1.6.47-alpine";
export const RABBITMQ = "docker.io/library/rabbitmq:4.1.8";
export const JITSI_PROSODY = "ghcr.io/jitsi/prosody:stable-11509-2";
export const JITSI_JICOFO = "ghcr.io/jitsi/jicofo:stable-11509-2";
export const JITSI_JVB = "ghcr.io/jitsi/jvb:stable-11509-2";
export const JITSI_WEB = "ghcr.io/jitsi/web:stable-11509-2";
export const COTURN = "docker.io/coturn/coturn:4.7.0";
/// The Tasks module's engine, started when the module is turned on.
export const KANEO = "ghcr.io/usekaneo/kaneo:2.53.0";
export const ERP = "ghcr.io/couplet-physical-ai/omz-erp:16.63.0-3";
export const ERP_MARIADB = "docker.io/library/mariadb:11.8.10";
/// The Sign module's signing engine, Documenso Community Edition (AGPL-3.0), run unmodified from its official image.
export const DOCUMENSO = "docker.io/documenso/documenso:v2.23.1";
/// Drive's file engine, OpenCloud (Apache-2.0), and Apache Tika (Apache-2.0) beside it for search inside files.
export const OPENCLOUD = "docker.io/opencloudeu/opencloud:9.1.2";
export const TIKA = "docker.io/apache/tika:4.2.0";
/// The CRM module's engine, Twenty (AGPL-3.0), run unmodified from its official image as a server and a worker,
/// with `REDIS` beside it. Pinned by tag like every image here (a `tag@digest` reference does not mount through ctr).
/// `TWENTY_DIGEST` is the multi-arch index digest the tag named when it was pinned, for checking a pulled image.
export const TWENTY = "docker.io/twentycrm/twenty:v2.74.0";
export const TWENTY_DIGEST = "sha256:b31a8ac3a15595c615ba304750915e8750f1566abd13e7361c5e6fa2066ba170";

/// Every bundled image, smallest first so most downloads finish early.
export const BUNDLED: readonly [string, string, string, string, string, string] = [
  MEMCACHED,
  REDIS,
  VAULTWARDEN,
  RABBITMQ,
  KEYCLOAK,
  ZULIP,
];
