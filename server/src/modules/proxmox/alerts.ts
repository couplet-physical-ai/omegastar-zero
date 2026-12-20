// Alerts: a condition found in each poll opens an alert once it has held for its sustain window.
// The alert clears on the first poll that looks for it and does not find it.
//
// Times are chrono-formatted strings (`2026-12-16T18:05:00Z`); durations are milliseconds.

import { timestampNanos } from "../../core/index.ts";
import type { Alert, AlertKind, Severity, Thresholds } from "./model.ts";

/** State alerts such as an offline node wait this long, so one missed poll alerts nobody. */
export const DEBOUNCE_S = 30;

/** A condition one poll found. */
export interface Found {
  kind: AlertKind;
  severity: Severity;
  target: string;
  message: string;
}

export function foundId(found: Found): string {
  return `${found.kind}:${found.target}`;
}

/** What one host's poll looked at: alerts of other kinds keep their state. */
export interface Look {
  kinds: Set<AlertKind>;
  found: Found[];
}

export type Change =
  | { kind: "Opened"; host: string; alert: Alert }
  | { kind: "Cleared"; host: string; alert: Alert };

/** How long `kind` must hold before it alerts, in milliseconds. */
export function sustain(kind: AlertKind, thresholds: Thresholds): number {
  switch (kind) {
    case "cpu_high":
    case "mem_high":
    case "storage_full":
      return thresholds.sustain_s * 1000;
    case "node_offline":
    case "quorum_lost":
    case "host_unreachable":
      return DEBOUNCE_S * 1000;
    case "disk_failing":
    case "zfs_degraded":
    case "backup_failed":
      return 0;
  }
}

/** `Ord` of `String`: byte order of the UTF-8. */
function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

const SEVERITY_RANK: Record<Severity, number> = { warning: 0, critical: 1 };

interface Pending {
  host: string;
  kind: AlertKind;
  since: string;
}

export class Alerts {
  /** Ordered by id when read, as Rust's `BTreeMap`. */
  private readonly open = new Map<string, [string, Alert]>();
  private readonly pending = new Map<string, Pending>();

  private openIds(): string[] {
    return [...this.open.keys()].toSorted(byteOrder);
  }

  /** Puts back the alerts that were open when the server stopped, without telling anyone again. */
  restore(open: [string, Alert][]): void {
    for (const [host, alert] of open) {
      this.pending.set(alert.id, { host, kind: alert.kind, since: alert.since });
      this.open.set(alert.id, [host, alert]);
    }
  }

  list(): Alert[] {
    const alerts = this.openIds().map((id) => ({ ...(this.open.get(id) as [string, Alert])[1] }));
    return alerts.toSorted((a, b) => {
      const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      if (bySeverity !== 0) {
        return bySeverity;
      }
      const x = timestampNanos(a.since);
      const y = timestampNanos(b.since);
      return x < y ? -1 : x > y ? 1 : 0;
    });
  }

  /** Applies one poll of `host`. */
  observe(host: string, look: Look, now: string, wait: (kind: AlertKind) => number): Change[] {
    const changes: Change[] = [];
    const seen = new Set(look.found.map(foundId));
    const gone = this.openIds().filter((id) => {
      const [owner, alert] = this.open.get(id) as [string, Alert];
      return owner === host && look.kinds.has(alert.kind) && !seen.has(id);
    });
    for (const id of gone) {
      this.pending.delete(id);
      const held = this.open.get(id);
      if (held !== undefined) {
        this.open.delete(id);
        changes.push({ kind: "Cleared", host: held[0], alert: held[1] });
      }
    }
    for (const [id, pending] of this.pending) {
      if (!(pending.host !== host || !look.kinds.has(pending.kind) || seen.has(id))) {
        this.pending.delete(id);
      }
    }
    const nowNanos = timestampNanos(now);
    for (const found of look.found) {
      const id = foundId(found);
      let pending = this.pending.get(id);
      if (pending === undefined) {
        pending = { host, kind: found.kind, since: now };
        this.pending.set(id, pending);
      }
      const since = pending.since;
      const held = nowNanos - timestampNanos(since);
      if (this.open.has(id) || held < BigInt(Math.trunc(wait(found.kind))) * 1_000_000n) {
        continue;
      }
      const alert: Alert = {
        id,
        severity: found.severity,
        kind: found.kind,
        target: found.target,
        message: found.message,
        since,
      };
      this.open.set(id, [host, { ...alert }]);
      changes.push({ kind: "Opened", host, alert });
    }
    return changes;
  }

  /** Clears every alert of a host that was removed. */
  forget(host: string): Change[] {
    const ids = this.openIds().filter((id) => (this.open.get(id) as [string, Alert])[0] === host);
    for (const [id, pending] of this.pending) {
      if (pending.host === host) {
        this.pending.delete(id);
      }
    }
    const changes: Change[] = [];
    for (const id of ids) {
      const held = this.open.get(id);
      if (held !== undefined) {
        this.open.delete(id);
        changes.push({ kind: "Cleared", host: held[0], alert: held[1] });
      }
    }
    return changes;
  }
}
