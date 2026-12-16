#![expect(
    clippy::absolute_paths,
    clippy::fn_params_excessive_bools,
    clippy::similar_names,
    clippy::wildcard_enum_match_arm,
    reason = "test module: protocol frames and helper flags read clearer inline"
)]
use std::collections::HashMap;
use std::env;
use std::future::ready;
use std::str::FromStr;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::HeaderMap;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use omz_core::actor::{Membership, MembershipFuture};
use omz_core::{
    Actor, AppState, AuthFuture, Config, Db, Error, ModuleSpec, run_migrations, settings,
};
use omz_docmodel::{FRAGMENT, from_markdown, read_full, to_text, write_y};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Message as WsMessage, http};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use uuid::Uuid;
use yrs::encoding::read::Cursor;
use yrs::sync::awareness::AwarenessUpdateEntry;
use yrs::sync::{AwarenessUpdate, Message, MessageReader, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update, WriteTxn};

use crate::caller::Level;
use crate::db::grants;
use crate::live;
use crate::principals::person_key;

const ADA: Uuid = Uuid::from_u128(0x018f_0000_0000_7000_8000_0000_0000_0a0a);
const BOB: Uuid = Uuid::from_u128(0x018f_0000_0000_7000_8000_0000_0000_0b0b);
const DOMAIN: &str = "docs.example.org";

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

static TOKENS: LazyLock<Mutex<HashMap<String, Actor>>> = LazyLock::new(Mutex::default);

fn tokens() -> std::sync::MutexGuard<'static, HashMap<String, Actor>> {
    TOKENS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn user(id: Uuid) -> Actor {
    Actor::User {
        id,
        email: format!("{id}@example.org"),
        roles: vec!["docs:read".into(), "docs:write".into()],
    }
}

fn issue(actor: Actor) -> String {
    let token = format!("omz_s_{}", Uuid::now_v7().simple());
    tokens().insert(token.clone(), actor);
    token
}

fn test_auth<'a>(_: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::to_owned);
    let cookie = headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("omz_session="))
        .map(str::to_owned);
    let out = match (bearer, cookie) {
        (Some(t), _) => tokens().get(&t).cloned().ok_or(Error::Unauthorized),
        (None, Some(t)) => Ok(tokens().get(&t).cloned().unwrap_or(Actor::Anonymous)),
        (None, None) => Ok(Actor::Anonymous),
    };
    Box::pin(ready(out))
}

fn membership(_: &AppState, _person: Uuid) -> MembershipFuture<'_> {
    Box::pin(async move {
        Ok(Membership {
            email: String::new(),
            groups: Vec::new(),
        })
    })
}

async fn authenticate(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    match (state.authenticator())(&state, request.headers()).await {
        Ok(actor) => {
            request.extensions_mut().insert(actor);
            next.run(request).await
        }
        Err(error) => error.into_response(),
    }
}

fn modules() -> Vec<ModuleSpec> {
    vec![omz_identity::spec(), omz_people::spec(), crate::spec()]
}

struct Kit {
    admin: PgPool,
    name: String,
    url: String,
    pool: PgPool,
    acl: Uuid,
    page: Uuid,
}

impl Kit {
    async fn create() -> Option<Self> {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
            return None;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_live_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let options = PgConnectOptions::from_str(&base).unwrap().database(&name);
        let url = options.to_url_lossy().to_string();
        let db = Db::connect(&url).await.unwrap();
        let specs = modules();
        let mut migrators = vec![&omz_core::MIGRATOR];
        migrators.extend(specs.iter().filter_map(|m| m.migrator));
        run_migrations(&db, &migrators).await.unwrap();
        let pool = db.pool().clone();
        sqlx::query(
            "INSERT INTO omz.people (id, email, name) VALUES ($1, 'ada@example.org', 'Ada'), ($2, 'bob@example.org', 'Bob')",
        )
        .bind(ADA)
        .bind(BOB)
        .execute(&pool)
        .await
        .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let acl = grants::new_acl(
            &mut conn,
            &[
                (person_key(ADA), Level::Edit),
                (person_key(BOB), Level::Edit),
            ],
            None,
        )
        .await
        .unwrap();
        let space: Uuid = sqlx::query_scalar(
            "INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('LIVE', 'live', 'team', $1) RETURNING id",
        )
        .bind(acl)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        let page: Uuid = sqlx::query_scalar(
            "INSERT INTO omz.docs_pages (space_id, position, acl_id, title) VALUES ($1, 'a', $2, 'Live') RETURNING id",
        )
        .bind(space)
        .bind(acl)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        drop(conn);
        Some(Self {
            admin,
            name,
            url,
            pool,
            acl,
            page,
        })
    }

