import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { useRefresh } from "../../mobile/pull";
import { followLive, type HistoryTarget, pveApi } from "./api";
import type { Alert, Guest, LiveEvent, NodeDetail, Overview, PveNode, Timeframe } from "./types";

export const keys = {
  all: ["pve"] as const,
  overview: ["pve", "overview"] as const,
  node: (id: string) => ["pve", "node", id] as const,
  guests: ["pve", "guests"] as const,
  storage: ["pve", "storage"] as const,
  history: (target: string, timeframe: Timeframe) => ["pve", "history", target, timeframe] as const,
  tasks: (node: string | null, errors: boolean) => ["pve", "tasks", node ?? "", errors] as const,
  taskLog: (node: string, upid: string) => ["pve", "task-log", node, upid] as const,
  journal: (node: string | null) => ["pve", "journal", node ?? ""] as const,
  hosts: ["pve", "hosts"] as const,
  settings: ["pve", "settings"] as const,
};

/** How long a history answer stays fresh, by timeframe; the server caches on the same scale. */
const HISTORY_FRESH: Record<Timeframe, number> = { hour: 30_000, day: 120_000, week: 300_000, month: 600_000, year: 600_000 };

export function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
        refetchOnWindowFocus: false,
        staleTime: 10_000,
      },
    },
  });
}

let shared: QueryClient | null = null;
/** One client for the module page and its Settings panel, so both see the same hosts. */
export const pveClient = (): QueryClient => {
  shared ??= makeClient();
  return shared;
};

/** Drops the shared client and its cache; tests start each case from nothing. */
export function resetPveClient(): void {
  shared?.clear();
  shared = null;
}

/** Live samples per node for the overview sparklines: unix seconds and bytes per second in and out. */
export interface Sample {
  t: number;
  in: number;
  out: number;
}

const SAMPLE_CAP = 120;

interface LiveState {
  connected: boolean;
  /** When the last snapshot or node update arrived, in ms. */
  updatedAt: number | null;
  samples: ReadonlyMap<string, readonly Sample[]>;
}

const LiveContext = createContext<LiveState>({ connected: false, updatedAt: null, samples: new Map() });

export const useLiveState = (): LiveState => useContext(LiveContext);

const nowSeconds = () => Math.floor(Date.now() / 1000);

function patchNode(overview: Overview | undefined, node: PveNode): Overview | undefined {
  if (!overview) return overview;
  const at = overview.nodes.findIndex((entry) => entry.id === node.id);
  const nodes = at < 0 ? [...overview.nodes, node] : overview.nodes.map((entry, index) => (index === at ? node : entry));
  return { ...overview, nodes, updated_at: new Date().toISOString() };
}

function patchAlerts(overview: Overview | undefined, change: (alerts: Alert[]) => Alert[]): Overview | undefined {
  return overview ? { ...overview, alerts: change(overview.alerts) } : overview;
}

/** Applies a batch of stream events to the cached answers, once per batch rather than per event. */
export function applyEvents(client: QueryClient, events: readonly LiveEvent[], samples: Map<string, Sample[]>): void {
  const guestUpdates = new Map<string, Guest>();
  for (const event of events) {
    if (event.type === "snapshot") {
      client.setQueryData(keys.overview, event.data);
      const t = nowSeconds();
      for (const node of event.data.nodes) pushSample(samples, node, t);
    } else if (event.type === "node") {
      const node = event.data;
      client.setQueryData<Overview>(keys.overview, (old) => patchNode(old, node));
      client.setQueryData<NodeDetail>(keys.node(node.id), (old) => (old ? { ...old, ...node } : old));
      pushSample(samples, node, nowSeconds());
    } else if (event.type === "guest") {
      guestUpdates.set(event.data.id, event.data);
    } else if (event.type === "alert") {
      const alert = event.data;
      client.setQueryData<Overview>(keys.overview, (old) => patchAlerts(old, (all) => [...all.filter((entry) => entry.id !== alert.id), alert]));
    } else if (event.type === "alert_cleared") {
      const { id } = event.data;
      client.setQueryData<Overview>(keys.overview, (old) => patchAlerts(old, (all) => all.filter((entry) => entry.id !== id)));
    }
  }
  if (guestUpdates.size) {
    const patch = (list: Guest[] | undefined) => list?.map((guest) => guestUpdates.get(guest.id) ?? guest);
    client.setQueryData<Guest[]>(keys.guests, patch);
    for (const query of client.getQueryCache().findAll({ queryKey: ["pve", "node"] })) {
      client.setQueryData<NodeDetail>(query.queryKey, (old) => (old ? { ...old, guests: patch(old.guests) ?? old.guests } : old));
    }
  }
}

