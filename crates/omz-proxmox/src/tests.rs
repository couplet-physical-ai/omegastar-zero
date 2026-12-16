//! Polls replayed from answers recorded on a Proxmox VE 9.3 lab, a fake host behind a pinned certificate,
//! and enrollment end to end on a real database.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::net::{SocketAddr, TcpListener};
use std::str::FromStr;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::Path;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum_server::tls_rustls::RustlsConfig;
use chrono::{DateTime, Duration, TimeZone, Utc};
use omz_core::auth::setup_authenticator;
use omz_core::crypto::{crypto_provider, install_crypto_provider};
use omz_core::{Actor, AppState, Config, Db};
use rcgen::CertifiedKey;
use rustls::ServerConfig;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::types::Json as SqlJson;
use sqlx::{AssertSqlSafe, ConnectOptions};
use tower::ServiceExt;
use uuid::Uuid;

use crate::alerts::Found;
use crate::collect::{Fast, Slow, Slower, fast};
use crate::enroll::spki_pin;
use crate::hosts::discover;
use crate::live::{Event, HostLive, Live, Reach, look, merge_fast};
use crate::model::{AlertKind, Node, NodeStatus, Settings, Severity};
use crate::pve::{
    Conn, DiskEntry, Member, NodeStatus as RawStatus, PoolEntry, Pve, QUICK, Resource, Token,
    normalize_url,
};
use crate::store::HostRow;
use crate::{ProxmoxError, spec};

fn data<T: DeserializeOwned>(fixture: &str) -> T {
    let doc: Value = serde_json::from_str(fixture).unwrap();
    serde_json::from_value(doc["data"].clone()).unwrap()
}

fn row(name: &str, cluster: Option<&str>) -> HostRow {
    HostRow {
        id: Uuid::from_u128(7),
        name: name.to_owned(),
        url: "https://10.0.0.11:8006/".to_owned(),
        cluster: cluster.map(str::to_owned),
        token_id: "omz@pve!omz".to_owned(),
        token_secret: Vec::new(),
        fingerprint: None,
        endpoints: SqlJson(Vec::new()),
        nodes: Vec::new(),
        added_by: None,
        added_at: Utc::now(),
        updated_at: Utc::now(),
        last_seen: None,
        last_error: None,
    }
}

fn lab_poll() -> Fast {
    let statuses = BTreeMap::from([
        (
            "pve-1".to_owned(),
            data::<RawStatus>(include_str!("../fixtures/node_status.json")),
        ),
        (
            "pve-2".to_owned(),
            data::<RawStatus>(include_str!("../fixtures/node_status_2.json")),
        ),
    ]);
    Fast {
        resources: data(include_str!("../fixtures/cluster_resources.json")),
        members: data(include_str!("../fixtures/cluster_status.json")),
        statuses,
    }
}

fn lab() -> (Live, HostLive) {
    let live = Live::default();
    let rows = [row("omzlab", Some("omzlab"))];
    live.retain(&rows);
    let host = live.host(Uuid::from_u128(7)).unwrap();
    (live, host)
}

fn check_pve1(pve1: &Node, at: DateTime<Utc>) {
    assert_eq!(pve1.id, "omzlab/pve-1");
    assert_eq!(pve1.status, NodeStatus::Online);
    assert_eq!(pve1.cpus, Some(2));
    assert_eq!(
        (pve1.mem_used, pve1.mem_total),
        (Some(2_976_468_992), Some(8_114_155_520))
    );
    assert_eq!(pve1.rootfs_total, Some(42_027_126_784));
    assert_eq!(pve1.load, Some(vec![0.40, 0.67, 0.53]));
    assert_eq!(pve1.pve_version.as_deref(), Some("9.3.1"));
    assert_eq!(pve1.kernel.as_deref(), Some("7.0.14-34-pve"));
    assert_eq!(pve1.last_seen, Some(at));
    assert_eq!((pve1.guests_running, pve1.guests_total), (3, 5));
}