    async fn state(&self) -> AppState {
        let config = Config {
            domain: Some(DOMAIN.into()),
            ..Config::default()
        };
        let state = AppState::new(config, modules(), test_auth).unwrap();
        state
            .attach_db(Db::connect(&self.url).await.unwrap())
            .await
            .unwrap();
        state.set_membership(membership).unwrap();
        state
    }

    async fn close(self) {
        self.pool.close().await;
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

struct Server {
    state: AppState,
    addr: std::net::SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl Server {
    async fn start(kit: &Kit) -> Self {
        let state = kit.state().await;
        let app = (crate::spec().routes)(state.clone())
            .layer(middleware::from_fn_with_state(state.clone(), authenticate));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self { state, addr, task }
    }

    fn url(&self, page: Uuid, ack: bool) -> String {
        let q = if ack { "?ack=1" } else { "" };
        format!("ws://{}/api/v1/docs/pages/{page}/live{q}", self.addr)
    }

    async fn connect(&self, page: Uuid, token: &str, ack: bool) -> Ws {
        self.try_connect(page, &[("authorization", format!("Bearer {token}"))], ack)
            .await
            .unwrap()
    }

    async fn try_connect(
        &self,
        page: Uuid,
        headers: &[(&'static str, String)],
        ack: bool,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let mut req = self.url(page, ack).into_client_request().unwrap();
        for (k, v) in headers {
            req.headers_mut().insert(*k, v.parse().unwrap());
        }
        tokio_tungstenite::connect_async(req)
            .await
            .map(|(ws, _)| ws)
    }

    async fn stop(self) {
        live::stop(&self.state).await;
        self.task.abort();
    }
}

fn refused_status(e: &tokio_tungstenite::tungstenite::Error) -> Option<http::StatusCode> {
    match e {
        tokio_tungstenite::tungstenite::Error::Http(r) => Some(r.status()),
        _ => None,
    }
}

fn markdown_update(md: &str) -> Vec<u8> {
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut txn, &frag, &from_markdown(md));
    }
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn update_msg(update: Vec<u8>) -> WsMessage {
    WsMessage::Binary(
        Message::Sync(SyncMessage::Update(update))
            .encode_v1()
            .into(),
    )
}

fn messages(bytes: &[u8]) -> Vec<Message> {
    let mut dec = DecoderV1::new(Cursor::new(bytes));
    MessageReader::new(&mut dec)
        .filter_map(Result::ok)
        .collect()
}

/// Reads frames until `want` holds for a message (or the socket closes / `wait` passes); applies sync content to `doc`.
async fn read_until(
    ws: &mut Ws,
    doc: &Doc,
    wait: Duration,
    want: impl Fn(&Message) -> bool,
) -> Option<Message> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let frame = tokio::time::timeout_at(deadline, ws.next())
            .await
            .ok()??
            .ok()?;
        let WsMessage::Binary(bytes) = frame else {
            if let WsMessage::Close(_) = frame {
                return None;
            }
            continue;
        };
        for m in messages(&bytes) {
            if let Message::Sync(SyncMessage::SyncStep2(u) | SyncMessage::Update(u)) = &m {
                let mut txn = doc.transact_mut();
                txn.apply_update(Update::decode_v1(u).unwrap()).unwrap();
            }
            if want(&m) {
                return Some(m);
            }
        }
    }
}

/// Waits for the close frame and answers its code.
async fn close_code(ws: &mut Ws, wait: Duration) -> Option<u16> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await.ok()? {
            Some(Ok(WsMessage::Close(Some(f)))) => return Some(u16::from(f.code)),
            Some(Ok(WsMessage::Close(None))) | None => return Some(1005),
            Some(Err(_)) => return Some(1006),
            Some(Ok(_)) => {}
        }
    }
}

fn text_of(doc: &Doc) -> String {
    let txn = doc.transact();
    txn.get_xml_fragment(FRAGMENT)
        .map_or_else(String::new, |f| to_text(&read_full(&txn, &f).doc))
}

fn count_of(m: &Message) -> Option<u64> {
    let Message::Custom(102, payload) = m else {
        return None;
    };
    let mut c = Cursor::new(payload.as_slice());
    yrs::encoding::read::Read::read_var(&mut c).ok()
}

const WAIT: Duration = Duration::from_secs(10);

/// A test socket: its document, the custom tags heard, the last count ack and the close code.
struct Client {
    ws: Ws,
    doc: Doc,
    tags: std::collections::HashSet<u8>,
    count: Option<u64>,
    presence: Vec<String>,
    presence_ids: Vec<u64>,
    closed: Option<u16>,
}

