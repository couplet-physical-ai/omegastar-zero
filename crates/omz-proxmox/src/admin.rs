//! Hosts, settings and enrollment: what `proxmox:admin` holders change, and the two public enrollment routes.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::future::ready;
use std::net::{IpAddr, SocketAddr};

use axum::Json;
use axum::extract::{ConnectInfo, FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::uri::Authority;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::IntoResponse;
use chrono::{Duration, Utc};
use omz_core::{Actor, AppState, Error, Result, audit};
use serde_json::json;
use url::Url;
use uuid::Uuid;

use crate::api::{ADMIN, READ, not_found};
use crate::enroll::{self, CODE_MINUTES};
use crate::live::live;
use crate::model::{
    EnrollCode, EnrollCodeParams, EnrollRequest, Enrolled, Host, HostAdd, HostTest, Settings,
};
use crate::poller::tell;
use crate::pve::{PORT, Pve, Token, normalize_fingerprint, normalize_url};
use crate::{ProxmoxError, hosts, store};

/// The address the request came from, when the server knows it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Peer(pub(crate) Option<IpAddr>);

impl<S: Send + Sync> FromRequestParts<S> for Peer {
    type Rejection = Infallible;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        ready(Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|info| info.0.ip()),
        )))
    }
}

fn host_header<'a>(headers: &'a HeaderMap, uri: &'a Uri) -> Option<&'a str> {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .or_else(|| uri.authority().map(Authority::as_str))
}

#[utoipa::path(get, path = "/api/v1/proxmox/settings", operation_id = "proxmox.settings_get", tag = "proxmox",
    summary = "The poll interval, alert thresholds and whether alerts notify",
    description = "How often the daemon polls each host (`poll_s`), the CPU, memory and storage shares that alert \
once crossed for `sustain_s` seconds, and whether alerts notify the people holding proxmox:admin. \
Defaults: 5 s, 0.9, 0.9, 0.85, 300 s, on. Needs proxmox:read.",
    responses((status = 200, description = "The settings", body = Settings)))]
pub(crate) async fn settings_get(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Settings>> {
    actor.require(READ)?;
    Ok(Json(store::settings(state.db()?.pool()).await?))
}

/// Refuses values the poller cannot use, naming each one in `error.fields`.
pub(crate) fn check_settings(settings: &Settings) -> Result<()> {
    let share = |value: f64| !(value > 0.0 && value <= 1.0);
    let limits = &settings.thresholds;
    let fields: BTreeMap<String, String> = [
        (
            "poll_s",
            !(2..=300).contains(&settings.poll_s),
            "Use 2 to 300 seconds",
        ),
        ("thresholds.cpu", share(limits.cpu), SHARE),
        ("thresholds.mem", share(limits.mem), SHARE),
        ("thresholds.storage", share(limits.storage), SHARE),
        (
            "thresholds.sustain_s",
            limits.sustain_s > 86_400,
            "Use at most 86400 seconds",
        ),
    ]
    .into_iter()
    .filter(|(_, wrong, _)| *wrong)
    .map(|(field, _, message)| (field.to_owned(), message.to_owned()))
    .collect();
    let Some(first) = fields.values().next() else {
        return Ok(());
    };
    Err(Error::Invalid {
        code: "invalid_settings",
        message: first.clone(),
        fields,
    })
}

const SHARE: &str = "Use a share above 0 and up to 1, such as 0.9";

/// The token fields `proxmox.host_add` needs before it calls the host.
fn check_token(token: &Token) -> Result<()> {
    let fields: BTreeMap<String, String> = [
        (
            "token_id",
            &token.id,
            "A token id, such as omz@pve!omz, is required",
        ),
        ("token_secret", &token.secret, "A token secret is required"),
    ]
    .into_iter()
    .filter(|(_, value, _)| value.is_empty())
    .map(|(field, _, message)| (field.to_owned(), message.to_owned()))
    .collect();
    let Some(first) = fields.values().next() else {
        return Ok(());
    };
    Err(Error::Invalid {
        code: "token_required",
        message: first.clone(),
        fields,
    })
}

#[utoipa::path(put, path = "/api/v1/proxmox/settings", operation_id = "proxmox.settings_put", tag = "proxmox",
    summary = "Change the poll interval, alert thresholds or notifications",
    description = "Replaces the settings: `poll_s` 2 to 300, thresholds as shares above 0 and up to 1, \
`sustain_s` up to 86400, and `notify`. The next poll uses them. Send the whole object, as \
`proxmox.settings_get` returns it. Needs proxmox:admin.",
    request_body = Settings,
    responses((status = 200, description = "The settings", body = Settings)))]
