//! Live docs pages in the app.
//! Base64 y-websocket frames travel between a page and `<server>/api/v1/docs/pages/{id}/live?ack=1`,
//! or the room path the page names, such as a Drive file's `/api/v1/drive/items/{id}/live?ack=1`.
//! Rust adds the session Bearer and pins the server's certificate as `omz_request` does,
//! so the session never reaches the web view.

use std::collections::HashMap;
use std::error::Error;
use std::str;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use omz_profile::{ProfileError, Secret, tls_config};
use serde::{Serialize, Serializer};
use tauri::State;
use tauri::async_runtime::spawn;
use tauri::ipc::Channel;
use tokio::net::TcpStream;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, USER_AGENT};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, connect_async_tls_with_config,
};

use crate::AppState;
use crate::server::{AppError, Server};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CLOSE_WAIT: Duration = Duration::from_secs(2);
/// The server's own message limit; images ride inside updates as `data:` URLs.
const MAX_MESSAGE: usize = 8 << 20;
const MAX_SOCKET_ID: usize = 64;
const MAX_ROOM_PATH: usize = 512;
const ROOM_PREFIX: &str = "/api/v1/";
const ROOM_SUFFIX: &str = "/live?ack=1";
const NORMAL: u16 = 1000;
const NO_STATUS: u16 = 1005;
/// A connection that ended without a close frame.
const ABNORMAL: u16 = 1006;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Sink = SplitSink<Socket, Message>;
type Stream = SplitStream<Socket>;
type End = (u16, String);

/// Why a page could not open its live socket; the web view receives the message as a string.
#[derive(Debug, thiserror::Error)]
pub(crate) enum DocsWsError {
    #[error(transparent)]
    App(#[from] AppError),
    #[error(transparent)]
    Profile(#[from] ProfileError),
    #[error("nobody is signed in: sign in, then open the page again")]
    SignedOut,
    #[error("{page} is not a docs page id")]
    Page { page: String },
    #[error("{path} is not a live room path")]
    Path { path: String },
    #[error("a socket id has 1 to {MAX_SOCKET_ID} bytes")]
    Socket,
    #[error("the server address {url} is neither http nor https")]
    Scheme { url: String },
}

impl Serialize for DocsWsError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut message = self.to_string();
        let mut source = self.source();
        while let Some(cause) = source {
            message = format!("{message}: {cause}");
            source = cause.source();
        }
        serializer.serialize_str(&message)
    }
}

/// One event for the page: `open`, then any number of `message`, then one `closed`.
/// A refused upgrade closes with 4000 + the HTTP status (4401, 4403, 4404, 4429), a transport failure with 1006.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Event {
    socket: String,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    b64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

impl Event {
    fn new(socket: &str, kind: &'static str) -> Self {
        Self {
            socket: socket.to_owned(),
            kind,
            b64: None,
            code: None,
            reason: None,
        }
    }

    fn message(socket: &str, frame: &[u8]) -> Self {
        Self {
            b64: Some(STANDARD.encode(frame)),
            ..Self::new(socket, "message")
        }
    }

    fn closed(socket: &str, (code, reason): End) -> Self {
        Self {
            code: Some(code),
            reason: Some(reason),
            ..Self::new(socket, "closed")
        }
    }
}

#[derive(Debug)]
enum Out {
    Frame(Vec<u8>),
    Close,
}

/// The open sockets by the page's id; clones share them.
#[derive(Debug, Default, Clone)]
pub(crate) struct Sockets(Arc<Mutex<HashMap<String, UnboundedSender<Out>>>>);

impl Sockets {
    fn locked(&self) -> MutexGuard<'_, HashMap<String, UnboundedSender<Out>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Registers `id`; a socket already open under it closes.
    fn put(&self, id: &str, tx: UnboundedSender<Out>) {
        if let Some(old) = self.locked().insert(id.to_owned(), tx) {
            drop(old.send(Out::Close));
        }
    }

    fn send(&self, id: &str, out: Out) -> bool {
        self.locked().get(id).is_some_and(|tx| tx.send(out).is_ok())
    }