impl Client {
    fn new(ws: Ws) -> Self {
        Self {
            ws,
            doc: Doc::new(),
            tags: std::collections::HashSet::new(),
            count: None,
            presence: Vec::new(),
            presence_ids: Vec::new(),
            closed: None,
        }
    }

    async fn send(&mut self, update: Vec<u8>) {
        self.doc
            .transact_mut()
            .apply_update(Update::decode_v1(&update).unwrap())
            .unwrap();
        self.ws.send(update_msg(update)).await.unwrap();
    }

    /// Asks for the room's whole document (sync step 1 with this socket's state vector).
    async fn sync(&mut self) {
        let sv = self.doc.transact().state_vector();
        let msg = Message::Sync(SyncMessage::SyncStep1(sv)).encode_v1();
        self.ws.send(WsMessage::Binary(msg.into())).await.unwrap();
    }

    /// Reads until `want` holds (true) or the socket closes / `wait` passes (false).
    async fn pump(&mut self, wait: Duration, want: impl Fn(&Self) -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + wait;
        while !want(self) {
            if self.closed.is_some() {
                return false;
            }
            let Ok(next) = tokio::time::timeout_at(deadline, self.ws.next()).await else {
                return false;
            };
            match next {
                Some(Ok(WsMessage::Binary(bytes))) => self.heard(&bytes),
                Some(Ok(WsMessage::Close(f))) => {
                    self.closed = Some(f.map_or(1005, |f| u16::from(f.code)));
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => self.closed = Some(self.closed.unwrap_or(1006)),
            }
        }
        true
    }

    fn heard(&mut self, bytes: &[u8]) {
        for m in messages(bytes) {
            match &m {
                Message::Sync(SyncMessage::SyncStep2(u) | SyncMessage::Update(u)) => {
                    let mut txn = self.doc.transact_mut();
                    txn.apply_update(Update::decode_v1(u).unwrap()).unwrap();
                }
                Message::Custom(tag, _) => {
                    self.tags.insert(*tag);
                    if let Some(n) = count_of(&m) {
                        self.count = Some(n);
                    }
                }
                Message::Awareness(u) => {
                    self.presence_ids
                        .extend(u.clients.keys().map(yrs::ClientID::get));
                    self.presence.extend(presence_of(&m));
                }
                _ => {}
            }
        }
    }

    async fn close_code(&mut self, wait: Duration) -> Option<u16> {
        self.pump(wait, |c| c.closed.is_some()).await;
        self.closed
    }

    fn text(&self) -> String {
        text_of(&self.doc)
    }
}

#[tokio::test]
async fn two_sockets_converge_and_acks_follow_the_store() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let (ada, bob) = (issue(user(ADA)), issue(user(BOB)));
    let mut a = Client::new(server.connect(kit.page, &ada, true).await);
    let mut b = Client::new(server.connect(kit.page, &bob, false).await);
    assert!(
        a.pump(WAIT, |c| c.count == Some(0)).await,
        "an ack=1 socket starts at count 0"
    );
    a.send(markdown_update("# Plan\n\nhello from ada")).await;
    assert!(
        a.pump(WAIT, |c| c.count == Some(1) && c.tags.contains(&100))
            .await,
        "count 1 (102) and durable (100)"
    );
    let stored: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.docs_page_updates WHERE page_id = $1 AND person_id = $2",
    )
    .bind(kit.page)
    .bind(ADA)
    .fetch_one(&kit.pool)
    .await
    .unwrap();
    assert_eq!(stored, 1, "the count ack follows the store");
    assert!(b.pump(WAIT, |c| c.text().contains("hello from ada")).await);
    b.send(markdown_update("from bob")).await;
    assert!(a.pump(WAIT, |c| c.text().contains("from bob")).await);
    assert!(b.pump(WAIT, |c| c.text().contains("from bob")).await);
    assert_eq!(a.text(), b.text());
    assert!(
        b.tags.is_empty(),
        "a socket without ack=1 hears no acks: {:?}",
        b.tags
    );
    server.stop().await;
    kit.close().await;
}

