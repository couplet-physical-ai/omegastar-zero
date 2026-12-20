import { type ReactNode, useEffect, useMemo, useState } from "react";

import { Link } from "../../shell/router";
import { StatusDot } from "../../ui";
import { Sparkline } from "./charts";
import { type Sample, useHistory, useLiveState } from "./data";
import { ago, ALERT_LABEL, alertTone, rate, statusTone, statusWord } from "./format";
import { nodePath, storagePath, viewPath } from "./routes";
import type { Alert, PveNode } from "./types";

/** Re-renders every `ms`, so relative times stay true. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

export function NodeStatus({ status, label = true }: { status: string; label?: boolean }) {
  return <StatusDot tone={statusTone(status)} label={label ? statusWord(status) : <span className="pve-sr">{statusWord(status)}</span>} />;
}

/** The stream's word: `Live`, `Connecting` before the first numbers, or `Reconnecting` once it drops. */
export function liveWord(connected: boolean, updatedAt: number | null | undefined): string {
  return connected ? "Live" : updatedAt ? "Reconnecting" : "Connecting";
}

/** The stream's state with the age of the newest numbers. */
export function LiveState() {
  const { connected, updatedAt } = useLiveState();
  const now = useNow(5_000);
  return (
    <span className="pve-live" aria-live="off">
      <StatusDot tone={connected ? "ok" : updatedAt ? "warn" : "neutral"} label={liveWord(connected, updatedAt)} />
      {updatedAt ? <span className="pve-muted">updated {ago(updatedAt / 1000, now)}</span> : null}
    </span>
  );
}

/** Where an alert points: a node page, the storage page, or plain text. */
export function alertLink(target: string): { to: string | null; text: string } {
  const [kind, ...rest] = target.split(":");
  const id = rest.join(":");
  if (kind === "node") return { to: nodePath(id), text: id.slice(id.lastIndexOf("/") + 1) };
  if (kind === "storage") return { to: storagePath(id), text: id.split("/").slice(-2).join(" / ") };
  if (kind === "guest") {
    const vmid = id.slice(id.lastIndexOf("/") + 1);
    return { to: `${viewPath("guests")}?q=${encodeURIComponent(vmid)}`, text: `guest ${vmid}` };
  }
  if (kind === "disk") {
    // disk:<node id>:<devpath>
    const at = id.indexOf(":");
    const node = at < 0 ? id : id.slice(0, at);
    return { to: nodePath(node), text: `${node.slice(node.lastIndexOf("/") + 1)} ${at < 0 ? "" : id.slice(at + 1)}`.trim() };
  }
  if (kind === "pool") {
    // pool:<node id>/<pool>
    const node = id.slice(0, id.lastIndexOf("/"));
    return { to: nodePath(node), text: `${node.slice(node.lastIndexOf("/") + 1)} / ${id.slice(id.lastIndexOf("/") + 1)}` };
  }
  if (kind === "cluster") return { to: null, text: `cluster ${id}` };
  if (kind === "host") return { to: "/settings/proxmox", text: "host settings" };
  return { to: null, text: id || target };
}

const SEVERITY_ORDER = { critical: 0, warning: 1 } as const;

/** The open alerts, critical first: shown only while there are any. */
export function AlertsStrip({ alerts, title = "Alerts" }: { alerts: readonly Alert[]; title?: string }) {
  const now = useNow();
  const sorted = useMemo(
    () => alerts.toSorted((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || Date.parse(b.since) - Date.parse(a.since)),
    [alerts],
  );
  if (!sorted.length) return null;
  const critical = sorted.filter((alert) => alert.severity === "critical").length;
  return (
    <section className="pve-alerts" aria-labelledby="pve-alerts-title">
      <h2 className="pve-section-title" id="pve-alerts-title">
        {title}
        <span className="pve-count pve-num">{sorted.length}</span>
        {critical ? <span className="pve-muted pve-alerts__sub">{critical} critical</span> : null}
      </h2>
      <ul className="pve-alerts__list">
        {sorted.map((alert) => {
          const where = alertLink(alert.target);
          return (
            <li key={alert.id} className="pve-alert">
              <StatusDot tone={alertTone(alert)} label={alert.severity === "critical" ? "Critical" : "Warning"} />
              <span className="pve-alert__kind">{ALERT_LABEL[alert.kind] ?? alert.kind}</span>
              <span className="pve-alert__msg">{alert.message}</span>
              <span className="pve-alert__where">{where.to ? <Link to={where.to}>{where.text}</Link> : where.text}</span>
              <span className="pve-alert__since pve-num pve-muted">
                <time dateTime={alert.since} title={new Date(alert.since).toLocaleString()}>
                  {ago(alert.since, now)}
                </time>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Network in and out: the last hour from history, then the live samples; current rates beside it. */
export function NetCell({ node, samples }: { node: PveNode; samples: readonly Sample[] | undefined }) {
  const history = useHistory(node.status === "online" ? `node:${node.id}` : null, "hour");
  const { a, b } = useMemo(() => {
    const time = history.data?.series.time ?? [];
    const last = time[time.length - 1] ?? 0;
    const live = (samples ?? []).filter((sample) => sample.t > last);
    const inRows = [...time.map((t, i) => ({ t, v: history.data?.series.net_in?.[i] ?? null })), ...live.map((s) => ({ t: s.t, v: s.in }))].slice(-80);
    const outRows = [...time.map((t, i) => ({ t, v: history.data?.series.net_out?.[i] ?? null })), ...live.map((s) => ({ t: s.t, v: s.out }))].slice(-80);
    return { a: inRows, b: outRows };
  }, [history.data, samples]);
  if (node.status !== "online") return <span className="pve-muted">–</span>;
  return (
    <span className="pve-net">
      <Sparkline a={a} b={b} width={64} label={`Network of ${node.name} over the last hour: in solid, out dashed`} />
      <span className="pve-net__rates pve-num">
        <span>
          <span className="pve-sr">In </span>
          <span aria-hidden="true" className="pve-muted">
            ↓
          </span>{" "}
          {rate(node.net_in_bps)}
        </span>
        <span>
          <span className="pve-sr">Out </span>
          <span aria-hidden="true" className="pve-muted">
            ↑
          </span>{" "}
          {rate(node.net_out_bps)}
        </span>
      </span>
    </span>
  );
}

export function Section({ title, actions, children, id }: { title: ReactNode; actions?: ReactNode; children: ReactNode; id: string }) {
  return (
    <section className="pve-section" aria-labelledby={id}>
      <div className="pve-section__head">
        <h2 className="pve-section-title" id={id}>
          {title}
        </h2>
        {actions ? <div className="pve-section__actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** A quiet error line with a retry, in place of what failed to load. */
export function LoadError({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <p className="pve-error" role="alert">
      <StatusDot tone="error" label="Could not load" />
      <span>{text}</span>
      {onRetry ? (
        <button type="button" className="pve-link-btn" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </p>
  );
}

/** A cluster's name, or `Standalone` for a host that is its own cluster. */
export const clusterText = (node: Pick<PveNode, "cluster" | "name">): string => (!node.cluster || node.cluster === node.name ? "Standalone" : node.cluster);