    /// Drops `id` unless a newer socket took it over.
    fn forget(&self, id: &str, tx: &UnboundedSender<Out>) {
        let mut sockets = self.locked();
        if sockets.get(id).is_some_and(|t| t.same_channel(tx)) {
            sockets.remove(id);
        }
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_SOCKET_ID
}

/// A UUID in its 36-character dashed form, either case.
fn is_uuid(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == '-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

/// A live room path a page may name: `/api/v1/<segments>/live?ack=1`. It is at most [`MAX_ROOM_PATH`] bytes. Each
/// segment is non-empty, not `.` or `..`, and holds unreserved URL characters and [`plain_segment`]'s escapes only.
/// It may not hold `\`, whitespace, controls, or an escaped `/`, `\`, `.`, `%`, `?` or `#`.
/// KEEP: security; the web view picks the path, and the session Bearer rides along, so nothing else may pass.
fn valid_room_path(path: &str) -> bool {
    let Some(middle) = path
        .strip_prefix(ROOM_PREFIX)
        .and_then(|rest| rest.strip_suffix(ROOM_SUFFIX))
    else {
        return false;
    };
    path.len() <= MAX_ROOM_PATH
        && !path.contains("..")
        && middle
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && plain_segment(segment))
}

/// A path segment as `encodeURIComponent` writes it: unreserved characters, `!*'()` (which it leaves as they are),
/// and `%XX` only for a sub-delimiter, `:` or `@`.
/// Drive's file ids hold `$` and `!` (`<storage>$<space>!<node>`): the page sends `%24` and a raw `!`.
fn plain_segment(segment: &str) -> bool {
    // Split at `%` (no index arithmetic, so no loop can stall): the head is plain,
    // and each later piece starts with the two hex digits of an allowed escape.
    let mut pieces = segment.split('%');
    let head = pieces.next().unwrap_or_default();
    plain_chars(head)
        && pieces.all(|piece| {
            let (hex, rest) = (
                piece.get(..2).unwrap_or_default(),
                piece.get(2..).unwrap_or_default(),
            );
            hex.len() == 2
                && hex.bytes().all(|b| b.is_ascii_hexdigit())
                && u8::from_str_radix(hex, 16).is_ok_and(|c| b"!$&'()*+,;=:@".contains(&c))
                && plain_chars(rest)
        })
}

/// Unreserved characters and the ones `encodeURIComponent` leaves as they are (`!*'()`).
fn plain_chars(text: &str) -> bool {
    text.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'.' | b'_' | b'~' | b'!' | b'*' | b'\'' | b'(' | b')'
            )
    })
}

/// `wss://…` for an `https` server, `ws://…` for `http`, without a trailing slash.
fn socket_base(base: &str) -> Result<String, DocsWsError> {
    let base = base.trim_end_matches('/');
    if let Some(rest) = base.strip_prefix("https://") {
        Ok(format!("wss://{rest}"))
    } else if let Some(rest) = base.strip_prefix("http://") {
        Ok(format!("ws://{rest}"))
    } else {
        Err(DocsWsError::Scheme {
            url: base.to_owned(),
        })
    }
}

/// `wss://…/api/v1/docs/pages/{page}/live?ack=1` for an `https` server, `ws://…` for `http`.
fn ws_url(base: &str, page: &str) -> Result<String, DocsWsError> {
    if !is_uuid(page) {
        return Err(DocsWsError::Page {
            page: page.to_owned(),
        });
    }
    Ok(format!(
        "{}/api/v1/docs/pages/{page}/live?ack=1",
        socket_base(base)?
    ))
}

/// The room's socket URL: `path` on the server when the page names one, else the docs page's.
fn room_url(base: &str, page: &str, path: Option<&str>) -> Result<String, DocsWsError> {
    match path {
        None => ws_url(base, page),
        Some(path) if valid_room_path(path) => Ok(format!("{}{path}", socket_base(base)?)),
        Some(path) => Err(DocsWsError::Path {
            path: path.to_owned(),
        }),
    }
}

/// One page's socket: the page's id for it, where it connects, with which session and TLS.
/// A `ws://` address ignores the TLS settings.
struct Room {
    socket: String,
    url: String,
    session: Secret,
    connector: Connector,
}

impl Room {
    fn new(
        server: &Server,
        socket: &str,
        page: &str,
        path: Option<&str>,
    ) -> Result<Self, DocsWsError> {
        if !valid_id(socket) {
            return Err(DocsWsError::Socket);
        }
        let (base, session, fingerprint) = server.socket_parts();
        let url = room_url(base, page, path)?;
        let session = session.cloned().ok_or(DocsWsError::SignedOut)?;
        Ok(Self {
            socket: socket.to_owned(),
            url,
            session,
            connector: Connector::Rustls(Arc::new(tls_config(fingerprint)?)),
        })
    }
}

/// The close for a failed connect: a refused upgrade gives 4000 + its status and, as the reason,
/// the `error.code` of the server's error body when it has one.
fn refused(error: &WsError) -> End {
    if let WsError::Http(response) = error {
        let status = response.status();
        let code = response.body().as_deref().and_then(error_code);
        let reason = code.unwrap_or_else(|| format!("the server answered {status}"));
        (4000 + status.as_u16().min(999), reason)
    } else {
        (ABNORMAL, error.to_string())
    }
}

fn error_code(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    Some(value.get("error")?.get("code")?.as_str()?.to_owned())
}

