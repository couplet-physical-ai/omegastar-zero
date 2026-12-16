import { type ReactNode, useMemo, useState } from "react";

import { Link } from "../../shell/router";
import { Chip, IconButton, SearchField, Select, Skeleton } from "../../ui";
import { Meter, type SeriesSpec, TimeChart, TimeframeSwitch } from "./charts";
import { errorText, useGuests, useHistory, useOverview } from "./data";
import { bytes, known, nodeName, pct, rate, ratio, uptime } from "./format";
import { useThresholds } from "./Overview";
import { LoadError, NodeStatus } from "./parts";
import { nodePath } from "./routes";
import { VirtualTable, type VColumn } from "./table";
import type { Guest, Timeframe } from "./types";

const CPU: SeriesSpec[] = [{ key: "cpu", label: "CPU", color: "var(--viz-1)", area: true }];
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

export const clusterOf = (guest: Pick<Guest, "id">): string => guest.id.slice(0, guest.id.lastIndexOf("/"));
/** The guest's node id; older answers named only the node. */
export const guestNodeId = (guest: Guest): string => (guest.node.includes("/") ? guest.node : `${clusterOf(guest)}/${guest.node}`);
const typeWord = (type: Guest["type"]) => (type === "qemu" ? "VM" : "CT");

function GuestCharts({ guest }: { guest: Guest }) {
  const [timeframe, setTimeframe] = useState<Timeframe>("hour");
  const history = useHistory(`guest:${guest.id}`, timeframe);
  const common = { history: history.data, timeframe, loading: history.isLoading, error: history.error ? errorText(history.error) : null, height: 132 };
  return (
    <div className="pve-guest-more">
      <div className="pve-guest-more__head">
        <span className="pve-muted">
          {typeWord(guest.type)} {guest.vmid} on{" "}
          <Link to={nodePath(guestNodeId(guest))}>{nodeName(guest.node)}</Link>
          {guest.status === "running" ? ` · up ${uptime(guest.uptime_s)}` : null}
          {guest.cpus ? ` · ${guest.cpus} vCPU` : null}
          {guest.mem_total ? ` · ${bytes(guest.mem_total)} memory` : null}
          {guest.disk_total ? ` · ${bytes(guest.disk_total)} disk` : null}
        </span>
        <TimeframeSwitch value={timeframe} onChange={setTimeframe} label={`Timeframe for ${guest.name}`} />
      </div>
      <div className="pve-charts pve-charts--four">
        <TimeChart title="CPU" series={CPU} format={pct} max={1} {...common} />
        <TimeChart title="Memory" series={MEM} format={bytes} binary {...common} />
        <TimeChart title="Network" series={NET} format={rate} binary {...common} />
        <TimeChart title="Disk IO" series={DISK} format={rate} binary {...common} />
      </div>
    </div>
  );
}

/** The guest table's columns; the first one expands a row to its charts. */
export function guestColumns(options: { node?: boolean; open: string | null; onToggle: (id: string) => void; thresholds?: { cpu: number; mem: number; storage: number } }): {
  columns: VColumn<Guest>[];
  expanded: (guest: Guest) => ReactNode | null;
} {
  const t = options.thresholds ?? { cpu: 0.9, mem: 0.9, storage: 0.85 };
  const columns: VColumn<Guest>[] = [
    {
      id: "name",
      header: "Guest",
      label: null,
      wide: true,
      sortBy: (guest) => guest.name,
      cell: (guest) => {
        const open = options.open === guest.id;
        return (
          <span className="pve-name">
            <IconButton
              icon="chevronRight"
              size="sm"
              label={open ? `Hide charts for ${guest.name}` : `Show charts for ${guest.name}`}
              aria-expanded={open}
              className={open ? "pve-expand pve-expand--open" : "pve-expand"}
              onClick={() => options.onToggle(guest.id)}
            />
            <NodeStatus status={guest.status} label={false} />
            <span className="pve-name__text">{guest.name}</span>
            {guest.tags.length ? (
              <span className="pve-tags">
                {guest.tags.map((tag) => (
                  <span key={tag} className="pve-tag">
                    {tag}
                  </span>
                ))}
              </span>
            ) : null}
          </span>
        );
      },
    },
    { id: "vmid", header: "ID", sortBy: (guest) => guest.vmid, width: 64, align: "right", pri: 1, cell: (guest) => <span className="pve-num pve-muted">{guest.vmid}</span> },
    { id: "type", header: "Type", sortBy: (guest) => guest.type, width: 52, pri: 2, cell: (guest) => <span className="pve-muted">{typeWord(guest.type)}</span> },
  ];
  if (options.node !== false) {
    columns.push({
      id: "node",
      header: "Node",
      sortBy: (guest) => nodeName(guest.node),
      width: 116,
      pri: 1,
      cell: (guest) => (
        <Link to={nodePath(guestNodeId(guest))} className="pve-quiet-link">
          {nodeName(guest.node)}
        </Link>
      ),
    });
  }
  columns.push(
    {
      id: "cpu",
      header: "CPU",
      sortBy: (guest) => known(guest.cpu),
      descFirst: true,
      width: 136,
      wide: true,
      cell: (guest) => <Meter label={`CPU of ${guest.name}`} value={guest.status === "running" ? guest.cpu : null} threshold={t.cpu} detail={guest.cpus ? `${guest.cpus} vCPU` : undefined} />,
    },
    {
      id: "mem",
      header: "Memory",
      sortBy: (guest) => ratio(guest.mem_used, guest.mem_total),
      descFirst: true,
      width: 136,
      wide: true,
      cell: (guest) => (
        <Meter label={`Memory of ${guest.name}`} value={guest.status === "running" ? ratio(guest.mem_used, guest.mem_total) : null} threshold={t.mem} detail={bytes(guest.mem_total)} />
      ),
    },
    {
      id: "disk",
      header: "Disk",
      sortBy: (guest) => ratio(guest.disk_used, guest.disk_total),
      descFirst: true,
      width: 136,
      wide: true,
      pri: 2,
      cell: (guest) => <Meter label={`Disk of ${guest.name}`} value={ratio(guest.disk_used, guest.disk_total)} threshold={t.storage} detail={bytes(guest.disk_total)} />,
    },
    {
      id: "net",
      header: "Network",
      sortBy: (guest) => known(guest.net_in_bps) + known(guest.net_out_bps),
      descFirst: true,
      width: 112,
      align: "right",
      pri: 3,
      cell: (guest) =>
        guest.status === "running" ? (
          <span className="pve-net__rates pve-num">
            <span>
              <span className="pve-sr">In </span>↓ {rate(guest.net_in_bps)}
            </span>
            <span>
              <span className="pve-sr">Out </span>↑ {rate(guest.net_out_bps)}
            </span>
          </span>
        ) : (
          <span className="pve-muted">–</span>
        ),
    },
    {
      id: "uptime",
      header: "Uptime",
      sortBy: (guest) => known(guest.uptime_s),
      descFirst: true,
      width: 76,
      align: "right",
      pri: 3,
      cell: (guest) => <span className="pve-num">{guest.status === "running" ? uptime(guest.uptime_s) : <span className="pve-muted">{guest.status}</span>}</span>,
    },
  );
  return { columns, expanded: (guest) => (options.open === guest.id ? <GuestCharts guest={guest} /> : null) };
}