#[test]
fn a_cluster_poll_becomes_nodes_guests_and_storage() {
    let (_, mut host) = lab();
    let at = Utc.with_ymd_and_hms(2026, 12, 16, 18, 5, 0).unwrap();
    let events = merge_fast(&mut host, &lab_poll(), at);
    assert!(matches!(events.as_slice(), [Event::Snapshot]));
    assert_eq!(host.reach, Reach::Ok);
    assert_eq!(host.quorate, Some(true));
    check_pve1(&host.nodes["pve-1"], at);
    let loadgen = &host.guests[&101];
    assert_eq!(loadgen.id, "omzlab/101");
    assert_eq!(loadgen.node, "omzlab/pve-1");
    assert_eq!(loadgen.tags, ["lab", "load"]);
    assert_eq!(loadgen.net_in_bps, None, "one sample has no rate yet");
    let stopped = &host.guests[&190];
    assert_eq!(stopped.status, "stopped");
    assert_eq!((stopped.cpu, stopped.mem_used), (None, None));
    assert_eq!(host.guests.len(), 9);
    let tiny = host
        .storage
        .iter()
        .find(|s| s.id == "omzlab/pve-1/tinybk")
        .unwrap();
    assert_eq!((tiny.used, tiny.total), (Some(50_176), Some(88_566_784)));
    assert_eq!(tiny.content, ["backup"]);
    assert_eq!(host.storage.len(), 8, "network zones are not storage");
}

fn bump(fast: &mut Fast, vmid: u32, netin: u64, netout: u64) {
    let res: &mut Resource = fast
        .resources
        .iter_mut()
        .find(|r| r.vmid == Some(vmid))
        .unwrap();
    res.netin = res.netin.map(|n| n + netin);
    res.netout = res.netout.map(|n| n + netout);
}

#[test]
fn guest_rates_come_from_counters_over_ten_seconds() {
    let (_, mut host) = lab();
    let t0 = Utc.with_ymd_and_hms(2026, 12, 16, 18, 5, 0).unwrap();
    let mut fast = lab_poll();
    merge_fast(&mut host, &fast, t0);
    bump(&mut fast, 101, 5_000, 500);
    let early = merge_fast(&mut host, &fast, t0 + Duration::seconds(5));
    assert_eq!(host.guests[&101].net_in_bps, None, "under ten seconds");
    assert!(
        early
            .iter()
            .all(|e| matches!(e, Event::Node(_) | Event::Guest(_)))
    );
    bump(&mut fast, 101, 5_000, 500);
    merge_fast(&mut host, &fast, t0 + Duration::seconds(10));
    assert_eq!(host.guests[&101].net_in_bps, Some(1_000.0));
    assert_eq!(host.guests[&101].net_out_bps, Some(100.0));
    let restarted = fast
        .resources
        .iter_mut()
        .find(|r| r.vmid == Some(101))
        .unwrap();
    restarted.netin = Some(10);
    merge_fast(&mut host, &fast, t0 + Duration::seconds(12));
    assert_eq!(host.guests[&101].net_in_bps, Some(0.0), "a reset counter");
}

#[test]
fn a_standalone_host_is_its_own_quorate_cluster() {
    let live = Live::default();
    live.retain(&[row("pve-3", None)]);
    let mut host = live.host(Uuid::from_u128(7)).unwrap();
    let fast = Fast {
        resources: data(include_str!(
            "../fixtures/cluster_resources_standalone.json"
        )),
        members: data(include_str!("../fixtures/cluster_status_standalone.json")),
        statuses: BTreeMap::new(),
    };
    merge_fast(&mut host, &fast, Utc::now());
    assert_eq!(host.quorate, Some(true));
    let node = &host.nodes["pve-3"];
    assert_eq!(node.id, "pve-3/pve-3");
    assert_eq!(node.last_seen, None, "no node status, so not seen");
    assert!(node.cpu.is_some(), "the resources still carry the CPU");
    assert!(
        host.guests
            .values()
            .any(|g| g.vmid == 390 && g.status == "running")
    );
}

