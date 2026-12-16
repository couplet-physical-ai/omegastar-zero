use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use omz_core::crypto::install_crypto_provider;
use serde_json::json;
use tokio::net::TcpListener;
use url::form_urlencoded::byte_serialize;

use super::fetch::Policy;
use super::sign::{self, IMAGE_PATH};
use super::{ImageQuery, MAX_BATCH, batch_with, image_with, one, sign_all};
use crate::m3::search::fixture::{ANA, BO, RW, TestDb, person, user};

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    bytes
}

fn typed(mime: &'static str, body: Vec<u8>) -> Response {
    ([(header::CONTENT_TYPE, mime)], body).into_response()
}

fn html(body: &str) -> Response {
    typed("text/html", body.as_bytes().to_vec())
}

fn resolve(host: &str) -> Vec<IpAddr> {
    match host {
        "private.example.com" => vec![IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1))],
        _ => vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
    }
}

struct Site {
    port: u16,
    images: Arc<AtomicU32>,
    pages: Arc<AtomicU32>,
}

impl Site {
    fn policy(&self) -> Policy {
        Policy::LoopbackForTests {
            port: self.port,
            resolve,
        }
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "Every route of the test site in one table."
)]
async fn site() -> Site {
    let images = Arc::new(AtomicU32::new(0));
    let pages = Arc::new(AtomicU32::new(0));
    let (counted, page_count) = (Arc::clone(&images), Arc::clone(&pages));
    let app = Router::new()
        .route(
            "/article",
            get(move || {
                page_count.fetch_add(1, Ordering::SeqCst);
                async {
                    html(
                        r#"<html><head><title>Fallback</title>
<meta property="og:title" content="Launch notes"><meta property="og:description" content="What shipped">
<meta property="og:image" content="/hero.png"><link rel="icon" href="/icon.png" sizes="32x32">
<meta property="og:site_name" content="site.example.com"></head>"#,
                    )
                }
            }),
        )
        .route(
            "/sized",
            get(|| async {
                html(
                    r#"<head><title>Sized</title><meta property="og:image" content="http://img.example.com/x.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"></head>"#,
                )
            }),
        )
        .route(
            "/svg-hero",
            get(|| async {
                html(r#"<head><title>Vector</title><meta property="og:image" content="/logo.svg"></head>"#)
            }),
        )
        .route(
            "/private-hero",
            get(|| async {
                html(
                    r#"<head><title>Private</title><meta property="og:image" content="http://private.example.com/a.png"></head>"#,
                )
            }),
        )
        .route(
            "/not-image-hero",
            get(|| async {
                html(r#"<head><title>Liar</title><meta property="og:image" content="/fake.png"></head>"#)
            }),
        )
        .route(
            "/challenge",
            get(|| async { html("<head><title>Just a moment...</title></head>") }),
        )
        .route(
            "/login",
            get(|| async { html("<head><title>Welcome</title></head>") }),
        )
        .route(
            "/hero.png",
            get(move || {
                counted.fetch_add(1, Ordering::SeqCst);
                async { typed("image/png", png(640, 320)) }
            }),
        )
        .route("/icon.png", get(|| async { typed("image/png", png(32, 32)) }))
        .route("/favicon.ico", get(|| async { typed("image/png", png(16, 16)) }))
        .route(
            "/fake.png",
            get(|| async { typed("image/png", b"<svg onload=alert(1)>".to_vec()) }),
        )
        .route(
            "/logo.svg",
            get(|| async { typed("image/svg+xml", b"<svg/>".to_vec()) }),
        )
        .route(
            "/blob",
            get(|| async { typed("application/octet-stream", png(8, 8)) }),
        )
        .route(
            "/page.html",
            get(|| async { html("<head><title>x</title></head>") }),
        );
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Site {
        port,
        images,
        pages,
    }
}

fn query(path: &str) -> ImageQuery {
    let parsed = url::Url::parse(&format!("http://x{path}")).unwrap();
    let mut q = ImageQuery::default();
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "u" => q.u = Some(v.into_owned()),
            "sig" => q.sig = Some(v.into_owned()),
            _ => {}
        }
    }
    q
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One scenario per server or database: its setup and every check against it stay together."
)]
async fn previews_carry_signed_images_and_the_proxy_serves_only_what_was_signed() {
    install_crypto_provider();
    let Some(db) = TestDb::create().await else {
        return;
    };
    let site = site().await;
    let ana = db.caller(ANA, &RW).await;
    let card = one(
        &db.state,
        &ana,
        site.policy(),
        "http://site.example.com/article",
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(card.title.as_deref(), Some("Launch notes"));
    assert_eq!(
        card.site_name, None,
        "a site name that only repeats the domain"
    );
    assert_eq!(
        (card.image_width, card.image_height),
        (Some(640), Some(320))
    );
    let image = card.image.clone().unwrap();
    assert!(image.starts_with(&format!("{IMAGE_PATH}?u=")));
    let favicon = card.favicon_url.clone().unwrap();
    assert!(
        favicon.contains(&byte_serialize(b"http://site.example.com/icon.png").collect::<String>())
    );

    let pages = site.pages.load(Ordering::SeqCst);
    let again = one(
        &db.state,
        &ana,
        site.policy(),
        "http://site.example.com/article",
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        site.pages.load(Ordering::SeqCst),
        pages,
        "the second card is cached"
    );
    assert_eq!(again.image, card.image);

    let served = image_with(&db.state, &ana, site.policy(), &query(&image), 300)
        .await
        .unwrap();
    assert_eq!(served.mime(), "image/png");
    let fetched = site.images.load(Ordering::SeqCst);
    image_with(&db.state, &ana, site.policy(), &query(&image), 300)
        .await
        .unwrap();
    assert_eq!(
        site.images.load(Ordering::SeqCst),
        fetched,
        "the image is cached"
    );

    let mut forged = query(&image);
    forged.u = Some("http://site.example.com/icon.png".to_owned());
    let missing = image_with(&db.state, &ana, site.policy(), &forged, 300).await;
    assert!(matches!(
        missing,
        Err(omz_core::Error::NotFound { what: "image" })
    ));
    let unsigned = ImageQuery {
        u: Some("http://site.example.com/hero.png".to_owned()),
        sig: None,
    };
    assert!(
        image_with(&db.state, &ana, site.policy(), &unsigned, 300)
            .await
            .is_err()
    );

    let key = sign::key(&db.state).await.unwrap();
    for path in ["/fake.png", "/logo.svg", "/page.html"] {
        let signed = sign::proxied(&key, &format!("http://site.example.com{path}"));
        let refused = image_with(&db.state, &ana, site.policy(), &query(&signed), 300).await;
        assert!(
            matches!(refused, Err(omz_core::Error::NotFound { .. })),
            "{path}"
        );
    }
    let private = sign::proxied(&key, "http://private.example.com/a.png");
    assert!(
        image_with(&db.state, &ana, site.policy(), &query(&private), 300)
            .await
            .is_err()
    );
    let blob = sign::proxied(&key, "http://site.example.com/blob");
    assert_eq!(
        image_with(&db.state, &ana, site.policy(), &query(&blob), 300)
            .await
            .unwrap()
            .mime(),
        "image/png",
        "an unlabeled blob is served by what its bytes are"
    );

    let bo = db.caller(BO, &RW).await;
    let icon = sign::proxied(&key, "http://site.example.com/icon.png");
    assert!(
        image_with(&db.state, &bo, site.policy(), &query(&icon), 1)
            .await
            .is_ok()
    );
    let fav = sign::proxied(&key, "http://site.example.com/favicon.ico");
    let limited = image_with(&db.state, &bo, site.policy(), &query(&fav), 1).await;
    assert!(matches!(
        limited,
        Err(omz_core::Error::Domain {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "docs_rate_limited",
            ..
        })
    ));
    assert!(
        image_with(&db.state, &bo, site.policy(), &query(&icon), 1)
            .await
            .is_ok(),
        "a cached image costs no fetch"
    );
    assert_eq!(
        sign::key(&db.state).await.unwrap(),
        key,
        "one key per installation"
    );
    db.close().await;
}

#[tokio::test]
async fn walls_and_unusable_images_answer_plain_links_or_imageless_cards() {
    install_crypto_provider();
    let Some(db) = TestDb::create().await else {
        return;
    };
    let site = site().await;
    let ana = db.caller(ANA, &RW).await;
    let card = |path: &'static str| {
        let (db, ana, policy) = (&db, &ana, site.policy());
        async move {
            one(
                &db.state,
                ana,
                policy,
                &format!("http://site.example.com{path}"),
            )
            .await
            .unwrap()
        }
    };
    assert!(card("/challenge").await.is_none());
    assert!(card("/login").await.is_none());
    let sized = card("/sized").await.unwrap();
    assert_eq!(
        (sized.image_width, sized.image_height),
        (Some(1200), Some(630))
    );
    assert!(sized.image.is_some());
    assert!(
        sized.favicon_url.unwrap().contains("favicon.ico"),
        "a real /favicon.ico is the fallback icon"
    );
    for path in ["/svg-hero", "/private-hero", "/not-image-hero"] {
        let card = card(path).await.unwrap();
        assert_eq!((card.image, card.image_width), (None, None), "{path}");
    }
    db.close().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "One scenario per server or database: its setup and every check against it stay together."
)]
async fn batch_and_sign_answer_per_url_and_check_their_caps() {
    install_crypto_provider();
    let Some(db) = TestDb::create().await else {
        return;
    };
    let site = site().await;
    let eng = db.space("ENG", &[(&person(ANA), 3)]).await;
    let page = db.page(&eng, "Runbook", "Restart the pump first.").await;
    let ana = db.caller(ANA, &RW).await;
    let internal = format!("/d/{page}");
    let urls = vec![
        "http://site.example.com/article".to_owned(),
        internal.clone(),
        "http://site.example.com/article".to_owned(),
        "http://127.0.0.1/".to_owned(),
        "/app/chat".to_owned(),
    ];
    let out = batch_with(&db.state, &ana, site.policy(), urls)
        .await
        .unwrap();
    assert_eq!(out.previews.len(), 4);
    let web = out.previews["http://site.example.com/article"]
        .as_ref()
        .unwrap();
    assert_eq!(web.title.as_deref(), Some("Launch notes"));
    let doc = out.previews[&internal].as_ref().unwrap();
    assert_eq!(
        (doc.title.as_deref(), doc.page_id),
        (Some("Runbook"), Some(page))
    );
    assert!(out.previews["http://127.0.0.1/"].is_none());
    assert!(out.previews["/app/chat"].is_none());
    let many: Vec<String> = (0..21)
        .map(|n| format!("http://site.example.com/{n}"))
        .collect();
    assert!(
        batch_with(&db.state, &ana, site.policy(), many)
            .await
            .is_err()
    );

    let signed = sign_all(
        &db.state,
        vec![
            "https://cdn.example.com/a.png".to_owned(),
            "http://10.0.0.1/a.png".to_owned(),
        ],
    )
    .await
    .unwrap();
    assert!(
        signed.urls["https://cdn.example.com/a.png"]
            .as_deref()
            .unwrap()
            .starts_with(IMAGE_PATH)
    );
    assert_eq!(signed.urls["http://10.0.0.1/a.png"], None);
    let over = vec!["https://cdn.example.com/a.png".to_owned(); MAX_BATCH + 1];
    assert!(sign_all(&db.state, over).await.is_err());

    let post = |path: &str, body: serde_json::Value| {
        Request::post(path)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    let (status, body) = db
        .call(
            user(ANA, &RW),
            post(
                "/api/v1/docs/unfurl/sign",
                json!({"urls": ["https://cdn.example.com/a.png"]}),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let path = body["urls"]["https://cdn.example.com/a.png"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, body) = db
        .call(
            user(ANA, &RW),
            post(
                "/api/v1/docs/unfurl/batch",
                json!({"urls": [internal.clone(), "/app/chat"]}),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["previews"][&internal]["title"], "Runbook");
    assert_eq!(body["previews"]["/app/chat"], serde_json::Value::Null);
    let (status, _) = db
        .call(
            user(ANA, &[]),
            post("/api/v1/docs/unfurl/batch", json!({"urls": []})),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let forged = path.replace("cdn.example.com", "cdn.example.org");
    let response = db
        .respond(
            user(ANA, &RW),
            Request::get(forged).body(Body::empty()).unwrap(),
        )
        .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    db.close().await;
}

#[test]
fn proxied_images_are_inert() {
    let image = super::fetch::Image::sniff(png(4, 4)).unwrap();
    let response = super::image_reply(&image);
    let headers = response.headers();
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(
        headers[header::CONTENT_SECURITY_POLICY],
        "default-src 'none'"
    );
    assert_eq!(headers["cross-origin-resource-policy"], "same-origin");
    assert!(super::fetch::Image::sniff(b"<svg/>".to_vec()).is_none());
}