pub(crate) async fn settings_put(
    State(state): State<AppState>,
    actor: Actor,
    Json(settings): Json<Settings>,
) -> Result<Json<Settings>> {
    actor.require(ADMIN)?;
    check_settings(&settings)?;
    let pool = state.db()?.pool();
    store::set_settings(pool, &settings).await?;
    audit::record(
        pool,
        &actor,
        "proxmox.settings_put",
        "proxmox",
        &json!(settings),
    )
    .await?;
    live(&state).wake.notify_one();
    Ok(Json(settings))
}

#[utoipa::path(get, path = "/api/v1/proxmox/hosts", operation_id = "proxmox.host_list", tag = "proxmox",
    summary = "List enrolled Proxmox clusters and standalone hosts",
    description = "Each enrolled cluster or standalone host with its URL, nodes, token id, pinned certificate \
fingerprint, whether the last poll reached it and its last error, who added it and when it was last seen. \
Token secrets are never shown. Needs proxmox:read.",
    responses((status = 200, description = "The hosts", body = [Host])))]
pub(crate) async fn host_list(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Vec<Host>>> {
    actor.require(READ)?;
    let rows = store::hosts(state.db()?.pool()).await?;
    let shared = live(&state);
    let reach = shared.reach();
    Ok(Json(
        rows.iter()
            .map(|row| {
                let mut host = hosts::view(row, reach.get(&row.id));
                let seen = shared
                    .host(row.id)
                    .and_then(|live| live.nodes.values().filter_map(|node| node.last_seen).max());
                host.last_seen = host.last_seen.max(seen);
                host
            })
            .collect(),
    ))
}

#[utoipa::path(post, path = "/api/v1/proxmox/hosts", operation_id = "proxmox.host_add", tag = "proxmox",
    summary = "Add a Proxmox host by hand with an API token",
    description = "Adds a host with a token made on it, as `{url, token_id, token_secret, fingerprint?}`. The daemon \
connects first and finds the cluster and its nodes; one host per cluster is enough. Without `fingerprint`, a \
certificate the system does not trust is pinned as first seen. Errors: host_unreachable, fingerprint_mismatch, \
token_invalid. `proxmox.enroll_code` is the one-command way. Needs proxmox:admin.",
    request_body = HostAdd,
    responses((status = 201, description = "The host", body = Host)))]
pub(crate) async fn host_add(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<HostAdd>,
) -> Result<(StatusCode, Json<Host>)> {
    actor.require(ADMIN)?;
    let url = normalize_url(&body.url).map_err(|error| error.on_field("url"))?;
    let token = Token {
        id: body.token_id.trim().to_owned(),
        secret: body.token_secret.trim().to_owned(),
    };
    check_token(&token)?;
    let fingerprint = hosts::pin_for(&url, body.fingerprint.as_deref())
        .await
        .map_err(|error| error.on_field("fingerprint"))?;
    let checked = hosts::check(&[url], fingerprint.as_deref(), &token).await?;
    let pool = state.db()?.pool();
    let new = hosts::record(pool, &checked, &token, &[], actor.person()).await?;
    let mut tx = pool.begin().await?;
    let row = store::save_host(&mut tx, &new).await?;
    audit::record(
        &mut *tx,
        &actor,
        "proxmox.host_add",
        &format!("proxmox_host:{}", row.id),
        &json!({"url": row.url, "cluster": row.cluster, "nodes": row.nodes}),
    )
    .await?;
    tx.commit().await?;
    live(&state).wake.notify_one();
    Ok((StatusCode::CREATED, Json(hosts::view(&row, None))))
}

#[utoipa::path(delete, path = "/api/v1/proxmox/hosts/{id}", operation_id = "proxmox.host_remove", tag = "proxmox",
    summary = "Stop monitoring a cluster or host",
    description = "Forgets the host, its token and its open alerts; its nodes and guests leave the overview at once. \
The user and token stay on the Proxmox side: run `enroll.sh --remove` there as root to delete them. \
Needs proxmox:admin.",
    params(("id" = Uuid, Path, description = "Host id")),
    responses((status = 204, description = "Removed")))]
pub(crate) async fn host_remove(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let pool = state.db()?.pool();
    if !store::delete_host(pool, id).await? {
        return Err(not_found("Proxmox host"));
    }
    audit::record(
        pool,
        &actor,
        "proxmox.host_remove",
        &format!("proxmox_host:{id}"),
        &json!({}),
    )
    .await?;
    let shared = live(&state);
    let changes = shared.retain(&store::hosts(pool).await?);
    tell(&state, pool, &changes, &store::settings(pool).await?).await;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/proxmox/hosts/{id}/test", operation_id = "proxmox.host_test", tag = "proxmox",
    summary = "Check that the daemon reaches a host with its token and pin",
    description = "Connects to the enrolled address with the stored token and pinned fingerprint, then reads the \
version and the cluster's nodes. Answers `ok` with what it found, or the error code (host_unreachable, \
fingerprint_mismatch, token_invalid, pve_error) and message. Changes nothing. Needs proxmox:admin.",
    params(("id" = Uuid, Path, description = "Host id")),
    extensions(("x-omz-read-only" = json!(true))),
    responses((status = 200, description = "What the test found", body = HostTest)))]