#[tokio::test]
async fn derive_fills_content_text_and_outline() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let mut a = server.connect(kit.page, &issue(user(ADA)), true).await;
    let da = Doc::new();
    a.send(update_msg(markdown_update(
        "# Launch plan\n\nship the rooms, see [the spec](https://example.org/spec)",
    )))
    .await
    .unwrap();
    assert!(
        read_until(&mut a, &da, WAIT, |m| count_of(m) == Some(1))
            .await
            .is_some()
    );
    let mut row = None;
    for _ in 0..100 {
        let got: (serde_json::Value, String, serde_json::Value, i64) = sqlx::query_as(
            "SELECT content_json, content_text, outline, content_rev FROM omz.docs_pages WHERE id = $1",
        )
        .bind(kit.page)
        .fetch_one(&kit.pool)
        .await
        .unwrap();
        if got.3 > 0 {
            row = Some(got);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (json, text, outline, _) = row.expect("derived within 10 s");
    assert!(text.contains("ship the rooms"), "{text}");
    assert!(json.to_string().contains("ship the rooms"));
    assert_eq!(outline[0]["text"], "Launch plan");
    assert_eq!(outline[0]["level"], 1);
    let links: Vec<String> =
        sqlx::query_scalar("SELECT target FROM omz.docs_page_links WHERE from_page = $1")
            .bind(kit.page)
            .fetch_all(&kit.pool)
            .await
            .unwrap();
    assert_eq!(links, ["url:https://example.org/spec"]);
    server.stop().await;
    kit.close().await;
}

/// Under the 8 MiB message limit: four of these fill a page to 30.5 MiB.
const CHUNK: usize = 8_000_000;

fn big_text(doc: &Doc, n: usize) -> Vec<u8> {
    let before = doc.transact().state_vector();
    {
        let mut txn = doc.transact_mut();
        let t = txn.get_or_insert_text("qa_big");
        let at = t.len(&txn);
        t.insert(&mut txn, at, &"x".repeat(n));
    }
    doc.transact().encode_state_as_update_v1(&before)
}

#[tokio::test]
async fn the_page_full_signal_and_close() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let mut a = Client::new(server.connect(kit.page, &issue(user(ADA)), true).await);
    let mine = Doc::new();
    for n in 1..=4_u64 {
        a.send(big_text(&mine, CHUNK)).await;
        assert!(
            a.pump(Duration::from_secs(60), |c| c.count == Some(n))
                .await,
            "chunk {n} acknowledged"
        );
        assert_eq!(
            a.tags.contains(&103),
            n == 4,
            "near full (103) only past 75%"
        );
    }
    a.send(big_text(&mine, 3_000_000)).await;
    assert_eq!(a.close_code(Duration::from_secs(60)).await, Some(4413));
    assert_eq!(a.count, Some(4), "the refused update is never acknowledged");
    server.stop().await;
    kit.close().await;
}

fn awareness(client: u64, json: &str) -> WsMessage {
    let entry = AwarenessUpdateEntry {
        clock: 1,
        json: json.into(),
    };
    let update = AwarenessUpdate {
        clients: HashMap::from([(yrs::ClientID::new(client), entry)]),
    };
    WsMessage::Binary(Message::Awareness(update).encode_v1().into())
}

fn presence_of(m: &Message) -> Vec<String> {
    let Message::Awareness(u) = m else {
        return Vec::new();
    };
    u.clients.values().map(|e| e.json.to_string()).collect()
}

#[tokio::test]
async fn awareness_cannot_spoof_another_person() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let mut a = Client::new(server.connect(kit.page, &issue(user(ADA)), false).await);
    let mut b = Client::new(server.connect(kit.page, &issue(user(BOB)), false).await);
    let spoof = format!(r#"{{"user":{{"id":"{BOB}","name":"Bob"}}}}"#);
    a.ws.send(awareness(77, &spoof)).await.unwrap();
    let own = format!(r#"{{"user":{{"id":"{ADA}","name":"Ada"}},"agent":{{"id":"x"}}}}"#);
    a.ws.send(awareness(78, &own)).await.unwrap();
    assert!(
        b.pump(WAIT, |c| c
            .presence
            .iter()
            .any(|s| s.contains(&ADA.to_string())))
            .await
    );
    assert!(
        b.presence.iter().all(|s| !s.contains(&BOB.to_string())),
        "{:?}",
        b.presence
    );
    assert!(
        b.presence.iter().all(|s| !s.contains("agent")),
        "{:?}",
        b.presence
    );
    assert!(
        !a.pump(Duration::from_millis(200), |c| c.closed.is_some())
            .await
    );
    server.stop().await;
    kit.close().await;
}

#[tokio::test]
async fn caps_close_with_their_codes() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let ada = issue(user(ADA));
    let mut held = Vec::new();
    for _ in 0..live::MAX_SOCKETS_PER_PERSON_PAGE {
        held.push(server.connect(kit.page, &ada, false).await);
    }
    let over = server
        .try_connect(
            kit.page,
            &[("authorization", format!("Bearer {ada}"))],
            false,
        )
        .await;
    assert_eq!(
        over.as_ref().err().and_then(refused_status),
        Some(http::StatusCode::TOO_MANY_REQUESTS)
    );
    let mut one = held.pop().unwrap();
    let huge = vec![0_u8; crate::room::ws::MAX_MESSAGE_BYTES + 1024];
    drop(one.send(WsMessage::Binary(huge.into())).await);
    assert!(matches!(
        close_code(&mut one, WAIT).await,
        Some(1009 | 1006)
    ));
    let mut bad = held.pop().unwrap();
    bad.send(WsMessage::Binary(vec![0_u8, 7, 0].into()))
        .await
        .unwrap();
    assert_eq!(close_code(&mut bad, WAIT).await, Some(1007));
    let unknown = server
        .try_connect(
            Uuid::now_v7(),
            &[("authorization", format!("Bearer {ada}"))],
            false,
        )
        .await;
    assert_eq!(
        unknown.as_ref().err().and_then(refused_status),
        Some(http::StatusCode::NOT_FOUND)
    );
    drop(held);
    server.stop().await;
    kit.close().await;
}

