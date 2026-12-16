//! Time bounds measured as the calling thread's CPU time (Linux `/proc/thread-self/schedstat`), so they hold on a
//! loaded or niced box; wall time where that file does not exist.
#![allow(dead_code)]
use std::time::{Duration, Instant};

pub struct Clock {
    cpu: Option<u64>,
    wall: Instant,
}

fn thread_ns() -> Option<u64> {
    let s = std::fs::read_to_string("/proc/thread-self/schedstat").ok()?;
    s.split_whitespace().next()?.parse().ok()
}

impl Clock {
    pub fn start() -> Self {
        Clock {
            cpu: thread_ns(),
            wall: Instant::now(),
        }
    }

    pub fn wall(&self) -> Duration {
        self.wall.elapsed()
    }

    /// CPU time within `cpu` and wall time within ten times that, so a change that blocks or sleeps still fails.
    pub fn assert_within(&self, label: &str, cpu: Duration) -> Duration {
        let (took, wall) = (self.elapsed(), self.wall());
        assert!(took < cpu, "{label}: {took:?} CPU >= {cpu:?}");
        assert!(wall < cpu * 10, "{label}: {wall:?} wall >= {:?}", cpu * 10);
        took
    }

    pub fn elapsed(&self) -> Duration {
        match (self.cpu, thread_ns()) {
            (Some(a), Some(b)) => Duration::from_nanos(b.saturating_sub(a)),
            _ => self.wall.elapsed(),
        }
    }
}
