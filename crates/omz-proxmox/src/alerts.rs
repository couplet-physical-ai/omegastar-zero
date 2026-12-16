//! Alerts: a condition found in each poll opens an alert once it has held for its sustain window.
//! The alert clears on the first poll that looks for it and does not find it.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use chrono::{DateTime, Duration, Utc};
use uuid::Uuid;

use crate::model::{Alert, AlertKind, Severity, Thresholds};

/// State alerts such as an offline node wait this long, so one missed poll alerts nobody.
pub(crate) const DEBOUNCE_S: i64 = 30;

/// A condition one poll found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Found {
    pub(crate) kind: AlertKind,
    pub(crate) severity: Severity,
    pub(crate) target: String,
    pub(crate) message: String,
}

impl Found {
    pub(crate) fn id(&self) -> String {
        format!("{}:{}", self.kind.as_str(), self.target)
    }
}

/// What one host's poll looked at: alerts of other kinds keep their state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Look {
    pub(crate) kinds: BTreeSet<AlertKind>,
    pub(crate) found: Vec<Found>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Change {
    Opened { host: Uuid, alert: Alert },
    Cleared { host: Uuid, alert: Alert },
}

/// How long `kind` must hold before it alerts.
pub(crate) fn sustain(kind: AlertKind, thresholds: &Thresholds) -> Duration {
    match kind {
        AlertKind::CpuHigh | AlertKind::MemHigh | AlertKind::StorageFull => {
            Duration::seconds(i64::from(thresholds.sustain_s))
        }
        AlertKind::NodeOffline | AlertKind::QuorumLost | AlertKind::HostUnreachable => {
            Duration::seconds(DEBOUNCE_S)
        }
        AlertKind::DiskFailing | AlertKind::ZfsDegraded | AlertKind::BackupFailed => {
            Duration::zero()
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Pending {
    host: Uuid,
    kind: AlertKind,
    since: DateTime<Utc>,
}

#[derive(Debug, Default)]
pub(crate) struct Alerts {
    open: BTreeMap<String, (Uuid, Alert)>,
    pending: HashMap<String, Pending>,
}

impl Alerts {
    /// Puts back the alerts that were open when the server stopped, without telling anyone again.
    pub(crate) fn restore(&mut self, open: Vec<(Uuid, Alert)>) {
        for (host, alert) in open {
            let pending = Pending {
                host,
                kind: alert.kind,
                since: alert.since,
            };
            self.pending.insert(alert.id.clone(), pending);
            self.open.insert(alert.id.clone(), (host, alert));
        }
    }

    pub(crate) fn list(&self) -> Vec<Alert> {
        let mut alerts: Vec<Alert> = self.open.values().map(|(_, a)| a.clone()).collect();
        alerts.sort_by(|a, b| b.severity.cmp(&a.severity).then(a.since.cmp(&b.since)));
        alerts
    }

    /// Applies one poll of `host`.
    pub(crate) fn observe(
        &mut self,
        host: Uuid,
        look: Look,
        now: DateTime<Utc>,
        wait: impl Fn(AlertKind) -> Duration,
    ) -> Vec<Change> {
        let mut changes = Vec::new();
        let seen: BTreeSet<String> = look.found.iter().map(Found::id).collect();
        let gone: Vec<String> = self
            .open
            .iter()
            .filter(|(id, (owner, alert))| {
                *owner == host && look.kinds.contains(&alert.kind) && !seen.contains(*id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            self.pending.remove(&id);
            if let Some((owner, alert)) = self.open.remove(&id) {
                changes.push(Change::Cleared { host: owner, alert });
            }
        }
        self.pending.retain(|id, pending| {
            pending.host != host || !look.kinds.contains(&pending.kind) || seen.contains(id)
        });
        for found in look.found {
            let id = found.id();
            let since = self
                .pending
                .entry(id.clone())
                .or_insert(Pending {
                    host,
                    kind: found.kind,
                    since: now,
                })
                .since;
            if self.open.contains_key(&id) || now - since < wait(found.kind) {
                continue;
            }
            let alert = Alert {
                id: id.clone(),
                severity: found.severity,
                kind: found.kind,
                target: found.target,
                message: found.message,
                since,
            };
            self.open.insert(id, (host, alert.clone()));
            changes.push(Change::Opened { host, alert });
        }
        changes
    }

    /// Clears every alert of a host that was removed.
    pub(crate) fn forget(&mut self, host: Uuid) -> Vec<Change> {
        let ids: Vec<String> = self
            .open
            .iter()
            .filter(|(_, (owner, _))| *owner == host)
            .map(|(id, _)| id.clone())
            .collect();
        self.pending.retain(|_, pending| pending.host != host);
        ids.into_iter()
            .filter_map(|id| {
                self.open
                    .remove(&id)
                    .map(|(host, alert)| Change::Cleared { host, alert })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use chrono::{Duration, TimeZone, Utc};
    use uuid::Uuid;

    use super::{Alerts, Change, Found, Look, sustain};
    use crate::model::{AlertKind, Settings, Severity};

    fn cpu(target: &str) -> Found {
        Found {
            kind: AlertKind::CpuHigh,
            severity: Severity::Warning,
            target: target.to_owned(),
            message: format!("{target} CPU at 97%"),
        }
    }

    fn look(kinds: &[AlertKind], found: Vec<Found>) -> Look {
        Look {
            kinds: kinds.iter().copied().collect::<BTreeSet<_>>(),
            found,
        }
    }

    fn wait(kind: AlertKind) -> Duration {
        sustain(kind, &Settings::default().thresholds)
    }

    #[test]
    fn a_condition_alerts_once_after_its_sustain_window_and_clears_when_gone() {
        let host = Uuid::from_u128(1);
        let t0 = Utc.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
        let mut alerts = Alerts::default();
        let all = [AlertKind::CpuHigh, AlertKind::NodeOffline];
        let at = |s: i64| t0 + Duration::seconds(s);
        assert_eq!(
            alerts.observe(host, look(&all, vec![cpu("node:lab/pve1")]), at(0), wait),
            []
        );
        assert_eq!(
            alerts.observe(host, look(&all, vec![cpu("node:lab/pve1")]), at(299), wait),
            []
        );
        let opened = alerts.observe(host, look(&all, vec![cpu("node:lab/pve1")]), at(300), wait);
        let [Change::Opened { alert, .. }] = opened.as_slice() else {
            panic!("{opened:?}");
        };
        assert_eq!(alert.id, "cpu_high:node:lab/pve1");
        assert_eq!(alert.since, t0);
        assert_eq!(
            alerts.observe(host, look(&all, vec![cpu("node:lab/pve1")]), at(305), wait),
            []
        );
        assert_eq!(alerts.list().len(), 1);
        let cleared = alerts.observe(host, look(&all, vec![]), at(310), wait);
        assert!(
            matches!(cleared.as_slice(), [Change::Cleared { alert, .. }] if alert.id == "cpu_high:node:lab/pve1")
        );
        assert_eq!(alerts.list(), []);
        assert_eq!(
            alerts.observe(host, look(&all, vec![cpu("node:lab/pve1")]), at(315), wait),
            [],
            "the window starts again"
        );
    }

    #[test]
    fn a_short_spike_never_alerts() {
        let host = Uuid::from_u128(1);
        let t0 = Utc.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
        let mut alerts = Alerts::default();
        let kinds = [AlertKind::CpuHigh];
        alerts.observe(host, look(&kinds, vec![cpu("node:a/b")]), t0, wait);
        alerts.observe(
            host,
            look(&kinds, vec![]),
            t0 + Duration::seconds(200),
            wait,
        );
        let later = alerts.observe(
            host,
            look(&kinds, vec![cpu("node:a/b")]),
            t0 + Duration::seconds(400),
            wait,
        );
        assert_eq!(later, []);
        assert_eq!(alerts.list(), []);
        let other = Uuid::from_u128(2);
        alerts.observe(
            other,
            look(&kinds, vec![]),
            t0 + Duration::seconds(600),
            wait,
        );
        let held = alerts.observe(
            host,
            look(&kinds, vec![cpu("node:a/b")]),
            t0 + Duration::seconds(700),
            wait,
        );
        assert_eq!(
            held.len(),
            1,
            "another host's poll keeps this host's window"
        );
    }

    #[test]
    fn kinds_a_poll_did_not_look_at_keep_their_alerts() {
        let host = Uuid::from_u128(1);
        let t0 = Utc.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
        let mut alerts = Alerts::default();
        let unreachable = Found {
            kind: AlertKind::HostUnreachable,
            severity: Severity::Critical,
            target: "host:1".to_owned(),
            message: "no answer".to_owned(),
        };
        let disk = Found {
            kind: AlertKind::DiskFailing,
            severity: Severity::Critical,
            target: "disk:lab/pve1:/dev/sda".to_owned(),
            message: "SMART FAILED".to_owned(),
        };
        let opened = alerts.observe(
            host,
            look(&[AlertKind::DiskFailing], vec![disk.clone()]),
            t0,
            wait,
        );
        assert_eq!(opened.len(), 1, "no sustain for a failing disk");
        let frozen = alerts.observe(
            host,
            look(&[AlertKind::HostUnreachable], vec![unreachable.clone()]),
            t0 + Duration::seconds(5),
            wait,
        );
        assert_eq!(frozen, []);
        let down = alerts.observe(
            host,
            look(&[AlertKind::HostUnreachable], vec![unreachable]),
            t0 + Duration::seconds(35),
            wait,
        );
        assert!(
            matches!(down.as_slice(), [Change::Opened { alert, .. }] if alert.kind == AlertKind::HostUnreachable)
        );
        assert!(alerts.list().iter().any(|a| a.id == disk.id()));
        let other = Uuid::from_u128(2);
        assert_eq!(
            alerts.observe(
                other,
                look(&AlertKind::ALL, vec![]),
                t0 + Duration::seconds(40),
                wait
            ),
            [],
            "another host clears nothing of this one"
        );
        let gone = alerts.forget(host);
        assert_eq!(gone.len(), 2);
        assert_eq!(alerts.list(), []);
    }

    #[test]
    fn restored_alerts_are_not_announced_again_and_clear_normally() {
        let host = Uuid::from_u128(1);
        let t0 = Utc.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
        let mut alerts = Alerts::default();
        let mut first = Alerts::default();
        let kinds = [AlertKind::DiskFailing];
        let disk = Found {
            kind: AlertKind::DiskFailing,
            severity: Severity::Critical,
            target: "disk:a/b:/dev/sdb".to_owned(),
            message: "SMART FAILED".to_owned(),
        };
        let opened = first.observe(host, look(&kinds, vec![disk.clone()]), t0, wait);
        let [Change::Opened { alert, .. }] = <[Change; 1]>::try_from(opened).unwrap() else {
            panic!("not opened");
        };
        alerts.restore(vec![(host, alert)]);
        assert_eq!(
            alerts.observe(
                host,
                look(&kinds, vec![disk]),
                t0 + Duration::seconds(60),
                wait
            ),
            []
        );
        assert_eq!(
            alerts
                .observe(
                    host,
                    look(&kinds, vec![]),
                    t0 + Duration::seconds(120),
                    wait
                )
                .len(),
            1
        );
    }
}
