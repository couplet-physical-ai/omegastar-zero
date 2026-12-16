import { useMemo, useState } from "react";

import { useRouter } from "../../shell/router";
import { Select, Skeleton } from "../../ui";
import { Meter, type SeriesSpec, TimeChart, TimeframeSwitch } from "./charts";
import { errorText, useHistory, useStorage } from "./data";
import { bytes, known, nodeName, pct, ratio, TIMEFRAME_SPAN } from "./format";
import { useThresholds } from "./Overview";
import { LoadError, Section } from "./parts";
import { storagePath } from "./routes";
import { VirtualTable, type VColumn } from "./table";
import type { History, Storage, Timeframe } from "./types";

const GROWTH: SeriesSpec[] = [
  { key: "used", label: "Used", color: "var(--viz-1)", area: true },
  { key: "total", label: "Size", color: "var(--viz-2)", dash: true },
];

const clusterOfStorage = (storage: Storage): string => storage.id.split("/")[0] ?? "";

export const storageWhere = (storage: Storage): string =>
  storage.shared ? `Shared in ${clusterOfStorage(storage)}` : storage.node ? nodeName(storage.node) : clusterOfStorage(storage);

/** Days until `used` reaches `total` at the average growth across the history, or null when it is not growing. */
export function daysToFull(history: History | undefined): number | null {
  const time = history?.series.time ?? [];
  const used = history?.series.used ?? [];
  const total = history?.series.total ?? [];
  const points = time.map((t, i) => [t, used[i]] as const).filter((p): p is readonly [number, number] => typeof p[1] === "number");
  if (points.length < 4) return null;
  const n = points.length;
  const mx = points.reduce((a, p) => a + p[0], 0) / n;
  const my = points.reduce((a, p) => a + p[1], 0) / n;
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    num += (x - mx) * (y - my);
    den += (x - mx) ** 2;
  }
  const slope = den ? num / den : 0;
  const last = points[n - 1];
  const size = total.toReversed().find((v): v is number => typeof v === "number");
  if (!last || !size || slope <= 0) return null;
  const days = (size - last[1]) / slope / 86400;
  return Number.isFinite(days) && days >= 0 ? days : null;
}

function columns(t: number, select?: { selected: string | null; onSelect: (id: string) => void }): VColumn<Storage>[] {
  return [
    {
      id: "name",
      header: "Storage",
      label: null,
      wide: true,
      sortBy: (s) => s.name,
      cell: (s) =>
        select ? (
          <button type="button" className="pve-pick" aria-pressed={select.selected === s.id} onClick={() => select.onSelect(s.id)}>
            <span className="pve-num">{s.name}</span>
            <span className="pve-muted">{storageWhere(s)}</span>
          </button>
        ) : (
          <span className="pve-name">
            <span className="pve-num">{s.name}</span>
            <span className="pve-muted">{storageWhere(s)}</span>
          </span>
        ),
    },
    { id: "type", header: "Type", sortBy: (s) => s.type, width: 76, pri: 1, cell: (s) => <span className="pve-muted">{s.type}</span> },
    { id: "content", header: "Holds", width: 150, pri: 3, cell: (s) => <span className="pve-muted">{s.content.join(", ") || "–"}</span> },
    {
      id: "used",
      header: "Used",
      sortBy: (s) => known(ratio(s.used, s.total)),
      descFirst: true,
      width: "42%",
      wide: true,
      cell: (s) => <Meter size="wide" label={`${s.name} on ${storageWhere(s)} used`} value={ratio(s.used, s.total)} threshold={t} detail={`${bytes(s.used)} of ${bytes(s.total)}`} />,
    },
  ];
}

/** Storages with their used and total as bars, fullest first. */
export function StorageList({ storages, compact }: { storages: readonly Storage[]; compact?: boolean }) {
  const t = useThresholds();
  const cols = useMemo(() => columns(t.storage).filter((column) => !compact || column.id !== "content"), [t.storage, compact]);
  if (!storages.length) return <p className="pve-muted pve-none">No storage.</p>;
  return <VirtualTable rows={storages} columns={cols} rowKey={(s) => s.id} label="Storage" initialSort={[{ id: "used", desc: true }]} />;
}