fn kinds(host: &HostLive, settings: &Settings) -> Vec<(AlertKind, String)> {
    look(host, &settings.thresholds)
        .found
        .into_iter()
        .map(|f| (f.kind, f.target))
        .collect()
}

#[test]
fn the_rules_find_offline_nodes_full_storage_and_lost_quorum() {
    let (_, mut host) = lab();
    let mut fast = lab_poll();
    let mut settings = Settings::default();
    merge_fast(&mut host, &fast, Utc::now());
    assert_eq!(kinds(&host, &settings), []);
    settings.thresholds.storage = 0.0005;
    let found = kinds(&host, &settings);
    assert!(found.contains(&(
        AlertKind::StorageFull,
        "storage:omzlab/pve-1/tinybk".to_owned()
    )));
    settings = Settings::default();
    settings.thresholds.cpu = 0.2;
    assert!(
        kinds(&host, &settings).contains(&(AlertKind::CpuHigh, "node:omzlab/pve-1".to_owned()))
    );
    let node: &mut Resource = fast
        .resources
        .iter_mut()
        .find(|r| r.kind == "node" && r.node.as_deref() == Some("pve-2"))
        .unwrap();
    node.status = Some("offline".to_owned());
    let cluster: &mut Member = fast
        .members
        .iter_mut()
        .find(|m| m.kind == "cluster")
        .unwrap();
    cluster.quorate = false;
    merge_fast(&mut host, &fast, Utc::now());
    let found = kinds(&host, &Settings::default());
    assert!(found.contains(&(AlertKind::NodeOffline, "node:omzlab/pve-2".to_owned())));
    assert!(found.contains(&(AlertKind::QuorumLost, "cluster:omzlab".to_owned())));
    assert_eq!(host.nodes["pve-2"].cpu, None);
    let looked = look(&host, &Settings::default().thresholds);
    assert!(
        !looked.kinds.contains(&AlertKind::DiskFailing),
        "no disks read yet"
    );
}

#[test]
fn an_unreachable_host_only_says_so() {
    let (live, _) = lab();
    let id = Uuid::from_u128(7);
    live.apply_fast(id, Ok(lab_poll()), Utc::now());
    live.apply_fast(
        id,
        Err(("host_unreachable", "connect timed out".to_owned())),
        Utc::now(),
    );
    let host = live.host(id).unwrap();
    assert!(host.nodes.values().all(|n| n.status == NodeStatus::Unknown));
    let looked = look(&host, &Settings::default().thresholds);
    assert_eq!(looked.kinds.len(), 1);
    assert_eq!(looked.found[0].kind, AlertKind::HostUnreachable);
    assert!(looked.found[0].message.contains("connect timed out"));
    assert_eq!(live.overview().clusters[0].quorate, None);
}

/// The lab after a minute and a quarter-hour read: a failed backup, a degraded pool,
/// a failing and a worn disk, and 12 pending updates.
fn fed_lab() -> Live {
    let (live, _) = lab();
    let id = Uuid::from_u128(7);
    live.apply_fast(id, Ok(lab_poll()), Utc::now());
    let mut pools: Vec<PoolEntry> = data(include_str!("../fixtures/disks_zfs.json"));
    let degraded = PoolEntry {
        name: "rpool".to_owned(),
        health: Some("DEGRADED".to_owned()),
        ..pools[0].clone()
    };
    pools.push(degraded);
    live.apply_slow(
        id,
        Slow {
            ha: Some(data(include_str!("../fixtures/ha_status.json"))),
            pools: BTreeMap::from([("pve-1".to_owned(), pools)]),
            net: BTreeMap::from([("pve-1".to_owned(), (Some(7_984.2), Some(9_006.7)))]),
            backups: Some(data(include_str!("../fixtures/node_tasks_vzdump.json"))),
        },
    );
    let mut disks: Vec<DiskEntry> = data(include_str!("../fixtures/disks_list.json"));
    disks[1].health = Some("FAILED".to_owned());
    disks[0].wearout = Some(7);
    live.apply_slower(
        id,
        Slower {
            disks: BTreeMap::from([("pve-1".to_owned(), disks)]),
            updates: BTreeMap::from([("pve-1".to_owned(), 12)]),
        },
    );
    live.apply_fast(id, Ok(lab_poll()), Utc::now());
    live
}

