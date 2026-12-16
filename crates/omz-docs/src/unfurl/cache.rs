// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Process-wide caches and limits (keys are URLs; values are public web data, never per-caller): web previews
//! (LRU 2000, 24 h / 1 h), images (LRU 128, bodies at most 512 KB), single-flight page fetches, per-person limits.
//! They live in the server's state, so each test server has its own.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use omz_core::AppState;
use tokio::sync::watch;
use uuid::Uuid;

use super::fetch::{Image, Policy};
use super::policy::SafeUrl;
use super::web::{self, Budget, WebPreview};

pub const WEB_ENTRIES: usize = 2000;
pub const IMAGE_ENTRIES: usize = 128;
pub const MAX_CACHED_IMAGE_BYTES: usize = 512 << 10;
const POSITIVE_TTL: Duration = Duration::from_hours(24);
const NEGATIVE_TTL: Duration = Duration::from_hours(1);
const WINDOW: Duration = Duration::from_secs(60);
const MAX_LIMITED_KEYS: usize = 5000;

/// A bounded least-recently-used map with a time-to-live per entry.
#[derive(Debug)]
pub struct Lru<V> {
    cap: usize,
    tick: u64,
    map: HashMap<String, Slot<V>>,
    order: BTreeMap<u64, String>,
}

#[derive(Debug)]
struct Slot<V> {
    value: V,
    expires: Instant,
    tick: u64,
}

impl<V: Clone> Lru<V> {
    pub fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            tick: 0,
            map: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    pub fn get(&mut self, key: &str, now: Instant) -> Option<V> {
        let slot = self.map.get_mut(key)?;
        let old = slot.tick;
        self.order.remove(&old);
        if slot.expires <= now {
            self.map.remove(key);
            return None;
        }
        self.tick += 1;
        slot.tick = self.tick;
        self.order.insert(self.tick, key.to_owned());
        Some(slot.value.clone())
    }

    pub fn put(&mut self, key: String, value: V, ttl: Duration, now: Instant) {
        if let Some(old) = self.map.remove(&key) {
            self.order.remove(&old.tick);
        }
        while self.map.len() >= self.cap {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            self.map.remove(&oldest);
        }
        self.tick += 1;
        self.order.insert(self.tick, key.clone());
        self.map.insert(
            key,
            Slot {
                value,
                expires: now + ttl,
                tick: self.tick,
            },
        );
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
}

/// Whose per-minute window a fetch counts in: a person id, a rate-limit key and never an access key.
pub type Who = Uuid;

/// Sliding one-minute windows per caller (bounded: past the cap, idle keys are dropped first).
#[derive(Debug, Default)]
pub struct Limiter {
    hits: HashMap<Who, VecDeque<Instant>>,
}

impl Limiter {
    /// Records one hit for `key` unless it already had `limit` in the last minute.
    pub fn allow(&mut self, key: Who, limit: u32, now: Instant) -> bool {
        if self.hits.len() >= MAX_LIMITED_KEYS && !self.hits.contains_key(&key) {
            self.sweep(now);
        }
        let q = self.hits.entry(key).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) >= WINDOW) {
            q.pop_front();
        }
        if q.len() >= usize::try_from(limit).unwrap_or(usize::MAX) {
            return false;
        }
        q.push_back(now);
        true
    }

    // Memory stays bounded even with more active callers than the cap: then the windows restart.
    fn sweep(&mut self, now: Instant) {
        self.hits
            .retain(|_, q| q.back().is_some_and(|t| now.duration_since(*t) < WINDOW));
        if self.hits.len() >= MAX_LIMITED_KEYS {
            self.hits.clear();
        }
    }
}

type Shared = Option<Arc<WebPreview>>;
type Flight = watch::Receiver<Option<Shared>>;

/// The server's unfurl caches and limits.
#[derive(Debug)]
pub struct Caches {
    web: Mutex<Lru<Shared>>,
    images: Mutex<Lru<Option<Arc<Image>>>>,
    flights: Mutex<HashMap<String, Flight>>,
    page_limits: Mutex<Limiter>,
    image_limits: Mutex<Limiter>,
}

impl Default for Caches {
    fn default() -> Self {
        Self {
            web: Mutex::new(Lru::new(WEB_ENTRIES)),
            images: Mutex::new(Lru::new(IMAGE_ENTRIES)),
            flights: Mutex::default(),
            page_limits: Mutex::default(),
            image_limits: Mutex::default(),
        }
    }
}

