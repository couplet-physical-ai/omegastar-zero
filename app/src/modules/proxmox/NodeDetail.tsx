import { useMemo, useState } from "react";

import { Link } from "../../shell/router";
import { Skeleton, StatusDot, Switch } from "../../ui";
import { Meter, type SeriesSpec, TimeChart, TimeframeSwitch } from "./charts";
import { errorText, useHistory, useJournal, useNode, useOverview } from "./data";
import { ago, bytes, known, pct, pveVersion, rate, ratio, uptime } from "./format";
import { guestColumns } from "./Guests";
import { alertsFor, useThresholds } from "./Overview";
import { AlertsStrip, clusterText, LoadError, NodeStatus, Section, useNow } from "./parts";
import { viewPath } from "./routes";
import { StorageList } from "./Storage";
import { TaskList } from "./Tasks";
import { VirtualTable } from "./table";
import type { Disk, NodeDetail, Timeframe, ZfsPool } from "./types";

const CPU: SeriesSpec[] = [
  { key: "cpu", label: "CPU", color: "var(--viz-1)", area: true },
  { key: "iowait", label: "IO wait", color: "var(--viz-4)", dash: true },
];
const LOAD: SeriesSpec[] = [{ key: "loadavg", label: "Load", color: "var(--viz-5)" }];
const MEM: SeriesSpec[] = [
  { key: "mem_used", label: "Used", color: "var(--viz-1)", area: true },
  { key: "mem_total", label: "Total", color: "var(--viz-2)", dash: true },
];
const NET: SeriesSpec[] = [
  { key: "net_in", label: "In", color: "var(--viz-1)" },
  { key: "net_out", label: "Out", color: "var(--viz-3)", dash: true },
];
const DISK: SeriesSpec[] = [
  { key: "disk_read", label: "Read", color: "var(--viz-1)" },
  { key: "disk_write", label: "Write", color: "var(--viz-3)", dash: true },
];

const load = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(value >= 10 ? 0 : value >= 1 ? 1 : 2));

function NodeCharts({ node }: { node: NodeDetail }) {
  const [timeframe, setTimeframe] = useState<Timeframe>("hour");
  const history = useHistory(`node:${node.id}`, timeframe);
  const t = useThresholds();
  const common = { history: history.data, timeframe, loading: history.isLoading, error: history.error ? errorText(history.error) : null };
  const cores = useMemo(() => (node.cpus ? { value: node.cpus, label: `${node.cpus} cores` } : undefined), [node.cpus]);
  const cpuLine = useMemo(() => ({ value: t.cpu, label: `Alert at ${pct(t.cpu)}` }), [t.cpu]);
  // A node's round-robin database has no disk IO series (guests have one), so the chart shows only when the host sends it.
  const diskIo = DISK.some((spec) => history.data?.series[spec.key] !== undefined);
  return (
    <Section id="pve-node-charts" title="History" actions={<TimeframeSwitch value={timeframe} onChange={setTimeframe} label="History timeframe" />}>
      <div className="pve-charts">
        <TimeChart title="CPU and IO wait" series={CPU} format={pct} max={1} threshold={cpuLine} {...common} />
        <TimeChart title="Load average" series={LOAD} format={load} threshold={cores} {...common} />
        <TimeChart title="Memory" series={MEM} format={bytes} binary {...common} />
        <TimeChart title="Network" series={NET} format={rate} binary {...common} />
        {diskIo ? <TimeChart title="Disk IO" series={DISK} format={rate} binary {...common} /> : null}
      </div>
    </Section>
  );
}

function NowLine({ node }: { node: NodeDetail }) {
  const t = useThresholds();
  const online = node.status === "online";
  return (
    <section className="pve-fleet pve-fleet--node" aria-label="Now">
      <div className="pve-fleet__meters">
      <Meter size="wide" labelled label="CPU" value={online ? node.cpu : null} threshold={t.cpu} detail={`${node.cpus} cores`} className="pve-fleet__meter" />
      <Meter
        size="wide" labelled
        label="Memory"
        value={online ? ratio(node.mem_used, node.mem_total) : null}
        threshold={t.mem}
        detail={`${bytes(node.mem_used)} of ${bytes(node.mem_total)}`}
        className="pve-fleet__meter"
      />
      <Meter
        size="wide" labelled
        label="Swap"
        value={online && node.swap_total ? ratio(node.swap_used, node.swap_total) : null}
        text={node.swap_total === 0 ? "none" : undefined}
        detail={node.swap_total === 0 ? "No swap on this node" : `${bytes(node.swap_used)} of ${bytes(node.swap_total)}`}
        className="pve-fleet__meter"
      />
      <Meter
        size="wide" labelled
        label="Root disk"
        value={ratio(node.rootfs_used, node.rootfs_total)}
        threshold={t.storage}
        detail={`${bytes(node.rootfs_used)} of ${bytes(node.rootfs_total)}`}
        className="pve-fleet__meter"
      />
      </div>
      <p className="pve-fleet__facts">
        <span>
          Load <span className="pve-num">{node.load?.length ? node.load.map(load).join(" / ") : "–"}</span> <span className="pve-muted">1, 5, 15 min</span>
        </span>
        <span>
          Network <span className="pve-num">↓ {rate(node.net_in_bps)}</span> <span className="pve-num">↑ {rate(node.net_out_bps)}</span>
        </span>
        <span>
          <span className="pve-num">{node.guests_running}</span> of <span className="pve-num">{node.guests_total}</span> guests running
        </span>
      </p>
    </section>
  );
}