#[tokio::test]
async fn sockets_close_soon_after_access_is_removed() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    live::live(&server.state).set_sweep_every(Duration::from_millis(200));
    let (ada, bob) = (issue(user(ADA)), issue(user(BOB)));
    let mut a = server.connect(kit.page, &ada, false).await;
    let mut b = server.connect(kit.page, &bob, false).await;
    let mut conn = kit.pool.acquire().await.unwrap();
    grants::replace(&mut conn, kit.acl, &[(person_key(ADA), Level::Edit)], None)
        .await
        .unwrap();
    drop(conn);
    let began = std::time::Instant::now();
    assert_eq!(
        close_code(&mut b, Duration::from_secs(30)).await,
        Some(4403)
    );
    assert!(began.elapsed() < Duration::from_secs(30));
    let mut conn = kit.pool.acquire().await.unwrap();
    grants::replace(&mut conn, kit.acl, &[(person_key(ADA), Level::View)], None)
        .await
        .unwrap();
    drop(conn);
    assert_eq!(
        close_code(&mut a, Duration::from_secs(30)).await,
        Some(4409)
    );
    let mut again = server.connect(kit.page, &ada, false).await;
    tokens().remove(&ada);
    assert_eq!(
        close_code(&mut again, Duration::from_secs(30)).await,
        Some(4401)
    );
    server.stop().await;
    kit.close().await;
}

#[tokio::test]
async fn cookie_sockets_need_our_origin_and_bearer_needs_none() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let ada = issue(user(ADA));
    let cookie = ("cookie", format!("omz_session={ada}"));
    let no_origin = server
        .try_connect(kit.page, std::slice::from_ref(&cookie), false)
        .await;
    assert_eq!(
        no_origin.as_ref().err().and_then(refused_status),
        Some(http::StatusCode::FORBIDDEN)
    );
    let evil = server
        .try_connect(
            kit.page,
            &[cookie.clone(), ("origin", "https://evil.example".into())],
            false,
        )
        .await;
    assert_eq!(
        evil.as_ref().err().and_then(refused_status),
        Some(http::StatusCode::FORBIDDEN)
    );
    let ours = server
        .try_connect(
            kit.page,
            &[cookie.clone(), ("origin", format!("https://{DOMAIN}"))],
            false,
        )
        .await;
    assert!(ours.is_ok());
    settings::set(
        &kit.pool,
        omz_identity::PUBLIC_URL_SETTING,
        &"https://wiki.example.net".to_owned(),
    )
    .await
    .unwrap();
    let moved = server
        .try_connect(
            kit.page,
            &[cookie, ("origin", "https://wiki.example.net".into())],
            false,
        )
        .await;
    assert!(moved.is_ok(), "the stored public URL is read live");
    let bearer = server
        .try_connect(
            kit.page,
            &[("authorization", format!("Bearer {ada}"))],
            false,
        )
        .await;
    assert!(bearer.is_ok());
    let anonymous = server
        .try_connect(kit.page, &[("origin", format!("https://{DOMAIN}"))], false)
        .await;
    assert!(anonymous.is_err());
    server.stop().await;
    kit.close().await;
}