const SHORTER: Partial<Record<Timeframe, Timeframe>> = { year: "month", month: "week", week: "day", day: "hour" };
const MIN_POINTS = 4;

function Growth({ storage }: { storage: Storage }) {
  const [timeframe, setTimeframe] = useState<Timeframe>("month");
  // until someone picks a timeframe, a span with too few samples (a new host) steps down to a shorter one
  const [picked, setPicked] = useState(false);
  const history = useHistory(`storage:${storage.id}`, timeframe);
  const samples = (history.data?.series.used ?? []).filter((value) => typeof value === "number").length;
  const shorter = SHORTER[timeframe];
  if (!picked && history.data && history.data.timeframe === timeframe && samples < MIN_POINTS && shorter) setTimeframe(shorter);
  const t = useThresholds();
  const days = daysToFull(history.data);
  const line = useMemo(() => (storage.total ? { value: storage.total * t.storage, label: `Alert at ${pct(t.storage)}` } : undefined), [storage.total, t.storage]);
  return (
    <Section id="pve-growth" title={`Growth of ${storage.name}, ${storageWhere(storage)}`} actions={
        <TimeframeSwitch
          value={timeframe}
          onChange={(next) => {
            setPicked(true);
            setTimeframe(next);
          }}
          label="Growth timeframe"
        />
      }
    >
      <p className="pve-muted pve-growth-note" aria-live="polite">
        {history.data
          ? days === null
            ? `Not growing over ${TIMEFRAME_SPAN[timeframe]}.`
            : days > 3650
              ? `Growing slowly: more than ten years until full at the rate of ${TIMEFRAME_SPAN[timeframe]}.`
              : `At the rate of ${TIMEFRAME_SPAN[timeframe]}, full in about ${days < 2 ? `${Math.max(1, Math.round(days * 24))} hours` : `${Math.round(days)} days`}.`
          : " "}
      </p>
      <TimeChart
        title="Used and size"
        series={GROWTH}
        format={bytes} binary
        timeframe={timeframe}
        history={history.data}
        loading={history.isLoading}
        error={history.error ? errorText(history.error) : null}
        threshold={line}
        height={200}
      />
    </Section>
  );
}

export function StorageView({ id }: { id: string | null }) {
  const storage = useStorage();
  const { navigate } = useRouter();
  const t = useThresholds();
  const [where, setWhere] = useState("");
  const all = storage.data;
  const sorted = useMemo(() => (all ?? []).toSorted((a, b) => known(ratio(b.used, b.total)) - known(ratio(a.used, a.total))), [all]);
  const rows = useMemo(() => sorted.filter((s) => !where || (where === "shared" ? s.shared : clusterOfStorage(s) === where)), [sorted, where]);
  const selected = all?.find((s) => s.id === id) ?? sorted[0] ?? null;
  const clusters = useMemo(() => [...new Set((all ?? []).map(clusterOfStorage))].toSorted(), [all]);
  const cols = useMemo(() => columns(t.storage, { selected: selected?.id ?? null, onSelect: (next) => navigate(storagePath(next), { replace: true }) }), [t.storage, selected, navigate]);

  if (storage.error && !all) return <LoadError text={errorText(storage.error)} onRetry={() => void storage.refetch()} />;
  if (!all) {
    return (
      <div className="pve-stack" aria-busy="true" aria-label="Loading storage">
        <Skeleton height={240} />
        <Skeleton height={320} />
      </div>
    );
  }
  return (
    <div className="pve-stack">
      {selected ? <Growth key={selected.id} storage={selected} /> : null}
      <Section
        id="pve-storage-all"
        title={
          <>
            All storage <span className="pve-count pve-num">{rows.length}</span>
          </>
        }
        actions={
          <Select
            aria-label="Show"
            value={where}
            onChange={setWhere}
            options={[{ value: "", label: "Everywhere" }, { value: "shared", label: "Shared only" }, ...clusters.map((name) => ({ value: name, label: name }))]}
          />
        }
      >
        <VirtualTable rows={rows} columns={cols} rowKey={(s) => s.id} label="All storage" initialSort={[{ id: "used", desc: true }]} />
      </Section>
    </div>
  );
}