function pushSample(samples: Map<string, Sample[]>, node: PveNode, t: number) {
  if (node.status !== "online") return;
  const list = samples.get(node.id) ?? [];
  const last = list[list.length - 1];
  if (node.net_in_bps === null || node.net_out_bps === null) return;
  const sample = { t, in: node.net_in_bps, out: node.net_out_bps };
  if (last && last.t >= t) list[list.length - 1] = sample;
  else list.push(sample);
  if (list.length > SAMPLE_CAP) list.splice(0, list.length - SAMPLE_CAP);
  samples.set(node.id, list);
}

const FLUSH_MS = 400;

/** Keeps one live stream open while the module is on screen and folds its events into the cache. */
function LiveProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [state, setState] = useState<LiveState>({ connected: false, updatedAt: null, samples: new Map() });
  const samples = useRef(new Map<string, Sample[]>());
  useEffect(() => {
    let queue: LiveEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const batch = queue;
      queue = [];
      applyEvents(client, batch, samples.current);
      setState((old) => ({ ...old, updatedAt: Date.now(), samples: new Map(samples.current) }));
    };
    const stop = followLive(
      (event) => {
        queue.push(event);
        timer ??= setTimeout(flush, FLUSH_MS);
      },
      (connected) => setState((old) => (old.connected === connected ? old : { ...old, connected })),
    );
    return () => {
      stop();
      if (timer) clearTimeout(timer);
    };
  }, [client]);
  useRefresh(() => client.invalidateQueries({ queryKey: keys.all }));
  return <LiveContext.Provider value={state}>{children}</LiveContext.Provider>;
}

export function PveProvider({ children, live = true }: { children: ReactNode; live?: boolean }) {
  const client = useMemo(() => pveClient(), []);
  return <QueryClientProvider client={client}>{live ? <LiveProvider>{children}</LiveProvider> : children}</QueryClientProvider>;
}

/** The overview: from the stream's snapshot when it is up, polled every 10 s while it is not. */
export function useOverview() {
  const { connected } = useLiveState();
  return useQuery({ queryKey: keys.overview, queryFn: pveApi.overview, refetchInterval: connected ? false : 10_000 });
}

export const useNode = (id: string) => useQuery({ queryKey: keys.node(id), queryFn: () => pveApi.node(id), refetchInterval: 30_000 });

export const useGuests = () => useQuery({ queryKey: keys.guests, queryFn: () => pveApi.guests(), staleTime: 30_000 });

export const useStorage = () => useQuery({ queryKey: keys.storage, queryFn: pveApi.storage, refetchInterval: 60_000 });

export const useHistory = (target: HistoryTarget | null, timeframe: Timeframe) =>
  useQuery({
    queryKey: keys.history(target ?? "", timeframe),
    queryFn: () => pveApi.history(target as HistoryTarget, timeframe),
    enabled: target !== null,
    staleTime: HISTORY_FRESH[timeframe],
    refetchInterval: timeframe === "hour" ? 60_000 : false,
    placeholderData: (previous) => (previous?.target === target ? previous : undefined),
  });

export const useTasks = (node: string | null, errors: boolean, limit = 500) =>
  useQuery({ queryKey: keys.tasks(node, errors), queryFn: () => pveApi.tasks({ node: node ?? undefined, errors, limit }), refetchInterval: 20_000 });

export const useTaskLog = (task: { node: string; upid: string } | null) =>
  useQuery({
    queryKey: keys.taskLog(task?.node ?? "", task?.upid ?? ""),
    queryFn: () => pveApi.taskLog(task?.node ?? "", task?.upid ?? ""),
    enabled: task !== null,
  });

export const useJournal = (node: string | null, follow: boolean) =>
  useQuery({ queryKey: keys.journal(node), queryFn: () => pveApi.journal(node, 200), refetchInterval: follow ? 10_000 : false });

export const useHosts = (poll = false) => useQuery({ queryKey: keys.hosts, queryFn: pveApi.hosts, refetchInterval: poll ? 2000 : false });

export const useSettings = () => useQuery({ queryKey: keys.settings, queryFn: pveApi.settings, staleTime: 60_000 });

/** The message an error should show. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    // the server's own words name the host, the path and the missing privilege; its hint says what to do
    const fallback: Record<string, string> = {
      host_unreachable: "The host did not answer. Check that it is up and that port 8006 is reachable from this server.",
      fingerprint_mismatch: "The host's certificate changed since it was added. Remove it and enroll it again if that was expected.",
      token_invalid: "Proxmox refused the API token. Run the enroll command on the host again.",
      code_expired: "The enroll command expired. Create a new one.",
    };
    const text = error.message || fallback[error.code] || error.code;
    return error.hint ? `${text}. ${error.hint}`.replace(/\.\. /, ". ") : text;
  }
  return error instanceof Error ? error.message : String(error);
}