#[test]
fn backups_disks_and_pools_feed_their_rules() {
    let live = fed_lab();
    let host = live.host(Uuid::from_u128(7)).unwrap();
    let found = look(&host, &Settings::default().thresholds).found;
    let by_target: BTreeMap<&str, &Found> = found.iter().map(|f| (f.target.as_str(), f)).collect();
    let backup = by_target["guest:omzlab/102"];
    assert_eq!(backup.kind, AlertKind::BackupFailed);
    assert!(backup.message.contains("job errors"));
    assert!(
        !by_target.contains_key("guest:omzlab/103"),
        "103 backed up fine"
    );
    assert_eq!(
        by_target["pool:omzlab/pve-1/rpool"].kind,
        AlertKind::ZfsDegraded
    );
    assert!(!by_target.contains_key("pool:omzlab/pve-1/tank"));
    assert_eq!(
        by_target["disk:omzlab/pve-1:/dev/nvme1n1"].severity,
        Severity::Critical
    );
    let worn = by_target["disk:omzlab/pve-1:/dev/nvme0n1"];
    assert_eq!(worn.severity, Severity::Warning);
    assert!(worn.message.contains("7%"));
}

#[test]
fn a_node_shows_its_extras_and_the_overview_its_totals() {
    let live = fed_lab();
    let detail = live.node_detail("omzlab/pve-1").unwrap();
    assert_eq!(detail.node.updates_pending, Some(12));
    assert_eq!(detail.node.net_in_bps, Some(7_984.2));
    assert_eq!((detail.disks.len(), detail.zfs.len()), (2, 2));
    assert_eq!(detail.guests.len(), 5);
    assert!(detail.ha.iter().any(|h| h.id == "quorum"));
    let overview = live.overview();
    assert_eq!(overview.totals.cpu_total, 4);
    assert_eq!(overview.totals.guests_total, 9);
    assert_eq!(overview.clusters[0].nodes_online, 2);
}

struct FakePve {
    addr: SocketAddr,
    fingerprint: String,
}

const SECRET: &str = "4c1b3f55-8d0e-4c2a-9a51-2f6a3c1d9e70";

fn answer(headers: &HeaderMap, body: &'static str) -> Response {
    let expected = format!("PVEAPIToken=omz@pve!omz={SECRET}");
    if headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) != Some(expected.as_str()) {
        return (
            StatusCode::UNAUTHORIZED,
            "{\"data\":null,\"message\":\"authentication failure\\n\"}",
        )
            .into_response();
    }
    ([(CONTENT_TYPE, "application/json")], body).into_response()
}

fn fake_pve() -> FakePve {
    let CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["pve-1".into()]).unwrap();
    let der = CertificateDer::from(cert.der().to_vec());
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
    let config = ServerConfig::builder_with_provider(Arc::new(crypto_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![der.clone()], key)
        .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route(
            "/api2/json/version",
            get(|h: HeaderMap| async move { answer(&h, include_str!("../fixtures/version.json")) }),
        )
        .route(
            "/api2/json/cluster/status",
            get(|h: HeaderMap| async move {
                answer(&h, include_str!("../fixtures/cluster_status.json"))
            }),
        )
        .route(
            "/api2/json/cluster/resources",
            get(|h: HeaderMap| async move {
                answer(&h, include_str!("../fixtures/cluster_resources.json"))
            }),
        )
        .route(
            "/api2/json/nodes/{node}/status",
            get(|Path(node): Path<String>, h: HeaderMap| async move {
                if node == "pve-1" {
                    answer(&h, include_str!("../fixtures/node_status.json"))
                } else {
                    (StatusCode::from_u16(595).unwrap(), "{\"data\":null}").into_response()
                }
            }),
        );
    let tls = RustlsConfig::from_config(Arc::new(config));
    tokio::spawn(async move {
        axum_server::from_tcp_rustls(listener, tls)
            .unwrap()
            .serve(app.into_make_service())
            .await
            .unwrap();
    });
    FakePve {
        addr,
        fingerprint: hex::encode(Sha256::digest(&der)),
    }
}