async fn connect(room: &Room) -> Result<Socket, End> {
    let mut request = room
        .url
        .as_str()
        .into_client_request()
        .map_err(|error| refused(&error))?;
    let mut bearer =
        HeaderValue::from_str(&format!("Bearer {}", room.session.expose())).map_err(|error| {
            (
                ABNORMAL,
                format!("the session is not a header value: {error}"),
            )
        })?;
    bearer.set_sensitive(true);
    let headers = request.headers_mut();
    headers.insert(AUTHORIZATION, bearer);
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(concat!("omegastar-zero/", env!("CARGO_PKG_VERSION"))),
    );
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let connecting =
        connect_async_tls_with_config(request, Some(config), true, Some(room.connector.clone()));
    match timeout(CONNECT_TIMEOUT, connecting).await {
        Ok(Ok((socket, _))) => Ok(socket),
        Ok(Err(error)) => Err(refused(&error)),
        Err(_) => Err((ABNORMAL, "the connection timed out".to_owned())),
    }
}

/// Sends a close and waits a moment for the server's, so it reads every frame sent before.
async fn close(sink: &mut Sink, stream: &mut Stream) -> End {
    drop(sink.send(Message::Close(None)).await);
    let reply = async {
        while let Some(Ok(message)) = stream.next().await {
            if message.is_close() {
                return;
            }
        }
    };
    drop(timeout(CLOSE_WAIT, reply).await);
    (NORMAL, "closed".to_owned())
}

enum Incoming {
    Frame(Vec<u8>),
    Skip,
    End(End),
}

fn incoming(message: Option<Result<Message, WsError>>) -> Incoming {
    match message {
        Some(Ok(Message::Binary(frame))) => Incoming::Frame(frame.to_vec()),
        Some(Ok(Message::Text(_) | Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {
            Incoming::Skip
        }
        Some(Ok(Message::Close(frame))) => Incoming::End(frame.map_or_else(
            || (NO_STATUS, String::new()),
            |frame| (u16::from(frame.code), frame.reason.to_string()),
        )),
        Some(Err(error)) => Incoming::End((ABNORMAL, error.to_string())),
        None => Incoming::End((ABNORMAL, "the connection ended".to_owned())),
    }
}

/// Relays until either side closes or the page stops listening; the close code and reason.
async fn pump(
    socket: Socket,
    id: &str,
    mut rx: UnboundedReceiver<Out>,
    emit: &impl Fn(Event) -> bool,
) -> End {
    let (mut sink, mut stream) = socket.split();
    loop {
        let end = tokio::select! {
            out = rx.recv() => match out {
                Some(Out::Frame(frame)) => sink
                    .send(Message::Binary(frame.into()))
                    .await
                    .err()
                    .map(|error| (ABNORMAL, error.to_string())),
                Some(Out::Close) | None => Some(close(&mut sink, &mut stream).await),
            },
            message = stream.next() => match incoming(message) {
                Incoming::Frame(frame) if emit(Event::message(id, &frame)) => None,
                Incoming::Frame(_) => Some(close(&mut sink, &mut stream).await),
                Incoming::Skip => None,
                Incoming::End(end) => Some(end),
            },
        };
        if let Some(end) = end {
            return end;
        }
    }
}

async fn run(
    sockets: Sockets,
    room: Room,
    rx: UnboundedReceiver<Out>,
    tx: UnboundedSender<Out>,
    emit: impl Fn(Event) -> bool,
) {
    let end = match connect(&room).await {
        Ok(socket) => {
            emit(Event::new(&room.socket, "open"));
            pump(socket, &room.socket, rx, &emit).await
        }
        Err(end) => end,
    };
    sockets.forget(&room.socket, &tx);
    emit(Event::closed(&room.socket, end));
}

/// Connects in the background and reports through `emit`, which returns false once the page is gone.
fn open(sockets: &Sockets, room: Room, emit: impl Fn(Event) -> bool + Send + Sync + 'static) {
    let (tx, rx) = unbounded_channel();
    sockets.put(&room.socket, tx.clone());
    drop(spawn(run(sockets.clone(), room, rx, tx, emit)));
}

/// Queues frames for the server in order.
/// False when the socket is gone or a frame is not base64 of at most [`MAX_MESSAGE`] bytes.
fn send_frames(sockets: &Sockets, socket: &str, frames: &[String]) -> bool {
    frames.iter().all(|b64| match STANDARD.decode(b64) {
        Ok(frame) if frame.len() <= MAX_MESSAGE => sockets.send(socket, Out::Frame(frame)),
        Ok(_) | Err(_) => false,
    })
}

/// Opens page `page`'s live socket under the page-chosen id `socket`; its events arrive on `channel`.
/// A room that is not a docs page names its server `path` (checked by [`valid_room_path`]) instead.
#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
#[expect(
    clippy::too_many_arguments,
    reason = "tauri takes each field the page sends as its own argument"
)]
pub(crate) fn docs_ws_open(
    state: State<'_, AppState>,
    sockets: State<'_, Sockets>,
    socket: String,
    page: String,
    path: Option<String>,
    channel: Channel<Event>,
) -> Result<(), DocsWsError> {
    let room = Room::new(&state.server()?, &socket, &page, path.as_deref())?;
    open(&sockets, room, move |event| channel.send(event).is_ok());
    Ok(())
}