#[tokio::test]
async fn stop_flushes_rooms_and_a_restart_keeps_every_acked_update() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let ada = issue(user(ADA));
    let mut a = Client::new(server.connect(kit.page, &ada, true).await);
    let mine = Doc::new();
    for n in 1..=5_u64 {
        a.send(big_text(&mine, 10)).await;
        assert!(a.pump(WAIT, |c| c.count == Some(n)).await);
    }
    let mut late = Vec::new();
    for _ in 0..20 {
        late.push(big_text(&mine, 1));
    }
    for u in late {
        a.send(u).await;
    }
    let stopping = tokio::spawn(server.stop());
    let code = a.close_code(Duration::from_secs(20)).await;
    stopping.await.unwrap();
    assert_eq!(code, Some(1001));
    let acked = usize::try_from(a.count.unwrap()).unwrap();
    assert!(acked >= 5);
    let again = Server::start(&kit).await;
    let mut c = Client::new(again.connect(kit.page, &ada, false).await);
    c.sync().await;
    let want = 5 * 10 + (acked - 5);
    let len = |c: &Client| {
        let txn = c.doc.transact();
        txn.get_text("qa_big")
            .map_or(0, |t| t.get_string(&txn).len())
    };
    assert!(
        c.pump(WAIT, |c| len(c) >= want).await,
        "every acked update is kept: {} < {want}",
        len(&c)
    );
    again.stop().await;
    kit.close().await;
}

/// Serves the docs module's routes on 127.0.0.1 for the editor's `transport.live.test.ts` until `$OMZ_LIVE_HARNESS.stop`
/// exists. It writes the origin, page and a session for Ada to `$OMZ_LIVE_HARNESS` as shell assignments.
#[tokio::test]
#[ignore = "a harness for the editor's live transport test, run by hand"]
async fn serve_for_the_editor_transport_test() {
    let Ok(out) = env::var("OMZ_LIVE_HARNESS") else {
        return;
    };
    let Some(kit) = Kit::create().await else {
        return;
    };
    let state = kit.state().await;
    let app = (crate::spec().routes)(state.clone())
        .layer(middleware::from_fn_with_state(state.clone(), authenticate));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let ada = issue(user(ADA));
    let stop = format!("{out}.stop");
    std::fs::write(
        &out,
        format!(
            "DOCS_LIVE_ORIGIN=http://{addr}\nDOCS_LIVE_PAGE={}\nDOCS_LIVE_SESSION={ada}\nDOCS_LIVE_ALLOWED_ORIGIN=https://{DOMAIN}\n",
            kit.page
        ),
    )
    .unwrap();
    for _ in 0..600 {
        if std::path::Path::new(&stop).exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let stored: i64 = sqlx::query_scalar("SELECT content_rev FROM omz.docs_pages WHERE id = $1")
        .bind(kit.page)
        .fetch_one(&kit.pool)
        .await
        .unwrap();
    live::stop(&state).await;
    task.abort();
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM omz.docs_page_updates WHERE page_id = $1")
            .bind(kit.page)
            .fetch_one(&kit.pool)
            .await
            .unwrap_or(0);
    std::fs::write(
        format!("{out}.result"),
        format!("content_rev={stored} update_rows={rows}\n"),
    )
    .unwrap();
    kit.close().await;
}

async fn add_page(kit: &Kit, title: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO omz.docs_pages (space_id, position, acl_id, title)
         SELECT space_id, $2, acl_id, $2 FROM omz.docs_pages WHERE id = $1 RETURNING id",
    )
    .bind(kit.page)
    .bind(title)
    .fetch_one(&kit.pool)
    .await
    .unwrap()
}

async fn store_row(kit: &Kit, page: Uuid, update: &[u8]) {
    sqlx::query("INSERT INTO omz.docs_page_updates (page_id, \"update\") VALUES ($1, $2)")
        .bind(page)
        .bind(update)
        .execute(&kit.pool)
        .await
        .unwrap();
}

async fn derived_text(kit: &Kit, page: Uuid) -> String {
    sqlx::query_scalar("SELECT content_text FROM omz.docs_pages WHERE id = $1")
        .bind(page)
        .fetch_one(&kit.pool)
        .await
        .unwrap()
}

