import { activeTransport, api, type Query } from "../../api/client";
import type {
  Alert,
  EnrollCode,
  Guest,
  History,
  Host,
  HostAdd,
  HostTest,
  Lines,
  LiveEvent,
  NodeDetail,
  Overview,
  PveSettings,
  PveTask,
  Storage,
  Timeframe,
} from "./types";

export const PVE_ROOT = "/api/v1/proxmox";
const enc = encodeURIComponent;

export type HistoryTarget = `node:${string}` | `guest:${string}` | `storage:${string}`;

export type { HostTest };

export const pveApi = {
  overview: () => api.get<Overview>(`${PVE_ROOT}/overview`),
  node: (id: string) => api.get<NodeDetail>(`${PVE_ROOT}/nodes/${enc(id)}`),
  guests: (query: Query = {}) => api.get<Guest[]>(`${PVE_ROOT}/guests`, query),
  storage: () => api.get<Storage[]>(`${PVE_ROOT}/storage`),
  history: (target: HistoryTarget, timeframe: Timeframe, cf: "AVERAGE" | "MAX" = "AVERAGE") =>
    api.get<History>(`${PVE_ROOT}/history`, { target, timeframe, cf }),
  tasks: (query: { node?: string; limit?: number; errors?: boolean } = {}) =>
    api.get<PveTask[]>(`${PVE_ROOT}/tasks`, { node: query.node, limit: query.limit, errors: query.errors || undefined }),
  taskLog: (node: string, upid: string) => api.get<Lines>(`${PVE_ROOT}/tasks/${enc(node)}/${enc(upid)}/log`),
  journal: (node: string | null, lines = 200) => api.get<Lines>(`${PVE_ROOT}/journal`, { node: node ?? undefined, lines }),
  alerts: () => api.get<Alert[]>(`${PVE_ROOT}/alerts`),
  settings: () => api.get<PveSettings>(`${PVE_ROOT}/settings`),
  saveSettings: (body: PveSettings) => api.put<PveSettings>(`${PVE_ROOT}/settings`, body),
  hosts: () => api.get<Host[]>(`${PVE_ROOT}/hosts`),
  addHost: (body: HostAdd) => api.post<Host>(`${PVE_ROOT}/hosts`, body),
  removeHost: (id: string) => api.del<void>(`${PVE_ROOT}/hosts/${enc(id)}`),
  testHost: (id: string) => api.post<HostTest>(`${PVE_ROOT}/hosts/${enc(id)}/test`),
  /** `address`: where the Proxmox nodes reach this server, when that is not the address the browser uses. */
  enrollCode: (address?: string) =>
    api.post<EnrollCode>(`${PVE_ROOT}/enroll-codes${address ? `?address=${enc(address)}` : ""}`, {}),
};

const EVENT_TYPES: ReadonlySet<string> = new Set(["snapshot", "node", "guest", "alert", "alert_cleared"]);

/**
 * Incremental parser for the live stream: unlike the app's shared parser it keeps each event's name,
 * since the name says what the data is. Unnamed or unknown events are dropped.
 */
export function liveParser(onEvent: (event: LiveEvent) => void): (chunk: string) => void {
  let buffer = "";
  let name = "";
  let data: string[] = [];
  const flush = () => {
    if (data.length > 0 && EVENT_TYPES.has(name)) {
      try {
        onEvent({ type: name, data: JSON.parse(data.join("\n")) } as LiveEvent);
      } catch {
        // a malformed frame is skipped; the next snapshot repairs the state
      }
    }
    name = "";
    data = [];
  };
  return (chunk) => {
    buffer += chunk;
    let newline = buffer.search(/\r\n|\r|\n/);
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + (buffer.startsWith("\r\n", newline) ? 2 : 1));
      if (line === "") flush();
      else if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      newline = buffer.search(/\r\n|\r|\n/);
    }
  };
}

const RETRY_MS = 3000;

/** Follows `GET /events`, reconnecting after a drop, until the returned function runs. */
export function followLive(onEvent: (event: LiveEvent) => void, onState?: (connected: boolean) => void): () => void {
  let stop: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const open = () => {
    const feed = liveParser((event) => {
      if (event.type === "snapshot") onState?.(true);
      onEvent(event);
    });
    stop = activeTransport().stream(`${PVE_ROOT}/events`, {}, feed, () => {
      onState?.(false);
      if (!closed) timer = setTimeout(open, RETRY_MS);
    });
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    stop?.();
  };
}
