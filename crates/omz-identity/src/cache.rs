use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::Instant;

/// A string-keyed map whose entries stop being returned after their deadline.
#[derive(Debug)]
pub(crate) struct TtlMap<V> {
    entries: Mutex<HashMap<String, (V, Instant)>>,
}

impl<V: Clone> TtlMap<V> {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn get(&self, key: &str, now: Instant) -> Option<V> {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        match entries.get(key) {
            Some((value, until)) if now < *until => Some(value.clone()),
            Some(_) => {
                entries.remove(key);
                None
            }
            None => None,
        }
    }

    pub(crate) fn put(&self, key: String, value: V, until: Instant) {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(key, (value, until));
    }

    pub(crate) fn remove(&self, key: &str) {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(key);
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::TtlMap;

    #[test]
    fn entries_live_until_their_deadline() {
        let map = TtlMap::new();
        let now = Instant::now();
        map.put("a".into(), 1, now + Duration::from_secs(60));
        assert_eq!(map.get("a", now), Some(1));
        assert_eq!(map.get("a", now + Duration::from_secs(59)), Some(1));
        assert_eq!(map.get("a", now + Duration::from_secs(60)), None);
        assert_eq!(map.get("a", now), None, "expired entries are dropped");
        assert_eq!(map.get("b", now), None);
    }

    #[test]
    fn remove_forgets_one_entry() {
        let map = TtlMap::new();
        let now = Instant::now();
        map.put("a".into(), 1, now + Duration::from_secs(60));
        map.put("b".into(), 2, now + Duration::from_secs(60));
        map.remove("a");
        assert_eq!(map.get("a", now), None);
        assert_eq!(map.get("b", now), Some(2));
    }
}