const TAG_LIMIT = 10;

/** `prod / pve-1`, or just `pve-3` for a standalone host. */
export const nodeLabel = (id: string): string => {
  const name = nodeName(id);
  const cluster = id.slice(0, id.lastIndexOf("/"));
  return !cluster || cluster === name ? name : `${cluster} / ${name}`;
};

export function GuestsView() {
  const guests = useGuests();
  const overview = useOverview();
  const t = useThresholds();
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [status, setStatus] = useState("");
  const [node, setNode] = useState(() => new URLSearchParams(window.location.search).get("node") ?? "");
  const [tags, setTags] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const all = guests.data;

  const topTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const guest of all ?? []) for (const tag of guest.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return [...counts.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TAG_LIMIT);
  }, [all]);
  const nodes = useMemo(() => (overview.data?.nodes ?? []).map((entry) => entry.id).toSorted(), [overview.data]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (all ?? []).filter(
      (guest) =>
        (!type || guest.type === type) &&
        (!status || (status === "other" ? guest.status !== "running" && guest.status !== "stopped" : guest.status === status)) &&
        (!node || guestNodeId(guest) === node) &&
        (tags.size === 0 || [...tags].every((tag) => guest.tags.includes(tag))) &&
        (!q || guest.name.toLowerCase().includes(q) || String(guest.vmid).startsWith(q) || guest.tags.some((tag) => tag.toLowerCase().includes(q))),
    );
  }, [all, query, type, status, node, tags]);
  const columns = useMemo(() => guestColumns({ open, onToggle: (id) => setOpen((old) => (old === id ? null : id)), thresholds: t }), [open, t]);

  if (guests.error && !all) return <LoadError text={errorText(guests.error)} onRetry={() => void guests.refetch()} />;
  if (!all) {
    return (
      <div className="pve-stack" aria-busy="true" aria-label="Loading guests">
        <Skeleton height={36} />
        <Skeleton height={420} />
      </div>
    );
  }
  const running = rows.filter((guest) => guest.status === "running").length;

  return (
    <div className="pve-stack">
      <h2 className="pve-sr">All guests</h2>
      <div className="pve-filters" role="toolbar" aria-label="Filter guests">
        <SearchField value={query} onChange={setQuery} placeholder="Find by name, ID or tag" className="pve-filters__search" />
        <Select
          aria-label="Type"
          value={type}
          onChange={setType}
          options={[
            { value: "", label: "VMs and containers" },
            { value: "qemu", label: "VMs" },
            { value: "lxc", label: "Containers" },
          ]}
        />
        <Select
          aria-label="Status"
          value={status}
          onChange={setStatus}
          options={[
            { value: "", label: "Any status" },
            { value: "running", label: "Running" },
            { value: "stopped", label: "Stopped" },
            { value: "other", label: "Paused or other" },
          ]}
        />
        <Select aria-label="Node" value={node} onChange={setNode} options={[{ value: "", label: "All nodes" }, ...nodes.map((id) => ({ value: id, label: nodeLabel(id) }))]} />
      </div>
      {topTags.length ? (
        <ul className="pve-chips" aria-label="Tags">
          {topTags.map(([tag, count]) => (
            <li key={tag}>
              <Chip
                pressed={tags.has(tag)}
                onClick={() =>
                  setTags((old) => {
                    const next = new Set(old);
                    if (next.has(tag)) next.delete(tag);
                    else next.add(tag);
                    return next;
                  })
                }
              >
                {tag} <span className="pve-num pve-muted">{count}</span>
              </Chip>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="pve-result pve-muted" aria-live="polite">
        <span className="pve-num">{rows.length.toLocaleString()}</span> of <span className="pve-num">{all.length.toLocaleString()}</span> guests, <span className="pve-num">{running.toLocaleString()}</span>{" "}
        running
      </p>
      <VirtualTable
        rows={rows}
        columns={columns.columns}
        rowKey={(guest) => guest.id}
        label="Guests"
        initialSort={[{ id: "cpu", desc: true }]}
        expanded={columns.expanded}
        empty={<p className="pve-muted pve-none">No guest matches these filters.</p>}
      />
    </div>
  );
}