pub(crate) async fn host_test(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<HostTest>> {
    actor.require(ADMIN)?;
    let pool = state.db()?.pool();
    let row = store::host(pool, id)
        .await?
        .ok_or_else(|| not_found("Proxmox host"))?;
    let token = hosts::token(pool, &row).await?;
    let tested = match Pve::new(normalize_url(&row.url)?, row.fingerprint.as_deref(), &token) {
        Ok(pve) => hosts::discover(&pve).await,
        Err(error) => Err(error),
    };
    Ok(Json(match tested {
        Ok(found) => HostTest {
            ok: true,
            nodes: found.names(),
            version: Some(found.version),
            cluster: found.cluster,
            error_code: None,
            error: None,
        },
        Err(error) => HostTest {
            ok: false,
            version: None,
            cluster: None,
            nodes: Vec::new(),
            error_code: Some(error.code().to_owned()),
            error: Some(error.chain()),
        },
    }))
}

#[utoipa::path(post, path = "/api/v1/proxmox/enroll-codes", operation_id = "proxmox.enroll_code", tag = "proxmox",
    summary = "Make a one-time code and the command that enrolls a Proxmox host",
    description = "A code that works once for 30 minutes, and `command`, the one line to run as root on any node: \
it fetches `enroll.sh` from this server, makes a read-only OMZMonitor role, user and token there, and sends \
them back with the node's certificate fingerprint. Enrolling one node of a cluster adds every node. Without a \
domain the command pins this server's certificate. Pass `address` when the nodes reach this server at another \
address than the one you call it at. Needs proxmox:admin.",
    params(EnrollCodeParams),
    responses((status = 201, description = "The code", body = EnrollCode)))]
pub(crate) async fn enroll_code(
    State(state): State<AppState>,
    actor: Actor,
    headers: HeaderMap,
    uri: Uri,
    Query(params): Query<EnrollCodeParams>,
) -> Result<(StatusCode, Json<EnrollCode>)> {
    actor.require(ADMIN)?;
    let host = host_header(&headers, &uri);
    let base = enroll::base(&state, host, params.address.as_deref())
        .map_err(|error| error.on_field("address"))?;
    let code = enroll::new_code()?;
    let expires_at = Utc::now() + Duration::minutes(CODE_MINUTES);
    let pool = state.db()?.pool();
    store::insert_code(pool, &enroll::code_hash(&code), actor.person(), expires_at).await?;
    audit::record(
        pool,
        &actor,
        "proxmox.enroll_code",
        "proxmox",
        &json!({"expires_at": expires_at}),
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(EnrollCode {
            command: enroll::command(&base, &code),
            code,
            expires_at,
        }),
    ))
}

#[utoipa::path(get, path = "/api/v1/proxmox/enroll.sh", operation_id = "proxmox.enroll_script", tag = "proxmox",
    summary = "The enroll script that Proxmox nodes run",
    description = "The bash script the enrollment command pipes to `bash -s -- <code>` on a Proxmox VE 8 or 9 node. \
It needs no sign-in, holds no secret, and points back at this server with its pin. Read it before you run it. \
`--remove` deletes the user, token and role it made.",
    responses((status = 200, content_type = "text/x-shellscript", description = "The script", body = String)))]