fn token(secret: &str) -> Token {
    Token {
        id: "omz@pve!omz".to_owned(),
        secret: secret.to_owned(),
    }
}

#[tokio::test]
async fn the_client_pins_the_certificate_and_sends_the_token() {
    install_crypto_provider();
    let pve = fake_pve();
    let url = normalize_url(&pve.addr.to_string()).unwrap();
    let good = Pve::new(url.clone(), Some(&pve.fingerprint), &token(SECRET)).unwrap();
    let found = discover(&good).await.unwrap();
    assert_eq!(found.version, "9.3.1");
    assert_eq!(found.cluster.as_deref(), Some("omzlab"));
    assert_eq!(found.names(), ["pve-1", "pve-2"]);
    let other = "ab".repeat(32);
    let pinned_wrong = Pve::new(url.clone(), Some(&other), &token(SECRET)).unwrap();
    let error = pinned_wrong
        .get::<Value>(&["version"], &[], QUICK)
        .await
        .unwrap_err();
    assert!(
        matches!(error, ProxmoxError::FingerprintMismatch { .. }),
        "{error:?}"
    );
    assert_eq!(error.code(), "fingerprint_mismatch");
    let untrusted = Pve::new(url.clone(), None, &token(SECRET)).unwrap();
    let error = untrusted
        .get::<Value>(&["version"], &[], QUICK)
        .await
        .unwrap_err();
    assert_eq!(
        error.code(),
        "fingerprint_mismatch",
        "a self-signed certificate needs its pin"
    );
    let bad_token = Pve::new(url.clone(), Some(&pve.fingerprint), &token("nope")).unwrap();
    let error = bad_token
        .get::<Value>(&["version"], &[], QUICK)
        .await
        .unwrap_err();
    assert!(
        matches!(&error, ProxmoxError::TokenInvalid { status: 401, message } if message == "authentication failure"),
        "{error:?}"
    );
    let gone = Pve::new(
        normalize_url("127.0.0.1:1").unwrap(),
        Some(&pve.fingerprint),
        &token(SECRET),
    )
    .unwrap();
    let error = gone
        .get::<Value>(&["version"], &[], QUICK)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "host_unreachable");
    let proxied = good
        .get::<Value>(&["nodes", "pve-2", "status"], &[], QUICK)
        .await
        .unwrap_err();
    assert!(
        matches!(proxied, ProxmoxError::Pve { status: 595, .. }),
        "{proxied:?}"
    );
}

#[tokio::test]
async fn a_cluster_falls_back_to_another_node() {
    install_crypto_provider();
    let pve = fake_pve();
    let down = Pve::new(
        normalize_url("127.0.0.1:1").unwrap(),
        Some(&pve.fingerprint),
        &token(SECRET),
    )
    .unwrap();
    let up = Pve::new(
        normalize_url(&pve.addr.to_string()).unwrap(),
        Some(&pve.fingerprint),
        &token(SECRET),
    )
    .unwrap();
    let conn = Conn::new(vec![down, up]);
    let fast = fast(&conn).await.unwrap();
    assert_eq!(
        fast.statuses.len(),
        1,
        "pve-2's status failed and is left out"
    );
}

struct TempDb {
    admin: PgPool,
    name: String,
    url: String,
}