#[tokio::test]
#[expect(clippy::too_many_lines, reason = "one boot-to-stop catch-up story")]
async fn catch_up_derives_what_fell_behind_at_boot_and_at_stop() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let state = kit.state().await;
    let second = add_page(&kit, "b").await;
    let quiet = add_page(&kit, "c").await;
    let broken = add_page(&kit, "d").await;
    store_row(&kit, kit.page, &markdown_update("first page words")).await;
    store_row(&kit, second, &markdown_update("second page words")).await;
    store_row(&kit, broken, &[0xff, 0xff, 0xff]).await;
    let mut held = kit.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM omz.docs_pages WHERE id = $1 FOR UPDATE")
        .bind(second)
        .execute(&mut *held)
        .await
        .unwrap();
    let swept = crate::catchup::sweep(&state).await.unwrap();
    assert_eq!(
        swept,
        crate::catchup::Caught {
            derived: 2,
            failed: 1,
            ..crate::catchup::Caught::default()
        }
    );
    held.rollback().await.unwrap();
    assert_eq!(derived_text(&kit, second).await, "");
    assert_eq!(
        crate::catchup::sweep(&state).await.unwrap(),
        crate::catchup::Caught {
            derived: 1,
            ..crate::catchup::Caught::default()
        }
    );
    assert_eq!(
        derived_text(&kit, broken).await,
        "",
        "an unreadable row does not stall the sweep"
    );
    assert!(
        derived_text(&kit, kit.page)
            .await
            .contains("first page words")
    );
    assert!(
        derived_text(&kit, second)
            .await
            .contains("second page words")
    );
    assert_eq!(derived_text(&kit, quiet).await, "");
    assert_eq!(
        crate::catchup::sweep(&state).await.unwrap(),
        crate::catchup::Caught::default()
    );
    assert!(live::rooms(&state).unwrap().evict_now(second));
    store_row(&kit, second, Update::EMPTY_V1).await;
    assert_eq!(
        crate::catchup::sweep(&state).await.unwrap(),
        crate::catchup::Caught {
            unchanged: 1,
            ..crate::catchup::Caught::default()
        }
    );
    assert_eq!(
        crate::catchup::sweep(&state).await.unwrap(),
        crate::catchup::Caught::default(),
        "an unchanged derive still moves the page past its rows"
    );
    let loaded: Vec<Uuid> = live::rooms(&state)
        .unwrap()
        .all()
        .iter()
        .map(|r| r.id)
        .collect();
    assert!(loaded.contains(&kit.page), "{loaded:?}");
    store_row(&kit, kit.page, &markdown_update("more words")).await;
    let none = crate::catchup::drain(&state, Duration::ZERO).await;
    assert_eq!(
        none,
        crate::catchup::Caught {
            skipped: 1,
            ..crate::catchup::Caught::default()
        }
    );
    let drained = crate::catchup::drain(&state, Duration::from_secs(5)).await;
    assert_eq!(drained.failed + drained.skipped, 0, "{drained:?}");
    assert_eq!(drained.derived + drained.unchanged, 1, "{drained:?}");
    store_row(&kit, kit.page, &markdown_update("words after")).await;
    state.db().unwrap().pool().close().await;
    let unreachable = crate::catchup::drain(&state, Duration::from_secs(5)).await;
    assert!(unreachable.skipped > 0, "{unreachable:?}");
    assert_eq!(
        unreachable.derived + unreachable.unchanged + unreachable.failed,
        0
    );
    live::stop(&state).await;
    kit.close().await;
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one write story from agent to viewer"
)]
async fn server_writes_reach_open_editors_and_derive_before_the_answer() {
    use crate::caller::{Caller, Origin};
    use crate::content::{self, Format, Wrote};
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let mut a = Client::new(server.connect(kit.page, &issue(user(BOB)), true).await);
    a.sync().await;
    let agent = Caller::resolve(&server.state, &user(ADA), Origin::Agent)
        .await
        .unwrap();
    let doc = content::parse(
        Format::Markdown,
        serde_json::json!("# Plan\n\nserver words"),
    )
    .unwrap();
    let wrote = content::write_doc(&server.state, &agent, kit.page, doc)
        .await
        .unwrap();
    assert_eq!(
        wrote,
        Wrote {
            content_rev: Some(1),
            stored: true
        }
    );
    assert_eq!(
        content::stored_rev(&server.state, kit.page).await.unwrap(),
        1
    );
    assert!(
        content::stored_rev(&server.state, Uuid::now_v7())
            .await
            .is_err()
    );
    assert!(derived_text(&kit, kit.page).await.contains("server words"));
    assert!(
        a.pump(WAIT, |c| c.text().contains("server words")
            && c.presence.iter().any(|p| p.contains("Agent")))
            .await,
        "text {:?} presence {:?}",
        a.text(),
        a.presence
    );
    let direct = Caller::resolve(&server.state, &user(BOB), Origin::Direct)
        .await
        .unwrap();
    let again = content::parse(
        Format::Markdown,
        serde_json::json!("# Plan\n\nserver words\n\nbob adds"),
    )
    .unwrap();
    let presence_before = a.presence.len();
    let second = content::write_doc(&server.state, &direct, kit.page, again)
        .await
        .unwrap();
    assert_eq!(second.content_rev, Some(2));
    assert!(a.pump(WAIT, |c| c.text().contains("bob adds")).await);
    assert!(
        a.presence_ids
            .iter()
            .all(|id| *id != 1 && u32::try_from(*id).is_ok()),
        "agent presence takes a fresh 32-bit client id: {:?}",
        a.presence_ids
    );
    let mut conn = kit.pool.acquire().await.unwrap();
    grants::replace(&mut conn, kit.acl, &[(person_key(ADA), Level::View)], None)
        .await
        .unwrap();
    drop(conn);
    let viewer = Caller::resolve_fresh(&server.state, &user(ADA), Origin::Direct)
        .await
        .unwrap();
    let refused = content::parse(Format::Markdown, serde_json::json!("viewer words")).unwrap();
    assert!(
        content::write_doc(&server.state, &viewer, kit.page, refused)
            .await
            .is_err()
    );
    assert!(!derived_text(&kit, kit.page).await.contains("viewer words"));
    crate::landed::audit(
        &server.state,
        &agent,
        kit.page,
        "docs.page.content",
        serde_json::json!(3),
    )
    .await;
    let logged: serde_json::Value = sqlx::query_scalar(
        "SELECT data FROM omz.audit_log WHERE action = 'docs.page.content' AND target = $1",
    )
    .bind(format!("page:{}", kit.page))
    .fetch_one(&kit.pool)
    .await
    .unwrap();
    assert_eq!(logged["counts"], 3);
    assert_eq!(logged["via_agent"], true);
    assert!(
        !a.presence[presence_before..]
            .iter()
            .any(|p| p.contains("Agent")),
        "a direct writer does not show as an agent"
    );
    server.stop().await;
    kit.close().await;
}

