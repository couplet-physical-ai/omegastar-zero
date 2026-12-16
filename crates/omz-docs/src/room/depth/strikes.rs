//! A client that keeps resending an update the room refuses is held off when it opens new sockets.
//! y-websocket reconnects and re-syncs that update.
//! Only refused updates are strikes, and only strikes set or lengthen a hold.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse as _, Response};
use uuid::Uuid;

/// Refused updates within [`WINDOW`] that start the first hold.
pub const STRIKES: usize = 3;
pub const WINDOW: Duration = Duration::from_secs(60);
/// Holds grow 5, 10, 20, 40, then 60 s per strike while the level lasts.
pub const FIRST_HOLD: Duration = Duration::from_secs(5);
pub const MAX_HOLD: Duration = Duration::from_secs(60);
/// The level falls back to none after this long without a strike.
pub const DECAY: Duration = Duration::from_secs(600);
/// Most (identity, room) entries kept; past it the expired go, then the longest-quiet.
pub const CAP: usize = 10_000;

/// Refused updates counted, and upgrades answered 429 because of a hold.
static STRUCK: AtomicU64 = AtomicU64::new(0);
static HELD: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
struct Entry {
    recent: Vec<Instant>,
    level: u32,
    last: Instant,
    until: Option<Instant>,
}

impl Entry {
    fn new(now: Instant) -> Self {
        Entry {
            recent: Vec::new(),
            level: 0,
            last: now,
            until: None,
        }
    }

    fn quiet(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last) >= DECAY && self.until.is_none_or(|u| u <= now)
    }

    fn strike(&mut self, now: Instant) {
        if self.quiet(now) {
            *self = Entry::new(now);
        }
        self.last = now;
        self.recent
            .retain(|t| now.saturating_duration_since(*t) < WINDOW);
        self.recent.push(now);
        if self.level > 0 || self.recent.len() >= STRIKES {
            self.level += 1;
            self.until = Some(now + hold(self.level));
        }
    }
}

/// The hold at `level`: 5, 10, 20, 40, then 60 s.
pub fn hold(level: u32) -> Duration {
    FIRST_HOLD
        .saturating_mul(1 << level.saturating_sub(1).min(4))
        .min(MAX_HOLD)
}

/// Strike history per (room, person or agent); bounded by `cap` entries.
#[derive(Debug)]
pub struct Strikes {
    map: HashMap<(Uuid, Uuid), Entry>,
    cap: usize,
}

impl Strikes {
    pub fn new(cap: usize) -> Self {
        Strikes {
            map: HashMap::new(),
            cap: cap.max(1),
        }
    }

    /// Counts a refused update of `who` in `room` at `now`.
    pub fn strike(&mut self, room: Uuid, who: Uuid, now: Instant) {
        if !self.map.contains_key(&(room, who)) && self.map.len() >= self.cap {
            self.make_room(now);
        }
        self.map
            .entry((room, who))
            .or_insert_with(|| Entry::new(now))
            .strike(now);
    }

    fn make_room(&mut self, now: Instant) {
        self.map.retain(|_, e| !e.quiet(now));
        while self.map.len() >= self.cap {
            let Some(oldest) = self.map.iter().min_by_key(|(_, e)| e.last).map(|(k, _)| *k) else {
                return;
            };
            self.map.remove(&oldest);
        }
    }

    /// How long `who` is still held off `room` at `now` (reading never changes a hold).
    pub fn held(&self, room: Uuid, who: Uuid, now: Instant) -> Option<Duration> {
        let until = self.map.get(&(room, who))?.until?;
        until.checked_duration_since(now).filter(|d| !d.is_zero())
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
}

fn table() -> &'static Mutex<Strikes> {
    static TABLE: OnceLock<Mutex<Strikes>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(Strikes::new(CAP)))
}

/// Counts a refused update of `who` (person or agent) in `room`.
pub fn refused(room: Uuid, who: Uuid) {
    STRUCK.fetch_add(1, Ordering::Relaxed);
    table()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .strike(room, who, Instant::now());
}

/// (refused updates, upgrades held off) since the process started.
pub fn counts() -> (u64, u64) {
    (STRUCK.load(Ordering::Relaxed), HELD.load(Ordering::Relaxed))
}

/// The answer to a socket opened while held off: `429 room_update_refused`, `Retry-After` in whole seconds, at least 1.
pub fn refusal(room: Uuid, who: Uuid) -> Option<Response> {
    let left = table()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .held(room, who, Instant::now())?;
    HELD.fetch_add(1, Ordering::Relaxed);
    let secs = (left.as_secs() + u64::from(left.subsec_nanos() > 0)).max(1);
    let mut res = omz_core::Error::Domain {
        status: StatusCode::TOO_MANY_REQUESTS,
        code: "room_update_refused",
        message: format!("this room refused your last updates; reconnect in {secs} s"),
        hint: "Your copy holds content the room refuses (nested too deep or unsupported): copy your work and reload.",
    }
    .into_response();
    res.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(secs));
    Some(res)
}
