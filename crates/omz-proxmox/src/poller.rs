//! The poll loop inside the daemon.
//! Every `poll_s` seconds it reads every enrolled host, updates the in-memory snapshot,
//! runs the alert rules and tells the people who hold `proxmox:admin`.

use std::sync::Arc;
use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, Utc};
use futures_util::future::join_all;
use omz_core::{AppState, WeakAppState};
use omz_identity::kc::Keycloak;
use omz_notify::{Kind, Notification};
use serde_json::json;
use sqlx::PgPool;
use tokio::time::{Instant, sleep, timeout};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::alerts::Change;
use crate::live::{Live, Reach, live};
use crate::model::{Settings, Severity};
use crate::store::HostRow;
use crate::{ID, collect, hosts, store};

const IDLE: StdDuration = StdDuration::from_secs(5);
const SLOW_EVERY: i64 = 60;
const SLOWER_EVERY: i64 = 900;
/// `last_seen` in the database moves at most this often; the live view has the exact time.
const TOUCH_EVERY: i64 = 60;

/// Starts the poll loop. It idles while the module is off or the server has no database.
pub fn start(state: &AppState) {
    tokio::spawn(run(state.downgrade()));
}

#[cfg_attr(test, mutants::skip)]
async fn run(weak: WeakAppState) {
    let mut touched: Option<DateTime<Utc>> = None;
    loop {
        let Some(state) = weak.upgrade() else {
            return;
        };
        let started = Instant::now();
        let every = match tick(&state, &mut touched).await {
            Ok(every) => every,
            Err(error) => {
                debug!(%error, "Proxmox poll skipped");
                IDLE
            }
        };
        let shared = live(&state);
        drop(state);
        let rest = every.saturating_sub(started.elapsed());
        tokio::select! {
            () = sleep(rest) => {}
            () = shared.wake.notified() => {}
        }
    }
}

fn enabled(state: &AppState) -> bool {
    state.module(ID).is_some_and(|m| m.state().is_enabled())
}

#[cfg_attr(test, mutants::skip)]
async fn tick(
    state: &AppState,
    touched: &mut Option<DateTime<Utc>>,
) -> omz_core::Result<StdDuration> {
    let shared = live(state);
    if !enabled(state) {
        shared.reset();
        return Ok(IDLE);
    }
    let pool = state.db()?.pool();
    if !shared.restored() {
        shared.restore(store::open_alerts(pool).await?);
    }
    let settings = store::settings(pool).await?;
    let rows = store::hosts(pool).await?;
    let gone = shared.retain(&rows);
    tell(state, pool, &gone, &settings).await;
    let every = StdDuration::from_secs(u64::from(settings.poll_s));
    let budget = every
        .saturating_sub(StdDuration::from_millis(500))
        .max(StdDuration::from_secs(2));
    let polls = rows.iter().map(|row| poll(&shared, pool, row, budget));
    join_all(polls).await;
    let now = Utc::now();
    for row in &rows {
        background(&shared, pool, row, now).await;
    }
    let changes = shared.evaluate(&settings.thresholds, now);
    tell(state, pool, &changes, &settings).await;
    if touched.is_none_or(|at| now - at >= Duration::seconds(TOUCH_EVERY)) {
        *touched = Some(now);
        remember(&shared, pool, &rows, now).await;
    }
    Ok(every)
}

#[cfg_attr(test, mutants::skip)]
async fn poll(shared: &Live, pool: &PgPool, row: &HostRow, budget: StdDuration) {
    let polled = match hosts::conn(shared, pool, row).await {
        Ok(conn) => match timeout(budget, collect::fast(&conn)).await {
            Ok(read) => read.map_err(|error| (error.code(), error.chain())),
            Err(_elapsed) => Err((
                "host_unreachable",
                format!("no answer within {} seconds", budget.as_secs()),
            )),
        },
        Err(error) => Err((error.code(), error.chain())),
    };
    shared.apply_fast(row.id, polled, Utc::now());
}

/// Starts the minute and quarter-hour reads of `row` when due, without holding up the poll.
#[cfg_attr(test, mutants::skip)]
async fn background(shared: &Arc<Live>, pool: &PgPool, row: &HostRow, now: DateTime<Utc>) {
    let (slow, slower) = shared.due(
        row.id,
        now,
        Duration::seconds(SLOW_EVERY),
        Duration::seconds(SLOWER_EVERY),
    );
    if !slow && !slower {
        return;
    }
    let Ok(conn) = hosts::conn(shared, pool, row).await else {
        return;
    };
    let nodes = shared.host(row.id).map_or_default(|h| h.online());
    let id = row.id;
    let shared = Arc::clone(shared);
    tokio::spawn(async move {
        if slow {
            let read = collect::slow(&conn, &nodes).await;
            shared.apply_slow(id, read);
        }
        if slower {
            let read = collect::slower(&conn, &nodes).await;
            shared.apply_slower(id, read);
        }
    });
}

