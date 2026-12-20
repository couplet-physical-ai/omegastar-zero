import { useMemo, useState } from "react";

import { Link } from "../../shell/router";
import { Chip, SearchField, Select, StatusDot } from "../../ui";
import { Meter } from "./charts";
import { useGuests, useLiveState, useSettings } from "./data";
import { bytes, guestNodeId, known, nodeName, pveVersion, ratio, uptime } from "./format";
import { AlertsStrip, clusterText, NetCell, NodeStatus } from "./parts";
import { nodePath } from "./routes";
import { VirtualTable, type VColumn } from "./table";
import type { Alert, Overview, PveNode, Thresholds } from "./types";

export const DEFAULT_THRESHOLDS: Thresholds = { cpu: 0.9, mem: 0.9, storage: 0.85, sustain_s: 300 };

export function useThresholds(): Thresholds {
  return useSettings().data?.thresholds ?? DEFAULT_THRESHOLDS;
}

/** Alerts whose target is this node, its storage, disks and pools, or (given where guests run) its guests. */
export function alertsFor(alerts: readonly Alert[], node: Pick<PveNode, "id" | "name">, guestNode?: ReadonlyMap<string, string>): Alert[] {
  return alerts.filter(
    (alert) =>
      alert.target === `node:${node.id}` ||
      (alert.target.startsWith("guest:") && guestNode?.get(alert.target.slice(6)) === node.id) ||
      alert.target.startsWith(`storage:${node.id}/`) ||
      alert.target.startsWith(`disk:${node.id}:`) ||
      alert.target.startsWith(`pool:${node.id}/`),
  );
}

export function needsAttention(node: PveNode, alerts: readonly Alert[], t: Thresholds, guestNode?: ReadonlyMap<string, string>): boolean {
  return (
    node.status !== "online" ||
    alertsFor(alerts, node, guestNode).length > 0 ||
    known(node.cpu) >= t.cpu ||
    known(ratio(node.mem_used, node.mem_total)) >= t.mem ||
    known(ratio(node.rootfs_used, node.rootfs_total)) >= t.storage
  );
}

function AlertCount({ alerts }: { alerts: readonly Alert[] }) {
  if (!alerts.length) return <span className="pve-muted">–</span>;
  const critical = alerts.some((alert) => alert.severity === "critical");
  return <StatusDot tone={critical ? "error" : "warn"} label={<span className="pve-num">{alerts.length}</span>} />;
}

/** The fleet in one line: CPU, memory and storage against everything enrolled, and guests running. */
function FleetLine({ overview, t }: { overview: Overview; t: Thresholds }) {
  const { totals, clusters } = overview;
  const lost = clusters.filter((cluster) => !cluster.standalone && cluster.nodes_total > 1 && cluster.quorate === false);
  const offline = overview.nodes.filter((node) => node.status !== "online").length;
  return (
    <section className="pve-fleet" aria-label="Whole fleet">
      <div className="pve-fleet__meters">
      <Meter
        size="wide" labelled
        label="Fleet CPU"
        value={ratio(totals.cpu_used, totals.cpu_total)}
        threshold={t.cpu}
        detail={`${Math.round(totals.cpu_used)} of ${totals.cpu_total} cores`}
        className="pve-fleet__meter"
      />
      <Meter
        size="wide" labelled
        label="Fleet memory"
        value={ratio(totals.mem_used, totals.mem_total)}
        threshold={t.mem}
        detail={`${bytes(totals.mem_used)} of ${bytes(totals.mem_total)}`}
        className="pve-fleet__meter"
      />
      <Meter
        size="wide" labelled
        label="Fleet storage"
        value={ratio(totals.disk_used, totals.disk_total)}
        threshold={t.storage}
        detail={`${bytes(totals.disk_used)} of ${bytes(totals.disk_total)}`}
        className="pve-fleet__meter"
      />
      </div>
      <p className="pve-fleet__facts">
        <span>
          <span className="pve-num">{totals.guests_running.toLocaleString()}</span> of <span className="pve-num">{totals.guests_total.toLocaleString()}</span> guests
          running
        </span>
        <span>
          <span className="pve-num">{overview.nodes.length - offline}</span> of <span className="pve-num">{overview.nodes.length}</span> node{overview.nodes.length === 1 ? "" : "s"} online
        </span>
        {lost.length ? <StatusDot tone="error" label={`${lost.map((cluster) => cluster.name).join(", ")} lost quorum`} /> : null}
      </p>
    </section>
  );
}