#[tokio::test]
async fn a_write_answered_before_its_store_derives_once_stored() {
    use crate::caller::{Caller, Origin};
    use crate::content::{self, Format, Wrote};
    let Some(kit) = Kit::create().await else {
        return;
    };
    let state = kit.state().await;
    let writer = Caller::resolve(&state, &user(ADA), Origin::Direct)
        .await
        .unwrap();
    assert_eq!(content::stored_rev(&state, kit.page).await.unwrap(), 0);
    let mut held = kit.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE omz.docs_page_updates IN EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .unwrap();
    let doc = content::parse(Format::Markdown, serde_json::json!("late words")).unwrap();
    let wrote = content::write_doc(&state, &writer, kit.page, doc)
        .await
        .unwrap();
    assert_eq!(
        wrote,
        Wrote {
            content_rev: None,
            stored: false
        }
    );
    assert_eq!(wrote.status(), http::StatusCode::ACCEPTED);
    held.rollback().await.unwrap();
    let mut rev = 0;
    for _ in 0..100 {
        rev = content::stored_rev(&state, kit.page).await.unwrap();
        if rev > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(rev, 1, "the completion derives the write once it is stored");
    assert!(derived_text(&kit, kit.page).await.contains("late words"));
    live::stop(&state).await;
    kit.close().await;
}

#[tokio::test]
async fn access_changes_close_sockets_at_once() {
    let Some(kit) = Kit::create().await else {
        return;
    };
    let server = Server::start(&kit).await;
    let (ada, bob) = (issue(user(ADA)), issue(user(BOB)));
    let mut a = Client::new(server.connect(kit.page, &ada, false).await);
    let mut b = Client::new(server.connect(kit.page, &bob, false).await);
    a.sync().await;
    b.sync().await;
    let mut conn = kit.pool.acquire().await.unwrap();
    grants::replace(&mut conn, kit.acl, &[(person_key(ADA), Level::Edit)], None)
        .await
        .unwrap();
    drop(conn);
    live::recheck(&server.state, Some(&[Uuid::now_v7()])).await;
    assert_eq!(b.close_code(Duration::from_millis(300)).await, None);
    let began = std::time::Instant::now();
    assert!(!live::access_changed(&server.state, &[kit.page]).await);
    assert_eq!(b.close_code(Duration::from_secs(5)).await, Some(4403));
    let mut conn = kit.pool.acquire().await.unwrap();
    grants::replace(&mut conn, kit.acl, &[(person_key(ADA), Level::View)], None)
        .await
        .unwrap();
    drop(conn);
    crate::caller::forget_principals(&server.state);
    live::recheck_people(&server.state, &[BOB]).await;
    assert_eq!(a.close_code(Duration::from_millis(300)).await, None);
    live::recheck_people(&server.state, &[ADA]).await;
    assert_eq!(a.close_code(Duration::from_secs(5)).await, Some(4409));
    assert!(began.elapsed() < live::SWEEP_EVERY);
    let rooms = live::rooms(&server.state).unwrap();
    let mut evicted = false;
    for _ in 0..50 {
        evicted = rooms.evict_now(kit.page);
        if evicted {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(evicted, "closed sockets leave the room");
    server.stop().await;
    kit.close().await;
}