pub(crate) async fn enroll_script(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<impl IntoResponse> {
    let base = enroll::base(&state, host_header(&headers, &uri), None)?;
    Ok((
        [(header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8")],
        enroll::script(&base),
    ))
}

/// The addresses to try for an enrolling node: the one it sent, then the one its request came from.
fn enroll_urls(sent: Option<&str>, peer: Option<IpAddr>) -> Result<Vec<Url>, ProxmoxError> {
    let mut urls = Vec::new();
    if let Some(sent) = sent.filter(|s| !s.trim().is_empty()) {
        urls.push(normalize_url(sent)?);
    }
    if let Some(ip) = peer {
        let from_peer = match ip {
            IpAddr::V4(v4) => format!("https://{v4}:{PORT}"),
            IpAddr::V6(v6) => format!("https://[{v6}]:{PORT}"),
        };
        let url = normalize_url(&from_peer)?;
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    Ok(urls)
}

#[utoipa::path(post, path = "/api/v1/proxmox/enroll", operation_id = "proxmox.enroll", tag = "proxmox",
    summary = "Enroll a Proxmox node with a one-time code",
    description = "What `enroll.sh` sends from the node: the code, the token it made, the node's certificate \
fingerprint, its name and cluster, and every node's fingerprint. The code is the only credential and is used up. \
The daemon connects back before it saves anything. Errors: code_expired, host_unreachable, fingerprint_mismatch, \
token_invalid.",
    request_body = EnrollRequest,
    responses((status = 201, description = "Enrolled", body = Enrolled)))]
pub(crate) async fn enroll(
    State(state): State<AppState>,
    Peer(peer): Peer,
    Json(body): Json<EnrollRequest>,
) -> Result<(StatusCode, Json<Enrolled>)> {
    let pool = state.db()?.pool();
    let hash = enroll::code_hash(&body.code);
    let Some(made_by) = store::live_code(pool, &hash).await? else {
        return Err(ProxmoxError::CodeExpired.into());
    };
    let fingerprint =
        normalize_fingerprint(&body.fingerprint).map_err(|error| error.on_field("fingerprint"))?;
    let token = Token {
        id: body.token_id.clone(),
        secret: body.token_secret.clone(),
    };
    let urls = enroll_urls(body.url.as_deref(), peer).map_err(|error| error.on_field("url"))?;
    let checked = hosts::check(&urls, Some(&fingerprint), &token).await?;
    let new = hosts::record(pool, &checked, &token, &body.nodes, made_by).await?;
    let mut tx = pool.begin().await?;
    let row = store::save_host(&mut tx, &new).await?;
    if !store::use_code(&mut tx, &hash, row.id).await? {
        return Err(ProxmoxError::CodeExpired.into());
    }
    audit::record(
        &mut *tx,
        &Actor::Anonymous,
        "proxmox.enroll",
        &format!("proxmox_host:{}", row.id),
        &json!({"node": body.node, "cluster": row.cluster, "url": row.url, "code_by": made_by}),
    )
    .await?;
    tx.commit().await?;
    live(&state).wake.notify_one();
    Ok((
        StatusCode::CREATED,
        Json(Enrolled {
            host_id: row.id,
            name: row.name,
            cluster: row.cluster,
            nodes: row.nodes,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use omz_core::Error;

    use super::{check_settings, check_token, enroll_urls};
    use crate::model::Settings;
    use crate::pve::Token;

    fn failed(result: omz_core::Result<()>) -> Vec<String> {
        match result {
            Err(Error::Invalid { fields, .. }) => fields.into_keys().collect(),
            other => panic!("expected invalid fields, got {other:?}"),
        }
    }

    #[test]
    fn settings_outside_their_ranges_are_refused() {
        let good = Settings::default();
        assert!(check_settings(&good).is_ok());
        let mut bad = good;
        bad.poll_s = 1;
        assert_eq!(failed(check_settings(&bad)), ["poll_s"]);
        bad = good;
        bad.poll_s = 301;
        assert_eq!(failed(check_settings(&bad)), ["poll_s"]);
        bad = good;
        bad.thresholds.cpu = 0.0;
        assert_eq!(failed(check_settings(&bad)), ["thresholds.cpu"]);
        bad = good;
        bad.thresholds.storage = 1.2;
        assert_eq!(failed(check_settings(&bad)), ["thresholds.storage"]);
        bad = good;
        bad.thresholds.mem = 1.0;
        assert!(check_settings(&bad).is_ok());
        bad.thresholds.sustain_s = 86_401;
        bad.thresholds.mem = 1.5;
        assert_eq!(
            failed(check_settings(&bad)),
            ["thresholds.mem", "thresholds.sustain_s"]
        );
    }

    #[test]
    fn a_host_needs_a_token_id_and_secret() {
        let token = |id: &str, secret: &str| Token {
            id: id.to_owned(),
            secret: secret.to_owned(),
        };
        assert!(check_token(&token("omz@pve!omz", "s")).is_ok());
        assert_eq!(failed(check_token(&token("", "s"))), ["token_id"]);
        assert_eq!(
            failed(check_token(&token("", ""))),
            ["token_id", "token_secret"]
        );
    }

    #[test]
    fn an_enrolling_node_is_tried_where_it_says_then_where_it_called_from() {
        let peer: IpAddr = "10.0.0.11".parse().unwrap();
        let urls = enroll_urls(Some("https://10.0.0.5:8006"), Some(peer)).unwrap();
        let shown: Vec<&str> = urls.iter().map(url::Url::as_str).collect();
        assert_eq!(shown, ["https://10.0.0.5:8006/", "https://10.0.0.11:8006/"]);
        let same = enroll_urls(Some("10.0.0.11"), Some(peer)).unwrap();
        assert_eq!(same.len(), 1);
        assert_eq!(enroll_urls(None, None).unwrap().len(), 0);
        let v6: IpAddr = "fd00::11".parse().unwrap();
        assert_eq!(
            enroll_urls(Some(" "), Some(v6)).unwrap()[0].as_str(),
            "https://[fd00::11]:8006/"
        );
    }
}
