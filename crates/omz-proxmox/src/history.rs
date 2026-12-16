//! History straight from the hosts' own round-robin databases, kept a short while per timeframe.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

use crate::model::{Consolidation, History, Series, Timeframe};
use crate::pve::lenient;

/// What a history is of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Of {
    Node,
    Guest,
    Storage,
}

impl Of {
    /// `node:<id>`, `guest:<id>` or `storage:<id>`.
    pub(crate) fn parse(target: &str) -> Option<(Self, &str)> {
        let (kind, id) = target.split_once(':')?;
        let of = match kind {
            "node" => Self::Node,
            "guest" => Self::Guest,
            "storage" => Self::Storage,
            _ => return None,
        };
        (!id.is_empty()).then_some((of, id))
    }
}

/// How long an answer is reused: about one RRD step of its timeframe.
pub(crate) fn fresh_for(timeframe: Timeframe) -> Duration {
    Duration::from_secs(match timeframe {
        Timeframe::Hour => 30,
        Timeframe::Day => 120,
        Timeframe::Week => 300,
        Timeframe::Month | Timeframe::Year => 600,
    })
}

fn default_step(timeframe: Timeframe) -> i64 {
    match timeframe {
        Timeframe::Hour => 60,
        Timeframe::Day => 1800,
        Timeframe::Week => 10_800,
        Timeframe::Month => 43_200,
        Timeframe::Year => 604_800,
    }
}

fn column(points: &[Map<String, Value>], key: &str) -> Vec<Option<f64>> {
    points
        .iter()
        .map(|point| point.get(key).and_then(lenient::float))
        .collect()
}

/// The series `of` has, read from RRD points as Proxmox returns them; a point with only `time` is a gap.
pub(crate) fn series(of: Of, points: &[Map<String, Value>]) -> Series {
    let time = points
        .iter()
        .filter_map(|point| point.get("time").and_then(Value::as_i64))
        .collect();
    let col = |key| Some(column(points, key));
    match of {
        Of::Node => Series {
            time,
            cpu: col("cpu"),
            mem_used: col("memused"),
            mem_total: col("memtotal"),
            net_in: col("netin"),
            net_out: col("netout"),
            loadavg: col("loadavg"),
            iowait: col("iowait"),
            ..Series::default()
        },
        Of::Guest => Series {
            time,
            cpu: col("cpu"),
            mem_used: col("mem"),
            mem_total: col("maxmem"),
            net_in: col("netin"),
            net_out: col("netout"),
            disk_read: col("diskread"),
            disk_write: col("diskwrite"),
            ..Series::default()
        },
        Of::Storage => Series {
            time,
            used: col("used"),
            total: col("total"),
            ..Series::default()
        },
    }
}

pub(crate) fn history(
    target: &str,
    of: Of,
    timeframe: Timeframe,
    points: &[Map<String, Value>],
) -> History {
    let kept: Vec<Map<String, Value>> = points
        .iter()
        .filter(|point| point.get("time").and_then(Value::as_i64).is_some())
        .cloned()
        .collect();
    let series = series(of, &kept);
    let step_s = series
        .time
        .windows(2)
        .filter_map(|pair| match pair {
            [a, b] if b > a => Some(b - a),
            _ => None,
        })
        .min()
        .unwrap_or_else(|| default_step(timeframe));
    History {
        target: target.to_owned(),
        timeframe,
        step_s,
        series,
    }
}

type Key = (String, Timeframe, Consolidation);

/// Answers kept for [`fresh_for`].
#[derive(Debug, Default)]
pub(crate) struct Cache(Mutex<HashMap<Key, (Instant, Arc<History>)>>);

impl Cache {
    pub(crate) fn get(&self, key: &Key) -> Option<Arc<History>> {
        let held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        held.get(key)
            .filter(|(at, _)| at.elapsed() < fresh_for(key.1))
            .map(|(_, history)| Arc::clone(history))
    }

    pub(crate) fn put(&self, key: Key, history: Arc<History>) {
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        held.retain(|(_, timeframe, _), (at, _)| at.elapsed() < fresh_for(*timeframe));
        held.insert(key, (Instant::now(), history));
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};

    use super::{Of, history};
    use crate::model::Timeframe;

    fn points(fixture: &str) -> Vec<Map<String, Value>> {
        let doc: Value = serde_json::from_str(fixture).unwrap();
        serde_json::from_value(doc["data"].clone()).unwrap()
    }

    #[test]
    fn a_node_history_keeps_its_own_series_with_gaps() {
        let rrd = points(include_str!("../fixtures/rrd_node_hour.json"));
        let made = history("node:omzlab/pve-1", Of::Node, Timeframe::Hour, &rrd);
        let doc = serde_json::to_value(&made).unwrap();
        assert_eq!(made.step_s, 60);
        assert_eq!(made.series.time.len(), 60);
        let series = doc["series"].as_object().unwrap();
        let mut keys: Vec<&str> = series.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "cpu",
                "iowait",
                "loadavg",
                "mem_total",
                "mem_used",
                "net_in",
                "net_out",
                "time"
            ]
        );
        assert_eq!(series["cpu"][0], Value::Null, "the first point is a gap");
        assert_eq!(series["mem_total"][59], json!(8_114_155_520.0));
        assert!((series["net_in"][59].as_f64().unwrap() - 7984.173).abs() < 0.01);
        assert_eq!(series["time"][59], json!(1_797_444_600));
    }

    #[test]
    fn guest_and_storage_histories_name_their_series() {
        let lxc = history(
            "guest:omzlab/101",
            Of::Guest,
            Timeframe::Hour,
            &points(include_str!("../fixtures/rrd_lxc_hour.json")),
        );
        let doc = serde_json::to_value(&lxc).unwrap();
        for key in ["disk_read", "disk_write", "mem_used", "mem_total", "cpu"] {
            assert!(doc["series"][key].is_array(), "{key}");
        }
        assert!(doc["series"].get("loadavg").is_none());
        assert!((doc["series"]["mem_total"][58].as_f64().unwrap() - 536_870_912.0).abs() < 1.0);
        let storage = history(
            "storage:omzlab/pve-1/tank",
            Of::Storage,
            Timeframe::Hour,
            &points(include_str!("../fixtures/rrd_storage_hour.json")),
        );
        let doc = serde_json::to_value(&storage).unwrap();
        let mut keys: Vec<&str> = doc["series"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["time", "total", "used"]);
        assert_eq!(doc["series"]["total"][58], json!(9_882_050_560.0));
    }

    #[test]
    fn without_two_points_the_step_is_the_timeframe_default() {
        let one: Vec<Map<String, Value>> =
            serde_json::from_value(json!([{"time": 100, "used": 1}])).unwrap();
        assert_eq!(
            history("storage:a/b/c", Of::Storage, Timeframe::Week, &one).step_s,
            10_800
        );
        assert_eq!(
            Of::parse("guest:omzlab/101"),
            Some((Of::Guest, "omzlab/101"))
        );
        assert_eq!(Of::parse("vm:1"), None);
        assert_eq!(Of::parse("node:"), None);
    }
}