#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
pub(crate) fn docs_ws_send(
    sockets: State<'_, Sockets>,
    socket: String,
    frames: Vec<String>,
) -> bool {
    send_frames(&sockets, &socket, &frames)
}

/// Closes the socket after the frames already sent.
#[tauri::command]
#[cfg_attr(test, mutants::skip)]
#[expect(
    clippy::needless_pass_by_value,
    reason = "tauri hands command state over by value"
)]
pub(crate) fn docs_ws_close(sockets: State<'_, Sockets>, socket: String) {
    sockets.send(&socket, Out::Close);
}

#[cfg(test)]
mod tests {
    use std::net::{SocketAddr, TcpListener as StdListener};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use axum::extract::ws::{CloseFrame, Message as AxMessage, WebSocket, WebSocketUpgrade};
    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, StatusCode, Uri};
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use axum::{Json, Router};
    use axum_server::tls_rustls::RustlsConfig;
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use omz_profile::{Profile, Secret, fingerprint_of};
    use rcgen::CertifiedKey;
    use rustls::ServerConfig;
    use rustls::crypto::ring;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    use serde_json::json;
    use tokio::sync::mpsc::{self, UnboundedReceiver};
    use tokio::time::{sleep, timeout};
    use tokio_tungstenite::tungstenite::http::Response as HttpResponse;
    use tokio_tungstenite::tungstenite::protocol::CloseFrame as WsCloseFrame;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
    use tokio_tungstenite::tungstenite::{Error as WsError, Message as WsMessage};

    use super::{
        ABNORMAL, DocsWsError, Event, Incoming, MAX_MESSAGE, MAX_ROOM_PATH, Out, Room, Sockets,
        connect, incoming, is_uuid, open, refused, room_url, send_frames, valid_id,
        valid_room_path, ws_url,
    };
    use crate::server::{AppError, Server};

    const ID: &str = "0190a000-0000-7000-8000-00000000000a";
    const FORBIDDEN: &str = "0190a000-0000-7000-8000-00000000000f";
    const MISSING: &str = "0190a000-0000-7000-8000-00000000000e";
    const WAIT: Duration = Duration::from_secs(10);

    type Log = Arc<Mutex<Vec<String>>>;

    fn note(log: &Log, line: String) {
        log.lock().unwrap().push(line);
    }

    /// Echoes binary frames; `bye` makes it close with 4403, as a page whose access was removed.
    async fn room(mut socket: WebSocket, log: Log) {
        while let Some(Ok(message)) = socket.recv().await {
            match message {
                AxMessage::Binary(frame) if frame.as_ref() == b"bye" => {
                    let close = CloseFrame {
                        code: 4403,
                        reason: "revoked".into(),
                    };
                    socket.send(AxMessage::Close(Some(close))).await.unwrap();
                    return;
                }
                AxMessage::Binary(frame) => {
                    note(&log, format!("frame {}", STANDARD.encode(&frame)));
                    socket.send(AxMessage::Binary(frame)).await.unwrap();
                }
                AxMessage::Close(_) => {
                    note(&log, "close".to_owned());
                    return;
                }
                AxMessage::Text(_) | AxMessage::Ping(_) | AxMessage::Pong(_) => {}
            }
        }
    }

    async fn live(
        Path(page): Path<String>,
        uri: Uri,
        headers: HeaderMap,
        State(log): State<Log>,
        upgrade: WebSocketUpgrade,
    ) -> Response {
        if page == FORBIDDEN {
            let body = json!({"error": {"code": "docs_forbidden", "message": "no", "hint": ""}});
            return (StatusCode::FORBIDDEN, Json(body)).into_response();
        }
        if page == MISSING {
            return StatusCode::NOT_FOUND.into_response();
        }
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned()
        };
        note(&log, format!("path {uri}"));
        note(&log, format!("auth {}", header("authorization")));
        note(&log, format!("agent {}", header("user-agent")));
        upgrade
            .on_upgrade(move |socket| room(socket, log))
            .into_response()
    }

    struct Fixture {
        addr: SocketAddr,
        fingerprint: String,
        log: Log,
    }

    #[expect(
        deprecated,
        reason = "the app pins with the ring provider, so the test server uses it too"
    )]
    fn tls_server() -> Fixture {
        let CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["not-this-host.example".into()]).unwrap();
        let der = CertificateDer::from(cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
        let config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![der.clone()], key)
            .unwrap();
        let listener = StdListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let log = Log::default();
        let app = Router::new()
            .route("/api/v1/docs/pages/{page}/live", get(live))
            .route("/api/v1/drive/items/{page}/live", get(live))
            .with_state(Arc::clone(&log));
        let tls = RustlsConfig::from_config(Arc::new(config));
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .serve(app.into_make_service())
                .await
                .unwrap();
        });
        Fixture {
            addr,
            fingerprint: fingerprint_of(&der),
            log,
        }
    }

    fn server(url: &str, session: Option<&str>, fingerprint: Option<&str>) -> Server {
        Server::new(&Profile {
            url: url.to_owned(),
            session: session.map(Secret::new),
            fingerprint: fingerprint.map(str::to_owned),
            ..Profile::default()
        })
        .unwrap()
    }

    fn pinned_room(fixture: &Fixture, socket: &str, page: &str) -> Room {
        let url = format!("https://{}/", fixture.addr);
        let server = server(&url, Some("omz_s_1"), Some(&fixture.fingerprint));
        Room::new(&server, socket, page, None).unwrap()
    }

    async fn next(events: &mut UnboundedReceiver<Event>) -> Event {
        timeout(WAIT, events.recv()).await.unwrap().unwrap()
    }

    async fn logged(log: &Log, line: &str) -> Vec<String> {
        for _ in 0..200 {
            if log.lock().unwrap().iter().any(|l| l == line) {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
        log.lock().unwrap().clone()
    }

    fn event(socket: &str, kind: &str) -> serde_json::Value {
        json!({"socket": socket, "kind": kind})
    }

    fn to_json(event: &Event) -> serde_json::Value {
        serde_json::to_value(event).unwrap()
    }

    #[tokio::test]
    async fn relays_frames_over_the_pinned_tls_verifier_with_the_session() {
        let fixture = tls_server();
        let sockets = Sockets::default();
        let (tx, mut events) = mpsc::unbounded_channel();
        let room = pinned_room(&fixture, "ds1", ID);
        open(&sockets, room, move |event| tx.send(event).is_ok());
        assert_eq!(to_json(&next(&mut events).await), event("ds1", "open"));
        assert!(send_frames(&sockets, "ds1", &["AAEC".to_owned()]));
        assert_eq!(
            to_json(&next(&mut events).await),
            json!({"socket": "ds1", "kind": "message", "b64": "AAEC"})
        );
        assert!(send_frames(&sockets, "ds1", &[STANDARD.encode(b"bye")]));
        assert_eq!(
            to_json(&next(&mut events).await),
            json!({"socket": "ds1", "kind": "closed", "code": 4403, "reason": "revoked"})
        );
        assert!(!sockets.locked().contains_key("ds1"));
        let log = fixture.log.lock().unwrap().clone();
        assert_eq!(&log[0], &format!("path /api/v1/docs/pages/{ID}/live?ack=1"));
        assert_eq!(log[1], "auth Bearer omz_s_1");
        assert!(log[2].starts_with("agent omegastar-zero/"), "{log:?}");
    }

    #[tokio::test]
    async fn another_certificate_is_refused_pinned_or_not() {
        let fixture = tls_server();
        let url = format!("https://{}", fixture.addr);
        for fingerprint in [Some("00".repeat(32)), None] {
            let server = server(&url, Some("omz_s_1"), fingerprint.as_deref());
            let room = Room::new(&server, "ds1", ID, None).unwrap();
            let Err((code, reason)) = connect(&room).await else {
                panic!("connected to an unpinned certificate");
            };
            assert_eq!(code, ABNORMAL);
            assert!(reason.contains("certificate"), "{reason}");
        }
        assert!(fixture.log.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_refused_upgrade_closes_with_its_status_and_error_code() {
        let fixture = tls_server();
        let forbidden = connect(&pinned_room(&fixture, "ds1", FORBIDDEN)).await;
        assert_eq!(forbidden.err(), Some((4403, "docs_forbidden".to_owned())));
        let missing = connect(&pinned_room(&fixture, "ds1", MISSING)).await;
        assert_eq!(
            missing.err(),
            Some((4404, "the server answered 404 Not Found".to_owned()))
        );
    }

    #[tokio::test]
    async fn closing_sends_the_queued_frames_first() {
        let fixture = tls_server();
        let sockets = Sockets::default();
        let (tx, mut events) = mpsc::unbounded_channel();
        open(&sockets, pinned_room(&fixture, "ds2", ID), move |event| {
            tx.send(event).is_ok()
        });
        assert_eq!(to_json(&next(&mut events).await), event("ds2", "open"));
        assert!(send_frames(
            &sockets,
            "ds2",
            &["AQ==".to_owned(), "Ag==".to_owned()]
        ));
        assert!(sockets.send("ds2", Out::Close));
        let log = logged(&fixture.log, "close").await;
        assert_eq!(&log[3..], ["frame AQ==", "frame Ag==", "close"]);
        loop {
            let event = next(&mut events).await;
            if event.kind == "closed" {
                assert_eq!(
                    (event.code, event.reason),
                    (Some(1000), Some("closed".to_owned()))
                );
                break;
            }
        }
    }

    #[tokio::test]
    async fn a_page_that_stops_listening_closes_its_socket() {
        let fixture = tls_server();
        let sockets = Sockets::default();
        let (tx, mut events) = mpsc::unbounded_channel();
        open(&sockets, pinned_room(&fixture, "ds3", ID), move |event| {
            let listening = event.kind != "message";
            tx.send(event).is_ok() && listening
        });
        assert_eq!(to_json(&next(&mut events).await), event("ds3", "open"));
        assert!(send_frames(&sockets, "ds3", &["AQ==".to_owned()]));
        assert_eq!(next(&mut events).await.kind, "message");
        let closed = next(&mut events).await;
        assert_eq!(
            (closed.code, closed.reason),
            (Some(1000), Some("closed".to_owned()))
        );
        assert!(
            logged(&fixture.log, "close")
                .await
                .contains(&"close".to_owned())
        );
    }

    #[test]
    fn rooms_need_a_socket_id_a_page_id_and_a_session() {
        let pinned = server(
            "https://203.0.113.7:7443",
            Some("omz_s_1"),
            Some(&"ab".repeat(32)),
        );
        assert!(matches!(
            Room::new(&pinned, "", ID, None),
            Err(DocsWsError::Socket)
        ));
        assert!(matches!(
            Room::new(&pinned, "ds1", "personal", None),
            Err(DocsWsError::Page { page }) if page == "personal"
        ));
        let signed_out = server("https://203.0.113.7:7443", None, None);
        assert!(matches!(
            Room::new(&signed_out, "ds1", ID, None),
            Err(DocsWsError::SignedOut)
        ));
        let room = Room::new(&pinned, "ds1", ID, None).unwrap();
        assert_eq!(
            room.url,
            format!("wss://203.0.113.7:7443/api/v1/docs/pages/{ID}/live?ack=1")
        );
        assert_eq!(room.session.expose(), "omz_s_1");
        assert_eq!(room.socket, "ds1");
    }

    #[test]
    fn urls_only_for_page_ids_on_http_or_https() {
        assert_eq!(
            ws_url("https://docs.example.org/", ID).unwrap(),
            format!("wss://docs.example.org/api/v1/docs/pages/{ID}/live?ack=1")
        );
        let upper = ID.to_uppercase();
        assert_eq!(
            ws_url("http://127.0.0.1:8080", &upper).unwrap(),
            format!("ws://127.0.0.1:8080/api/v1/docs/pages/{upper}/live?ack=1")
        );
        for bad in [
            "",
            "personal",
            "../x",
            &format!("{ID}/x"),
            &ID.replace('-', "x"),
        ] {
            assert!(ws_url("https://docs.example.org", bad).is_err(), "{bad}");
        }
        assert!(matches!(
            ws_url("ftp://docs.example.org/", ID),
            Err(DocsWsError::Scheme { url }) if url == "ftp://docs.example.org"
        ));
    }

    #[tokio::test]
    async fn a_named_room_path_is_where_the_relay_connects() {
        let fixture = tls_server();
        let url = format!("https://{}/", fixture.addr);
        let server = server(&url, Some("omz_s_1"), Some(&fixture.fingerprint));
        let path = format!("/api/v1/drive/items/{ID}/live?ack=1");
        let room = Room::new(&server, "ds4", ID, Some(&path)).unwrap();
        let sockets = Sockets::default();
        let (tx, mut events) = mpsc::unbounded_channel();
        open(&sockets, room, move |event| tx.send(event).is_ok());
        assert_eq!(to_json(&next(&mut events).await), event("ds4", "open"));
        let log = fixture.log.lock().unwrap().clone();
        assert_eq!(log[0], format!("path {path}"));
        assert_eq!(log[1], "auth Bearer omz_s_1");
        assert!(sockets.send("ds4", Out::Close));
    }

    #[test]
    fn room_paths_are_api_live_paths_of_plain_segments() {
        let drive = format!("/api/v1/drive/items/{ID}/live?ack=1");
        let docs = format!("/api/v1/docs/pages/{ID}/live?ack=1");
        assert!(valid_room_path(&drive) && valid_room_path(&docs));
        assert!(valid_room_path("/api/v1/a-b_c.d~e/live?ack=1"));
        // A Drive file id as `encodeURIComponent` sends it: `<storage>$<space>!<node>` becomes `…%24…!…`.
        assert!(valid_room_path(
            "/api/v1/drive/items/0190a000-0000-7000-8000-00000000000a%240190a000-0000-7000-8000-00000000000b!n-1/live?ack=1"
        ));
        assert!(valid_room_path(
            "/api/v1/drive/items/0190a000-0000-7000-8000-00000000000a%240190a000-0000-7000-8000-00000000000b%21n-1/live?ack=1"
        ));
        assert!(valid_room_path("/api/v1/drive/items/a*b'c(d)/live?ack=1"));
        assert!(valid_room_path(
            "/api/v1/drive/items/a%2a%3A%40%3d/live?ack=1"
        ));
        assert!(valid_room_path("/api/v1/drive/items/%24a%21b/live?ack=1"));
        let head = "/api/v1/";
        let tail = "/live?ack=1";
        let longest = format!(
            "{head}{}{tail}",
            "a".repeat(MAX_ROOM_PATH - head.len() - tail.len())
        );
        assert_eq!(longest.len(), MAX_ROOM_PATH);
        assert!(valid_room_path(&longest));
        let too_long = format!(
            "{head}{}{tail}",
            "a".repeat(MAX_ROOM_PATH + 1 - head.len() - tail.len())
        );
        for bad in [
            "",
            "/api/v1/live?ack=1",
            "/api/v1//live?ack=1",
            "/api/v2/drive/items/x/live?ack=1",
            "api/v1/drive/items/x/live?ack=1",
            "/api/v1/drive/items/x/live",
            "/api/v1/drive/items/x/live?ack=1&x=1",
            "/api/v1/drive/items/x/live?ack=0",
            "/api/v1/drive/items/x/live?ack=1#f",
            "/api/v1/drive/../x/live?ack=1",
            "/api/v1/drive/a..b/live?ack=1",
            "/api/v1/drive/./x/live?ack=1",
            "/api/v1/drive//x/live?ack=1",
            "/api/v1/drive/items/x//live?ack=1",
            "/api/v1/drive\\items/x/live?ack=1",
            "/api/v1/drive/it ems/x/live?ack=1",
            "/api/v1/drive/items\t/x/live?ack=1",
            "/api/v1/drive/items\n/x/live?ack=1",
            "/api/v1/drive/items\u{7f}/x/live?ack=1",
            "/api/v1/drive/items/%2e%2e/live?ack=1",
            "/api/v1/drive/items/x%2Fy/live?ack=1",
            "/api/v1/drive/items/xy%21%2F/live?ack=1",
            "/api/v1/drive/items/x%5cy/live?ack=1",
            "/api/v1/drive/items/x%2E/live?ack=1",
            "/api/v1/drive/items/x%25/live?ack=1",
            "/api/v1/drive/items/x%3f/live?ack=1",
            "/api/v1/drive/items/x%23/live?ack=1",
            "/api/v1/drive/items/x%00/live?ack=1",
            "/api/v1/drive/items/x%20/live?ack=1",
            "/api/v1/drive/items/x%2/live?ack=1",
            "/api/v1/drive/items/x%/live?ack=1",
            "/api/v1/drive/items/x%zz/live?ack=1",
            "/api/v1/drive/items/x%+1/live?ack=1",
            "/api/v1/drive/items/x%24$/live?ack=1",
            "/api/v1/drive/items/x%24%/live?ack=1",
            "/api/v1/drive/items/x$y/live?ack=1",
            "/api/v1/drive/items/x?y=1/live?ack=1",
            "/api/v1/drive/items/é/live?ack=1",
            "/api/v1/drive/items/x:y/live?ack=1",
            "/api/v1/drive/items/@x/live?ack=1",
            &too_long,
        ] {
            assert!(!valid_room_path(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_named_path_replaces_the_page_and_a_bad_one_is_refused() {
        let drive = format!("/api/v1/drive/items/{ID}/live?ack=1");
        assert_eq!(
            room_url("https://files.example.org/", ID, Some(&drive)).unwrap(),
            format!("wss://files.example.org{drive}")
        );
        assert_eq!(
            room_url("http://127.0.0.1:8080", "not-a-page", Some(&drive)).unwrap(),
            format!("ws://127.0.0.1:8080{drive}")
        );
        assert_eq!(
            room_url("https://files.example.org", ID, None).unwrap(),
            ws_url("https://files.example.org", ID).unwrap()
        );
        assert!(matches!(
            room_url("https://files.example.org", ID, Some("/api/v1/../live?ack=1")),
            Err(DocsWsError::Path { path }) if path == "/api/v1/../live?ack=1"
        ));
        assert!(matches!(
            room_url("ftp://files.example.org", ID, Some(&drive)),
            Err(DocsWsError::Scheme { .. })
        ));
        let pinned = server(
            "https://203.0.113.7:7443",
            Some("omz_s_1"),
            Some(&"ab".repeat(32)),
        );
        assert!(matches!(
            Room::new(&pinned, "ds1", ID, Some("/api/v1/x//live?ack=1")),
            Err(DocsWsError::Path { .. })
        ));
        let room = Room::new(&pinned, "ds1", ID, Some(&drive)).unwrap();
        assert_eq!(room.url, format!("wss://203.0.113.7:7443{drive}"));
    }

    #[test]
    fn ids_and_uuids() {
        assert!(valid_id("ds1") && valid_id(&"a".repeat(64)));
        assert!(!valid_id("") && !valid_id(&"a".repeat(65)));
        assert!(is_uuid(ID) && is_uuid(&ID.to_uppercase()));
        assert!(!is_uuid("0190a000-0000-7000-8000-00000000000g"));
        assert!(!is_uuid("0190a000x0000-7000-8000-00000000000a"));
        assert!(!is_uuid("0190a000-0000-7000-8000-00000000000"));
        assert!(!is_uuid("0190a000-0000-7000-8000-00000000000aa"));
    }

    #[test]
    fn a_new_socket_under_the_same_id_closes_the_old_one() {
        let sockets = Sockets::default();
        let (a, mut ra) = mpsc::unbounded_channel();
        let (b, _rb) = mpsc::unbounded_channel();
        sockets.put("x", a.clone());
        assert!(ra.try_recv().is_err());
        sockets.put("x", b.clone());
        assert!(matches!(ra.try_recv(), Ok(Out::Close)));
        sockets.forget("x", &a);
        assert!(
            sockets.send("x", Out::Frame(vec![1])),
            "the newer socket stays"
        );
        sockets.forget("x", &b);
        assert!(!sockets.locked().contains_key("x"));
        assert!(!sockets.send("x", Out::Frame(vec![1])));
    }

    #[test]
    fn frames_must_be_base64_for_an_open_socket() {
        let sockets = Sockets::default();
        assert!(
            !send_frames(&sockets, "x", &["AAE=".to_owned()]),
            "no such socket"
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        sockets.put("x", tx);
        assert!(send_frames(
            &sockets,
            "x",
            &["AAE=".to_owned(), "Ag==".to_owned()]
        ));
        assert!(matches!(rx.try_recv(), Ok(Out::Frame(f)) if f == [0, 1]));
        assert!(matches!(rx.try_recv(), Ok(Out::Frame(f)) if f == [2]));
        assert!(!send_frames(&sockets, "x", &["not base64!".to_owned()]));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn frames_stop_at_the_message_limit() {
        let sockets = Sockets::default();
        let (tx, mut rx) = mpsc::unbounded_channel();
        sockets.put("x", tx);
        let largest = STANDARD.encode(vec![0_u8; MAX_MESSAGE]);
        assert!(send_frames(&sockets, "x", &[largest]));
        assert!(matches!(rx.try_recv(), Ok(Out::Frame(f)) if f.len() == MAX_MESSAGE));
        let too_large = STANDARD.encode(vec![0_u8; MAX_MESSAGE + 1]);
        assert!(!send_frames(&sockets, "x", &[too_large]));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn events_serialize_as_the_page_reads_them() {
        assert_eq!(to_json(&Event::new("s1", "open")), event("s1", "open"));
        assert_eq!(
            to_json(&Event::message("s1", &[0, 1, 2])),
            json!({"socket": "s1", "kind": "message", "b64": "AAEC"})
        );
        assert_eq!(
            to_json(&Event::closed("s1", (4403, "revoked".to_owned()))),
            json!({"socket": "s1", "kind": "closed", "code": 4403, "reason": "revoked"})
        );
    }

    #[test]
    fn binary_messages_are_frames_and_the_rest_is_skipped() {
        let frame = incoming(Some(Ok(WsMessage::binary(vec![1, 2]))));
        assert!(matches!(frame, Incoming::Frame(f) if f == [1, 2]));
        for message in [WsMessage::text("hi"), WsMessage::Ping(vec![1].into())] {
            assert!(matches!(incoming(Some(Ok(message))), Incoming::Skip));
        }
    }

    #[test]
    fn closes_and_failures_end_the_socket() {
        let close = WsCloseFrame {
            code: CloseCode::from(4404),
            reason: "gone".into(),
        };
        assert!(matches!(
            incoming(Some(Ok(WsMessage::Close(Some(close))))),
            Incoming::End((4404, reason)) if reason == "gone"
        ));
        assert!(matches!(
            incoming(Some(Ok(WsMessage::Close(None)))),
            Incoming::End((1005, reason)) if reason.is_empty()
        ));
        assert!(matches!(
            incoming(Some(Err(WsError::ConnectionClosed))),
            Incoming::End((ABNORMAL, _))
        ));
        assert!(matches!(incoming(None), Incoming::End((ABNORMAL, _))));
    }

    #[test]
    fn refusals_without_a_standard_body_name_the_status() {
        let other = br#"{"detail":"nope"}"#.to_vec();
        let response = HttpResponse::builder()
            .status(429)
            .body(Some(other))
            .unwrap();
        assert_eq!(
            refused(&WsError::Http(Box::new(response))),
            (4429, "the server answered 429 Too Many Requests".to_owned())
        );
        assert_eq!(
            refused(&WsError::ConnectionClosed),
            (ABNORMAL, WsError::ConnectionClosed.to_string())
        );
    }

    #[test]
    fn errors_serialize_with_their_causes() {
        let plain = serde_json::to_string(&DocsWsError::SignedOut).unwrap();
        assert_eq!(
            plain,
            "\"nobody is signed in: sign in, then open the page again\""
        );
        let body = AppError::Body(STANDARD.decode("***").unwrap_err());
        let text = serde_json::to_string(&DocsWsError::App(body)).unwrap();
        assert!(
            text.starts_with("\"the request body is not base64: "),
            "{text}"
        );
        assert!(text.len() > "\"the request body is not base64: \"".len());
    }
}