impl TempDb {
    async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_proxmox_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);
        Some(Self {
            admin,
            name,
            url: url.to_string(),
        })
    }

    async fn drop(self) {
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

fn admin() -> Actor {
    Actor::User {
        id: Uuid::from_u128(42),
        email: "ada@example.test".to_owned(),
        roles: vec!["proxmox:admin".to_owned(), "proxmox:read".to_owned()],
    }
}

async fn call(
    state: &AppState,
    actor: &Actor,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("host", "203.0.113.7:7443");
    if body.is_some() {
        builder = builder.header(CONTENT_TYPE, "application/json");
    }
    let body = body.map_or_else(Body::empty, |value| Body::from(value.to_string()));
    let mut request = builder.body(body).unwrap();
    request.extensions_mut().insert(actor.clone());
    let response = (spec().routes)(state.clone())
        .oneshot(request)
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_text| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, value)
}

async fn read(state: &AppState, actor: &Actor, uri: &str) -> (StatusCode, Value) {
    call(state, actor, Method::GET, uri, None).await
}

async fn send(
    state: &AppState,
    actor: &Actor,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    call(state, actor, Method::POST, uri, body).await
}

/// A server on a fresh database whose pinned certificate is `cert`, in `dir`.
async fn server(db: &TempDb, dir: &tempfile::TempDir, cert: &rcgen::Certificate) -> AppState {
    install_crypto_provider();
    fs::create_dir_all(dir.path().join("tls")).unwrap();
    fs::write(dir.path().join("tls/cert.pem"), cert.pem()).unwrap();
    let config = Config {
        data_dir: dir.path().to_owned(),
        ..Config::default()
    };
    let state = AppState::new(config, vec![spec()], setup_authenticator).unwrap();
    state
        .attach_db(Db::connect(&db.url).await.unwrap())
        .await
        .unwrap();
    state
}

const PVE2: &str = "0A:DE:7C:6F:27:D3:EB:D7:DA:57:62:C2:65:80:23:F1:F9:B5:65:4B:F8:C8:43:29:57:F9:01:8D:4F:0E:D8:17";

/// Makes a code and checks that the command and the script pin `cert`; returns the code.
async fn code_for(state: &AppState, cert: &rcgen::Certificate) -> String {
    let (status, code) = send(state, &admin(), "/api/v1/proxmox/enroll-codes", None).await;
    assert_eq!(status, StatusCode::CREATED, "{code}");
    let command = code["command"].as_str().unwrap();
    let pin = spki_pin(cert.der()).unwrap();
    assert!(
        command.contains(&format!("--pinnedpubkey '{pin}'")),
        "{command}"
    );
    assert!(command.contains("https://203.0.113.7:7443/api/v1/proxmox/enroll.sh"));
    let (status, script) = read(state, &Actor::Anonymous, "/api/v1/proxmox/enroll.sh").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        script
            .as_str()
            .unwrap()
            .contains(&format!("OMZ_PIN='{pin}'"))
    );
    code["code"].as_str().unwrap().to_lowercase()
}