export function nodeColumns(
  alerts: readonly Alert[],
  t: Thresholds,
  samples: ReturnType<typeof useLiveState>["samples"],
  options: { cluster?: boolean; guestNode?: ReadonlyMap<string, string>; waiting?: boolean } = {},
): VColumn<PveNode>[] {
  const mine = (node: PveNode) => alertsFor(alerts, node, options.guestNode);
  const columns: VColumn<PveNode>[] = [
    {
      id: "name",
      header: "Node",
      label: null,
      wide: true,
      sortBy: (node) => node.name,
      cell: (node) => (
        <span className="pve-name">
          <NodeStatus status={node.status} label={false} />
          <Link to={nodePath(node.id)} className="pve-name__link">
            {node.name}
          </Link>
          <span className="pve-name__sub pve-muted">
            {options.cluster !== false ? `${clusterText(node)} · ` : ""}
            {node.status === "online" ? pveVersion(node.pve_version) : node.status === "offline" ? "Offline" : "Not answering"}
          </span>
        </span>
      ),
    },
  ];
  columns.push(
    {
      id: "cpu",
      header: "CPU",
      sortBy: (node) => known(node.cpu),
      descFirst: true,
      width: 132,
      wide: true,
      cell: (node) => <Meter label={`CPU of ${node.name}`} value={node.status === "online" ? node.cpu : null} threshold={t.cpu} detail={node.cpus ? `${node.cpus} cores` : undefined} />,
    },
    {
      id: "mem",
      header: "Memory",
      sortBy: (node) => ratio(node.mem_used, node.mem_total),
      descFirst: true,
      width: 132,
      wide: true,
      cell: (node) => (
        <Meter label={`Memory of ${node.name}`} value={node.status === "online" ? ratio(node.mem_used, node.mem_total) : null} threshold={t.mem} detail={bytes(node.mem_total)} />
      ),
    },
    {
      id: "disk",
      header: "Root disk",
      sortBy: (node) => ratio(node.rootfs_used, node.rootfs_total),
      descFirst: true,
      width: 132,
      wide: true,
      pri: 1,
      cell: (node) => (
        <Meter
          label={`Root disk of ${node.name}`}
          value={ratio(node.rootfs_used, node.rootfs_total)}
          threshold={t.storage}
          detail={bytes(node.rootfs_total)}
        />
      ),
    },
    {
      id: "net",
      header: "Network, last hour",
      label: "Network",
      sortBy: (node) => known(node.net_in_bps) + known(node.net_out_bps),
      descFirst: true,
      width: 184,
      pri: 1,
      cell: (node) => <NetCell node={node} samples={samples.get(node.id)} />,
    },
    {
      id: "guests",
      header: "Guests",
      sortBy: (node) => node.guests_running,
      descFirst: true,
      width: 84,
      align: "right",
      cell: (node) => (
        <span className="pve-num">
          {node.guests_running}
          <span className="pve-muted">/{node.guests_total}</span>
          <span className="pve-sr"> running</span>
        </span>
      ),
    },
    {
      id: "uptime",
      header: "Uptime",
      sortBy: (node) => known(node.uptime_s),
      descFirst: true,
      width: 80,
      align: "right",
      pri: 2,
      cell: (node) => <span className="pve-num">{uptime(node.uptime_s)}</span>,
    },
    {
      id: "updates",
      header: "Updates",
      sortBy: (node) => known(node.updates_pending),
      descFirst: true,
      width: 76,
      align: "right",
      pri: 3,
      cell: (node) => (node.updates_pending ? <span className="pve-num">{node.updates_pending}</span> : <span className="pve-muted">–</span>),
    },
    {
      id: "alerts",
      header: "Alerts",
      sortBy: (node) => {
        const list = mine(node);
        return list.filter((alert) => alert.severity === "critical").length * 100 + list.length;
      },
      descFirst: true,
      width: 68,
      align: "right",
      cell: (node) => (options.waiting ? <span className="pve-muted">…</span> : <AlertCount alerts={mine(node)} />),
    },
  );
  return columns;
}