/// Writes when each host was last seen and its last error.
#[cfg_attr(test, mutants::skip)]
async fn remember(shared: &Live, pool: &PgPool, rows: &[HostRow], now: DateTime<Utc>) {
    let reach = shared.reach();
    for row in rows {
        let Some((how, nodes)) = reach.get(&row.id) else {
            continue;
        };
        let (seen, error) = match how {
            Reach::Ok => (Some(now), None),
            Reach::Unreachable { error, .. } => (None, Some(error.as_str())),
            Reach::Pending => continue,
        };
        if let Err(error) = store::touch(pool, row.id, seen, error, nodes).await {
            debug!(%error, host = %row.id, "cannot record the Proxmox poll");
        }
    }
}

/// What a notification about `change` says.
pub(crate) fn notice(change: &Change) -> Notification {
    let (alert, title) = match change {
        Change::Opened { alert, .. } => (alert, alert.message.clone()),
        Change::Cleared { alert, .. } => (alert, format!("Cleared: {}", alert.message)),
    };
    let body = match (change, alert.severity) {
        (Change::Opened { .. }, Severity::Critical) => "Critical Proxmox alert",
        (Change::Opened { .. }, Severity::Warning) => "Proxmox warning",
        (Change::Cleared { .. }, _) => "The condition is over",
    };
    Notification {
        thread: Some(format!("proxmox:{}", alert.id)),
        data: json!({"alert_id": alert.id, "kind": alert.kind, "target": alert.target, "severity": alert.severity}),
        ..Notification::new(Kind::Module, title, body.to_owned(), "/proxmox")
    }
}

async fn holders(kc: &Keycloak, role: &str) -> Vec<Uuid> {
    match kc.role_users(role).await {
        Ok(users) => users.into_iter().map(|user| user.id).collect(),
        Err(error) => {
            warn!(%error, role, "cannot list Proxmox alert recipients");
            Vec::new()
        }
    }
}

/// People holding `admin` or `proxmox:admin`.
#[cfg_attr(test, mutants::skip)]
async fn admins(state: &AppState) -> Vec<Uuid> {
    let kc = match Keycloak::new(state).await {
        Ok(kc) => kc,
        Err(error) => {
            warn!(%error, "cannot find who to tell about a Proxmox alert");
            return Vec::new();
        }
    };
    let mut people = holders(&kc, "admin").await;
    people.extend(holders(&kc, "proxmox:admin").await);
    people.sort_unstable();
    people.dedup();
    people
}

async fn save(pool: &PgPool, change: &Change) {
    let saved = match change {
        Change::Opened { host, alert } => store::save_alert(pool, *host, alert).await,
        Change::Cleared { alert, .. } => store::drop_alert(pool, &alert.id).await,
    };
    if let Err(error) = saved {
        warn!(%error, "cannot save a Proxmox alert");
    }
}

/// Saves opened and cleared alerts and notifies once for each.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn tell(state: &AppState, pool: &PgPool, changes: &[Change], settings: &Settings) {
    for change in changes {
        save(pool, change).await;
    }
    if changes.is_empty() || !settings.notify {
        return;
    }
    let people = admins(state).await;
    debug!(
        changes = changes.len(),
        recipients = people.len(),
        "Proxmox alert notices"
    );
    for change in changes {
        for person in &people {
            omz_notify::send(state, *person, notice(change)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use uuid::Uuid;

    use super::notice;
    use crate::alerts::Change;
    use crate::model::{Alert, AlertKind, Severity};

    #[test]
    fn notices_say_what_opened_and_what_cleared() {
        let alert = Alert {
            id: "node_offline:node:omzlab/pve-2".to_owned(),
            severity: Severity::Critical,
            kind: AlertKind::NodeOffline,
            target: "node:omzlab/pve-2".to_owned(),
            message: "pve-2 is offline".to_owned(),
            since: Utc.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap(),
        };
        let host = Uuid::from_u128(1);
        let opened = notice(&Change::Opened {
            host,
            alert: alert.clone(),
        });
        assert_eq!(opened.title, "pve-2 is offline");
        assert_eq!(opened.body, "Critical Proxmox alert");
        assert_eq!(opened.url, "/proxmox");
        assert_eq!(opened.data["kind"], "node_offline");
        let cleared = notice(&Change::Cleared { host, alert });
        assert_eq!(cleared.title, "Cleared: pve-2 is offline");
        assert_eq!(cleared.thread, opened.thread);
    }
}
