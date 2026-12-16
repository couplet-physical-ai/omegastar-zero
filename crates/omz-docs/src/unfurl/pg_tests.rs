use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use axum::Router;
use axum::extract::Path;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use omz_core::crypto::install_crypto_provider;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

use super::fetch::{FetchError, MAX_PAGE_BYTES, Policy, page};
use super::{FETCHES_PER_MINUTE, Provider, one, web};
use crate::m3::search::fixture::{ANA, BO, RW, TestDb, person, user};

const HEAD: &str = r#"<html><head><title>Fallback</title><meta property="og:title" content="Hello &amp; welcome">
<meta property="og:description" content="A page"><meta property="og:site_name" content="Example">
<meta property="og:type" content="article"><link rel="canonical" href="/canonical"></head><body>"#;

fn loopback(host: &str) -> Vec<IpAddr> {
    match host {
        "private.example.com" => vec![IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1))],
        "mixed.example.com" => vec![
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V4(Ipv4Addr::new(192, 168, 0, 1)),
        ],
        "nowhere.example.com" => Vec::new(),
        _ => vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
    }
}

fn html(body: String) -> Response {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], body).into_response()
}

fn moved(to: &'static str) -> Response {
    (StatusCode::FOUND, [(header::LOCATION, to)]).into_response()
}

async fn hop(Path(n): Path<u32>) -> Response {
    moved(if n == 0 {
        "/page"
    } else {
        Box::leak(format!("/hop/{}", n - 1).into_boxed_str())
    })
}