export function OverviewView({ overview }: { overview: Overview }) {
  const t = useThresholds();
  const { samples } = useLiveState();
  const guests = useGuests();
  const guestNode = useMemo(() => new Map((guests.data ?? []).map((guest) => [guest.id, guestNodeId(guest)])), [guests.data]);
  const [query, setQuery] = useState("");
  const [cluster, setCluster] = useState("");
  const [attention, setAttention] = useState(false);
  const clusters = useMemo(() => [...new Set(overview.nodes.map((node) => clusterText(node)))].toSorted(), [overview.nodes]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return overview.nodes.filter(
      (node) =>
        (!q || node.name.toLowerCase().includes(q) || node.cluster.toLowerCase().includes(q)) &&
        (!cluster || clusterText(node) === cluster) &&
        (!attention || needsAttention(node, overview.alerts, t, guestNode)),
    );
  }, [overview, query, cluster, attention, t, guestNode]);
  const attentionCount = useMemo(() => overview.nodes.filter((node) => needsAttention(node, overview.alerts, t, guestNode)).length, [overview, t, guestNode]);
  // Guest alerts count for the node a guest runs on, so the counts wait for the guest list.
  const guestsKnown = guests.data !== undefined || !overview.alerts.some((alert) => alert.target.startsWith("guest:"));
  const columns = useMemo(
    () => nodeColumns(overview.alerts, t, samples, { guestNode, waiting: !guestsKnown }),
    [overview.alerts, t, samples, guestNode, guestsKnown],
  );

  return (
    <div className="pve-stack">
      <AlertsStrip alerts={overview.alerts} />
      <FleetLine overview={overview} t={t} />
      <section className="pve-section" aria-labelledby="pve-nodes-title">
        <div className="pve-section__head">
          <h2 className="pve-section-title" id="pve-nodes-title">
            Nodes
            <span className="pve-count pve-num">{rows.length === overview.nodes.length ? overview.nodes.length : `${rows.length} of ${overview.nodes.length}`}</span>
          </h2>
          <div className="pve-toolbar" role="toolbar" aria-label="Filter nodes">
            <Chip pressed={attention} onClick={() => setAttention((value) => !value)}>
              Needs attention <span className="pve-num">{guestsKnown ? attentionCount : "…"}</span>
            </Chip>
            {clusters.length > 1 ? (
              <Select
                aria-label="Cluster"
                value={cluster}
                onChange={setCluster}
                options={[{ value: "", label: "All clusters" }, ...clusters.map((name) => ({ value: name, label: name }))]}
              />
            ) : null}
            <SearchField value={query} onChange={setQuery} placeholder="Find a node" />
          </div>
        </div>
        <VirtualTable
          rows={rows}
          columns={columns}
          rowKey={(node) => node.id}
          label="Nodes"
          rowHeight={52}
          initialSort={[{ id: "alerts", desc: true }]}
          rowClass={(node) => (node.status !== "online" ? "pve-row--down" : undefined)}
          empty={<p className="pve-muted pve-none">No node matches these filters.</p>}
        />
      </section>
    </div>
  );
}

export { nodeName };