/// The caches of `state`'s server.
pub fn caches(state: &AppState) -> Arc<Caches> {
    state.extension(Caches::default)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

enum Start {
    Hit(Shared),
    Wait(Flight),
    Limited,
}

/// A fetch's policy and the host names it must never reach.
#[derive(Clone, Debug)]
pub struct Reach {
    pub policy: Policy,
    pub blocked: Vec<String>,
}

impl Caches {
    /// The web preview of `u`: cached, or fetched once for every concurrent caller (the fetch runs on and warms
    /// the cache even when its callers stop waiting). `None`: refused, failed, empty, or past `who`'s `limit`
    /// per minute.
    pub async fn web_preview(
        self: &Arc<Self>,
        u: &SafeUrl,
        reach: Reach,
        who: Who,
        limit: u32,
    ) -> Shared {
        match self.start(u, reach, who, limit) {
            Start::Hit(hit) => hit,
            Start::Wait(rx) => wait(rx).await,
            Start::Limited => None,
        }
    }

    // Lock order: flights, then web or page_limits (the fetch task takes them one at a time).
    fn start(self: &Arc<Self>, u: &SafeUrl, reach: Reach, who: Who, limit: u32) -> Start {
        let mut flights = lock(&self.flights);
        if let Some(hit) = lock(&self.web).get(&u.key, Instant::now()) {
            return Start::Hit(hit);
        }
        if let Some(rx) = flights.get(&u.key) {
            return Start::Wait(rx.clone());
        }
        if !lock(&self.page_limits).allow(who, limit, Instant::now()) {
            return Start::Limited;
        }
        let (tx, rx) = watch::channel(None);
        flights.insert(u.key.clone(), rx.clone());
        tokio::spawn(Arc::clone(self).run(u.key.clone(), reach, tx));
        Start::Wait(rx)
    }

    async fn run(self: Arc<Self>, key: String, reach: Reach, tx: watch::Sender<Option<Shared>>) {
        let blocked: Vec<&str> = reach.blocked.iter().map(String::as_str).collect();
        let out = web::preview(reach.policy, &key, &blocked, Budget::page())
            .await
            .map(Arc::new);
        let ttl = if out.is_some() {
            POSITIVE_TTL
        } else {
            NEGATIVE_TTL
        };
        lock(&self.web).put(key.clone(), out.clone(), ttl, Instant::now());
        lock(&self.flights).remove(&key);
        tx.send_replace(Some(out));
    }

    /// A cached proxy answer for the exact signed `url`: `Some(None)` means it failed recently.
    pub fn cached_image(&self, url: &str) -> Option<Option<Arc<Image>>> {
        lock(&self.images).get(url, Instant::now())
    }

    /// Counts one image fetch for `who`; false past `limit` in the last minute.
    pub fn allow_image(&self, who: Who, limit: u32) -> bool {
        lock(&self.image_limits).allow(who, limit, Instant::now())
    }

    /// Keeps a proxy answer for the exact signed `url` (only bodies of at most 512 KB; failures for an hour).
    pub fn remember(&self, url: &str, image: Option<Arc<Image>>) {
        if image
            .as_ref()
            .is_some_and(|i| i.bytes.len() > MAX_CACHED_IMAGE_BYTES)
        {
            return;
        }
        let ttl = if image.is_some() {
            POSITIVE_TTL
        } else {
            NEGATIVE_TTL
        };
        lock(&self.images).put(url.to_owned(), image, ttl, Instant::now());
    }
}

async fn wait(mut rx: Flight) -> Shared {
    loop {
        if let Some(done) = rx.borrow_and_update().clone() {
            return done;
        }
        if rx.changed().await.is_err() {
            return rx.borrow().clone().flatten();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use uuid::Uuid;

    use super::{Limiter, Lru};

    #[test]
    fn the_lru_evicts_the_least_recent_and_expires_entries() {
        let now = Instant::now();
        let ttl = Duration::from_secs(10);
        let mut lru = Lru::new(2);
        lru.put("a".to_owned(), 1, ttl, now);
        lru.put("b".to_owned(), 2, ttl, now);
        assert_eq!(lru.get("a", now), Some(1));
        lru.put("c".to_owned(), 3, ttl, now);
        assert_eq!(lru.get("b", now), None);
        assert_eq!((lru.get("a", now), lru.get("c", now)), (Some(1), Some(3)));
        assert_eq!(lru.len(), 2);
        assert_eq!(lru.get("a", now + ttl), None);
        lru.put("c".to_owned(), 4, ttl, now);
        assert_eq!(lru.get("c", now), Some(4));
        assert_eq!(lru.len(), 1);
        assert!(!lru.is_empty());
    }

    #[test]
    fn limits_slide_per_person() {
        let now = Instant::now();
        let (ana, bo) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let mut limits = Limiter::default();
        assert!(limits.allow(ana, 2, now));
        assert!(limits.allow(ana, 2, now + Duration::from_secs(30)));
        assert!(!limits.allow(ana, 2, now + Duration::from_secs(59)));
        assert!(limits.allow(bo, 2, now + Duration::from_secs(59)));
        assert!(limits.allow(ana, 2, now + Duration::from_secs(60)));
        assert!(!limits.allow(ana, 2, now + Duration::from_secs(61)));
    }
}