async fn site() -> u16 {
    let app = Router::new()
        .route("/page", get(|| async { html(HEAD.to_owned()) }))
        .route("/hop/{n}", get(hop))
        .route(
            "/to-private",
            get(|| async { moved("http://private.example.com/page") }),
        )
        .route("/to-ip", get(|| async { moved("http://127.0.0.1/page") }))
        .route(
            "/no-location",
            get(|| async { StatusCode::MOVED_PERMANENTLY }),
        )
        .route("/missing", get(|| async { StatusCode::NOT_FOUND }))
        .route(
            "/json",
            get(|| async { ([(header::CONTENT_TYPE, "application/json")], "{}") }),
        )
        .route(
            "/gzip",
            get(|| async {
                (
                    [
                        (header::CONTENT_TYPE, "text/html"),
                        (header::CONTENT_ENCODING, "gzip"),
                    ],
                    "x",
                )
            }),
        )
        .route(
            "/huge",
            get(|| async {
                html(format!(
                    "<html><head><title>Big</title>{}",
                    " ".repeat(MAX_PAGE_BYTES * 2)
                ))
            }),
        )
        .route(
            "/untitled",
            get(|| async { html("<html><head></head>".to_owned()) }),
        )
        .route(
            "/slow",
            get(|| async {
                sleep(Duration::from_secs(30)).await;
                html(HEAD.to_owned())
            }),
        );
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

fn local(port: u16) -> Policy {
    Policy::LoopbackForTests {
        port,
        resolve: loopback,
    }
}

fn soon(secs: u64) -> Instant {
    Instant::now() + Duration::from_secs(secs)
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One scenario per server or database: its setup and every check against it stay together."
)]
async fn pinned_fetcher_against_a_local_server() {
    install_crypto_provider();
    let port = site().await;
    let policy = local(port);
    let get = |path: &str, host: &str| format!("http://{host}{path}");
    let fetched = page(policy, &get("/hop/2", "site.example.com"), &[], soon(10))
        .await
        .unwrap();
    assert_eq!(fetched.url.key, "http://site.example.com/page");
    assert!(fetched.truncated, "the read stops at the body");
    let error = |path: &'static str, host: &'static str| async move {
        page(policy, &get(path, host), &["work.example.com"], soon(10))
            .await
            .unwrap_err()
    };
    assert_eq!(
        error("/hop/3", "site.example.com").await,
        FetchError::TooManyRedirects
    );
    assert_eq!(
        error("/to-private", "site.example.com").await,
        FetchError::PrivateAddress
    );
    assert_eq!(
        error("/to-ip", "site.example.com").await,
        FetchError::RedirectRefused
    );
    assert_eq!(
        error("/page", "private.example.com").await,
        FetchError::PrivateAddress
    );
    assert_eq!(
        error("/page", "mixed.example.com").await,
        FetchError::PrivateAddress,
        "one bad answer refuses all"
    );
    assert_eq!(error("/page", "nowhere.example.com").await, FetchError::Dns);
    assert_eq!(
        error("/page", "work.example.com").await,
        FetchError::Url,
        "the server's own domain"
    );
    assert_eq!(
        error("/no-location", "site.example.com").await,
        FetchError::RedirectWithoutLocation
    );
    assert_eq!(
        error("/missing", "site.example.com").await,
        FetchError::Status(404)
    );
    assert_eq!(
        error("/json", "site.example.com").await,
        FetchError::ContentType
    );
    assert_eq!(
        error("/gzip", "site.example.com").await,
        FetchError::Encoding
    );
    let huge = page(policy, &get("/huge", "site.example.com"), &[], soon(10))
        .await
        .unwrap();
    assert_eq!((huge.body.len(), huge.truncated), (MAX_PAGE_BYTES, true));
    let started = Instant::now();
    let slow = page(policy, &get("/slow", "site.example.com"), &[], soon(1))
        .await
        .unwrap_err();
    assert!(matches!(slow, FetchError::Timeout), "{slow:?}");
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(
        page(policy, "http://site.example.com/page", &[], Instant::now())
            .await
            .unwrap_err(),
        FetchError::Timeout
    );
    assert_eq!(
        page(Policy::Public, "http://localhost/", &[], soon(5))
            .await
            .unwrap_err(),
        FetchError::Url
    );

    let card = web(policy, &get("/page", "www.site.example.com"), &[])
        .await
        .unwrap();
    assert_eq!(card.title.as_deref(), Some("Hello & welcome"));
    assert_eq!(card.summary.as_deref(), Some("A page"));
    assert_eq!(card.site_name.as_deref(), Some("Example"));
    assert_eq!(
        (card.kind.as_str(), card.provider),
        ("article", Provider::Web)
    );
    assert_eq!(card.provider_label, "site.example.com");
    assert_eq!(card.canonical_url, "http://www.site.example.com/canonical");
    assert!(
        web(policy, &get("/untitled", "site.example.com"), &[])
            .await
            .is_none()
    );
    assert!(
        web(policy, &get("/missing", "site.example.com"), &[])
            .await
            .is_none()
    );
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One scenario per server or database: its setup and every check against it stay together."
)]
async fn internal_links_answer_per_caller() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let eng = db
        .space("ENG", &[(&person(ANA), 3), (&person(BO), 1)])
        .await;
    let ana_only = db.acl(&[(&person(ANA), 3)]).await;
    let open = db.page(&eng, "Runbook", "Restart the pump first.").await;
    let secret = db.page_in(&eng, ana_only, None, ("Secret plan", "x")).await;
    let card = |who: Uuid, link: String| {
        let db = &db;
        async move {
            let (status, body) = db
                .get(
                    user(who, &RW),
                    &format!("/api/v1/docs/unfurl?url={}", urlencode(&link)),
                )
                .await;
            assert_eq!(status, StatusCode::OK);
            body
        }
    };
    let ana = card(ANA, format!("/app/docs/ENG/{open}")).await;
    assert_eq!(
        (
            ana["title"].clone(),
            ana["summary"].clone(),
            ana["restricted"].clone(),
            ana["page_id"].clone()
        ),
        (
            json!("Runbook"),
            json!("Restart the pump first."),
            json!(false),
            json!(open)
        )
    );
    assert_eq!(ana["provider"], "docs");
    let bo = card(BO, format!("/d/{secret}")).await;
    assert_eq!(
        (
            bo["title"].clone(),
            bo["restricted"].clone(),
            bo["page_id"].clone()
        ),
        (Value::Null, json!(true), Value::Null)
    );
    let ana = card(ANA, format!("/d/{secret}")).await;
    assert_eq!(ana["title"], "Secret plan");
    let gone = card(ANA, format!("/d/{}", Uuid::from_u128(5))).await;
    assert_eq!(
        gone["restricted"], true,
        "a missing page looks like a hidden one"
    );
    assert_eq!(card(ANA, "/app/chat".to_owned()).await, Value::Null);
    assert_eq!(
        card(ANA, "http://127.0.0.1/admin".to_owned()).await,
        Value::Null
    );
    assert_eq!(
        card(ANA, "https://localhost/".to_owned()).await,
        Value::Null
    );
    assert_eq!(card(ANA, String::new()).await, Value::Null);
    assert_eq!(
        card(ANA, format!("https://example.com/{}", "a".repeat(8200))).await,
        Value::Null
    );
    let (status, _) = db.get(user(ANA, &[]), "/api/v1/docs/unfurl?url=/d/x").await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let port = site().await;
    let caller = db.caller(BO, &RW).await;
    let link = "http://site.example.com/page";
    assert!(
        one(&db.state, &caller, local(port), link)
            .await
            .unwrap()
            .is_some()
    );
    for n in 1..FETCHES_PER_MINUTE {
        let missing = format!("http://site.example.com/missing?n={n}");
        assert!(
            one(&db.state, &caller, local(port), &missing)
                .await
                .unwrap()
                .is_none()
        );
    }
    let fresh = "http://site.example.com/page?fresh";
    assert!(
        one(&db.state, &caller, local(port), fresh)
            .await
            .unwrap()
            .is_none(),
        "the per-minute fetch budget is spent"
    );
    assert!(
        one(&db.state, &caller, local(port), link)
            .await
            .unwrap()
            .is_some(),
        "a cached preview costs no fetch"
    );
    let ana = db.caller(ANA, &RW).await;
    assert!(
        one(&db.state, &ana, local(port), fresh)
            .await
            .unwrap()
            .is_some(),
        "the budget is per person"
    );
    db.close().await;
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                char::from(b).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}