function Health({ text }: { text?: string | null }) {
  const word = (text ?? "").toUpperCase();
  const tone = word === "PASSED" || word === "OK" || word === "ONLINE" ? "ok" : word === "FAILED" || word === "FAULTED" || word === "UNAVAIL" ? "error" : word ? "warn" : "neutral";
  return <StatusDot tone={tone} label={text ? text[0] + text.slice(1).toLowerCase() : "Unknown"} />;
}

function Disks({ disks }: { disks: readonly Disk[] }) {
  if (!disks.length) return <p className="pve-muted pve-none">This node reports no disks.</p>;
  return (
    <div className="pve-vt">
    <table className="pve-table pve-table--plain" aria-label="Disks">
      <thead>
        <tr>
          <th scope="col">Device</th>
          <th scope="col" className="pve-pri-2">
            Model
          </th>
          <th scope="col" style={{ width: 72 }}>
            Type
          </th>
          <th scope="col" className="pve-right" style={{ width: 88 }}>
            Size
          </th>
          <th scope="col" style={{ width: 104 }}>
            SMART
          </th>
          <th scope="col" style={{ width: 160 }}>
            Wear
          </th>
        </tr>
      </thead>
      <tbody>
        {disks.map((disk) => (
          <tr key={disk.devpath}>
            <td className="pve-num pve-cell--wide" data-label={undefined}>
              {disk.devpath}
              {disk.used ? <span className="pve-muted"> · {disk.used}</span> : null}
            </td>
            <td className="pve-pri-2 pve-muted" data-label="Model">
              {disk.model ?? "–"}
            </td>
            <td data-label="Type">{(disk.type ?? "–").toUpperCase()}</td>
            <td className="pve-num pve-right" data-label="Size">
              {bytes(disk.size)}
            </td>
            <td data-label="SMART">
              <Health text={disk.health} />
            </td>
            <td data-label="Wear" className="pve-cell--wide">
              {disk.wearout === null || disk.wearout === undefined ? (
                <span className="pve-muted">Not reported</span>
              ) : (
                <Meter
                  label={`Wear of ${disk.devpath}`}
                  value={Math.max(0, 100 - disk.wearout) / 100}
                  threshold={0.8}
                  detail={`${disk.wearout}% left`}
                />
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function Pools({ pools }: { pools: readonly ZfsPool[] }) {
  const t = useThresholds();
  if (!pools.length) return <p className="pve-muted pve-none">No ZFS pools on this node.</p>;
  return (
    <div className="pve-vt">
    <table className="pve-table pve-table--plain" aria-label="ZFS pools">
      <thead>
        <tr>
          <th scope="col">Pool</th>
          <th scope="col" style={{ width: 112 }}>
            Health
          </th>
          <th scope="col" style={{ width: "40%" }}>
            Used
          </th>
          <th scope="col" className="pve-right" style={{ width: 96 }}>
            Fragmented
          </th>
        </tr>
      </thead>
      <tbody>
        {pools.map((pool) => (
          <tr key={pool.name}>
            <td className="pve-num pve-cell--wide">{pool.name}</td>
            <td data-label="Health">
              <Health text={pool.health} />
            </td>
            <td data-label="Used" className="pve-cell--wide">
              <Meter label={`Pool ${pool.name} used`} value={ratio(pool.alloc, pool.size)} threshold={t.storage} detail={`${bytes(pool.alloc)} of ${bytes(pool.size)}`} size="wide" />
            </td>
            <td className="pve-num pve-right" data-label="Fragmented">
              {pool.frag === undefined || pool.frag === null ? "–" : `${pool.frag}%`}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function Journal({ node }: { node: NodeDetail }) {
  const [follow, setFollow] = useState(false);
  const journal = useJournal(node.id, follow);
  return (
    <Section
      id="pve-journal"
      title="Journal"
      actions={
        <label className="pve-inline">
          <span>Follow</span>
          <Switch checked={follow} onChange={setFollow} label="Follow the journal" />
        </label>
      }
    >
      {journal.error ? (
        <LoadError text={errorText(journal.error)} onRetry={() => void journal.refetch()} />
      ) : !journal.data ? (
        <div aria-busy="true">
          <Skeleton height={160} />
        </div>
      ) : (
        <pre className="pve-log" tabIndex={0} aria-label={`Last ${journal.data.lines.length} journal lines of ${node.name}`}>
          {journal.data.lines.join("\n")}
        </pre>
      )}
    </Section>
  );
}

export function NodeView({ id }: { id: string }) {
  const node = useNode(id);
  const overview = useOverview();
  const now = useNow();
  if (node.error && !node.data) return <LoadError text={errorText(node.error)} onRetry={() => void node.refetch()} />;
  if (!node.data) {
    return (
      <div className="pve-stack" aria-busy="true" aria-label="Loading the node">
        <Skeleton height={20} width="60%" />
        <Skeleton height={72} />
        <Skeleton height={340} />
      </div>
    );
  }
  const detail = node.data;
  const alerts = alertsFor(overview.data?.alerts ?? [], detail, new Map(detail.guests.map((guest) => [guest.id, detail.id])));
  const facts = [
    clusterText(detail),
    detail.pve_version ? pveVersion(detail.pve_version) : null,
    detail.kernel ? `kernel ${detail.kernel}` : null,
    detail.status === "online" ? `up ${uptime(detail.uptime_s)}` : `last seen ${ago(detail.last_seen, now)}`,
    detail.updates_pending === null ? null : detail.updates_pending ? `${detail.updates_pending} updates pending` : "up to date",
  ].filter((fact): fact is string => fact !== null);
  return (
    <div className="pve-stack">
      <p className="pve-headline">
        <NodeStatus status={detail.status} />
        {facts.map((fact) => (
          <span key={fact} className="pve-headline__fact">
            {fact}
          </span>
        ))}
      </p>
      <AlertsStrip alerts={alerts} title="Alerts on this node" />
      <NowLine node={detail} />
      <NodeCharts node={detail} />
      <Section
        id="pve-node-guests"
        title={
          <>
            Guests <span className="pve-count pve-num">{detail.guests.length > GUESTS_SHOWN ? `busiest ${GUESTS_SHOWN} of ${detail.guests.length}` : detail.guests.length}</span>
          </>
        }
      >
        <GuestsOf node={detail} />
      </Section>
      <div className="pve-two">
        <Section id="pve-node-storage" title="Storage">
          <StorageList storages={detail.storage} compact />
        </Section>
        <Section id="pve-node-zfs" title="ZFS pools">
          <Pools pools={detail.zfs} />
        </Section>
      </div>
      <Section id="pve-node-disks" title="Disks">
        <Disks disks={detail.disks} />
      </Section>
      <Section id="pve-node-tasks" title="Recent tasks">
        <TaskList node={detail.id} limit={50} compact />
      </Section>
      <Journal node={detail} />
    </div>
  );
}

const GUESTS_SHOWN = 12;

function GuestsOf({ node }: { node: NodeDetail }) {
  const [open, setOpen] = useState<string | null>(null);
  const t = useThresholds();
  const columns = useMemo(() => guestColumns({ node: false, open, onToggle: (id) => setOpen((old) => (old === id ? null : id)), thresholds: t }), [open, t]);
  const busiest = useMemo(() => node.guests.toSorted((a, b) => known(b.cpu) - known(a.cpu) || known(b.mem_used) - known(a.mem_used)).slice(0, GUESTS_SHOWN), [node.guests]);
  if (!node.guests.length) return <p className="pve-muted pve-none">No guests on this node.</p>;
  const more = node.guests.length - busiest.length;
  return (
    <>
    <VirtualTable
      rows={busiest}
      columns={columns.columns}
      rowKey={(guest) => guest.id}
      label={`Guests on ${node.name}`}
      initialSort={[{ id: "cpu", desc: true }]}
      expanded={columns.expanded}
    />
    {more > 0 ? (
      <Link to={`${viewPath("guests")}?node=${encodeURIComponent(node.id)}`} className="pve-more-link">
        All {node.guests.length} guests on {node.name}
      </Link>
    ) : null}
    </>
  );
}