async fn check_saved(state: &AppState, pve: &FakePve) -> String {
    let (_, listed) = read(state, &admin(), "/api/v1/proxmox/hosts").await;
    assert!(!listed.to_string().contains(SECRET), "{listed}");
    assert_eq!(listed[0]["fingerprint"], json!(pve.fingerprint));
    assert_eq!(listed[0]["cluster"], "omzlab");
    let (sealed, endpoints): (Vec<u8>, SqlJson<Value>) =
        sqlx::query_as("SELECT token_secret, endpoints FROM omz.proxmox_hosts")
            .fetch_one(state.db().unwrap().pool())
            .await
            .unwrap();
    assert!(!sealed.windows(SECRET.len()).any(|w| w == SECRET.as_bytes()));
    assert_eq!(endpoints.0[0]["url"], "https://10.0.0.12:8006/");
    listed[0]["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn a_node_enrolls_once_with_a_code_and_its_secret_stays_sealed() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let made = rcgen::generate_simple_self_signed(vec!["203.0.113.7".to_owned()]).unwrap();
    let state = server(&db, &dir, &made.cert).await;
    let pve = fake_pve();
    let enroll = json!({
        "code": code_for(&state, &made.cert).await,
        "url": format!("https://{}", pve.addr),
        "token_id": "omz@pve!omz",
        "token_secret": SECRET,
        "fingerprint": pve.fingerprint.to_uppercase(),
        "node": "pve-1",
        "cluster": "omzlab",
        "nodes": [{"name": "pve-2", "fingerprint": PVE2}]
    });
    let anyone = Actor::Anonymous;
    let (status, enrolled) = send(
        &state,
        &anyone,
        "/api/v1/proxmox/enroll",
        Some(enroll.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{enrolled}");
    assert_eq!(enrolled["name"], "omzlab");
    assert_eq!(enrolled["nodes"], json!(["pve-1", "pve-2"]));
    let (status, again) = send(&state, &anyone, "/api/v1/proxmox/enroll", Some(enroll)).await;
    assert_eq!(
        (status, &again["error"]["code"]),
        (StatusCode::FORBIDDEN, &json!("code_expired"))
    );
    let id = check_saved(&state, &pve).await;
    let (status, tested) = send(
        &state,
        &admin(),
        &format!("/api/v1/proxmox/hosts/{id}/test"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (&tested["ok"], &tested["version"]),
        (&json!(true), &json!("9.3.1")),
        "{tested}"
    );
    let reader = Actor::User {
        id: Uuid::from_u128(43),
        email: "bob@example.test".to_owned(),
        roles: vec!["proxmox:read".to_owned()],
    };
    let gone = format!("/api/v1/proxmox/hosts/{id}");
    assert_eq!(
        call(&state, &reader, Method::DELETE, &gone, None).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&state, &admin(), Method::DELETE, &gone, None).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        read(&state, &admin(), "/api/v1/proxmox/hosts").await.1,
        json!([])
    );
    let unknown = json!({"code": "00000-00000", "token_id": "x", "token_secret": "y", "fingerprint": "zz", "node": "n"});
    let (status, refused) = send(&state, &anyone, "/api/v1/proxmox/enroll", Some(unknown)).await;
    assert_eq!(
        (status, &refused["error"]["code"]),
        (StatusCode::FORBIDDEN, &json!("code_expired"))
    );
    db.drop().await;
}

#[tokio::test]
async fn settings_round_trip_and_bad_ones_are_refused() {
    let Some(db) = TempDb::create().await else {
        return;
    };
    let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
    state
        .attach_db(Db::connect(&db.url).await.unwrap())
        .await
        .unwrap();
    let (_, first) = call(
        &state,
        &admin(),
        Method::GET,
        "/api/v1/proxmox/settings",
        None,
    )
    .await;
    assert_eq!(
        first,
        json!({"poll_s": 5, "thresholds": {"cpu": 0.9, "mem": 0.9, "storage": 0.85, "sustain_s": 300}, "notify": true})
    );
    let changed = json!({"poll_s": 10, "thresholds": {"cpu": 0.8, "mem": 0.95, "storage": 0.9, "sustain_s": 60}, "notify": false});
    let (status, _) = call(
        &state,
        &admin(),
        Method::PUT,
        "/api/v1/proxmox/settings",
        Some(changed.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, read) = call(
        &state,
        &admin(),
        Method::GET,
        "/api/v1/proxmox/settings",
        None,
    )
    .await;
    assert_eq!(read, changed);
    let bad = json!({"poll_s": 1, "thresholds": {"cpu": 0.8, "mem": 0.95, "storage": 0.9, "sustain_s": 60}, "notify": false});
    let (status, answer) = call(
        &state,
        &admin(),
        Method::PUT,
        "/api/v1/proxmox/settings",
        Some(bad),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        answer["error"]["fields"],
        json!({"poll_s": "Use 2 to 300 seconds"})
    );
    let (status, _) = call(
        &state,
        &Actor::Anonymous,
        Method::GET,
        "/api/v1/proxmox/overview",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    db.drop().await;
}
