// Reads passed through to the hosts when asked: history from their RRD, tasks, task logs and the journal.

import type { Context } from "hono";
import { z } from "zod";

import { OmzError, actorOf, json, logger, pathTuple, queryParams, string, timestampFromNanos } from "../../core/index.ts";
import type { AppState, OmzEnv } from "../../core/index.ts";
import { READ, notFound } from "./api.ts";
import { ProxmoxError } from "./error.ts";
import { Cache, history as historyOf, ofParse } from "./history.ts";
import * as hosts from "./hosts.ts";
import { live } from "./live.ts";
import type { HostLive } from "./live.ts";
import {
  HistoryParamsSchema,
  JournalParamsSchema,
  TaskParamsSchema,
  historyWire,
} from "./model.ts";
import type { Consolidation, History, Lines, Task, Timeframe } from "./model.ts";
import { ClusterLogEntrySchema, LogLineSchema, PATIENT, PointsSchema, TaskEntrySchema } from "./pve.ts";
import type { ClusterLogEntry, Conn, TaskEntry } from "./pve.ts";
import * as store from "./store.ts";

type C = Context<OmzEnv>;

const log = logger("omz_proxmox::logs");

/** A `ProxmoxError` reaching the handler boundary answers as Rust's `From<ProxmoxError> for Error` does. */
async function answering(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ProxmoxError ? error.toOmz() : error;
  }
}

/** Any failure as `omz_core::Error`. */
function asOmz(error: unknown): unknown {
  return error instanceof ProxmoxError ? error.toOmz() : error;
}

async function connOf(state: AppState, host: string): Promise<Conn> {
  const pool = state.db().sql;
  const row = await store.host(pool, host);
  if (row === null) {
    throw notFound("Proxmox host");
  }
  try {
    return await hosts.conn(live(state), pool, row);
  } catch (error) {
    throw asOmz(error);
  }
}

function bad(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}

/** The host and node name of node id `id`. */
function nodeOf(state: AppState, id: string): [string, string] {
  const found = live(state).findNode(id);
  if (found === null) {
    throw new ProxmoxError({ kind: "Unknown", what: `node ${id}` }).toOmz();
  }
  return found;
}

/** The key of the history cache in the state's extensions. */
const CACHE = Symbol("omz_proxmox::history::Cache");

function cacheOf(state: AppState): Cache {
  return state.extension(CACHE, () => new Cache());
}

export async function history(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const params = queryParams(c, HistoryParamsSchema);
    actor.require(READ);
    const parsed = ofParse(params.target);
    if (parsed === null) {
      throw bad("invalid_target", "target is node:<id>, guest:<id> or storage:<id>");
    }
    const [of, id] = parsed;
    const timeframe: Timeframe = params.timeframe ?? "hour";
    const cf: Consolidation = params.cf ?? "AVERAGE";
    const cache = cacheOf(state);
    const key: [string, Timeframe, Consolidation] = [params.target, timeframe, cf];
    const kept = cache.get(key);
    if (kept !== null) {
      return json(c, historyWire(kept));
    }
    const shared = live(state);
    const unknown = (): ProxmoxError => new ProxmoxError({ kind: "Unknown", what: params.target });
    let host: string;
    let path: string[];
    switch (of) {
      case "node": {
        const found = shared.findNode(id);
        if (found === null) throw unknown();
        const [owner, node] = found;
        host = owner;
        path = ["nodes", node, "rrddata"];
        break;
      }
      case "guest": {
        const found = shared.findGuest(id);
        if (found === null) throw unknown();
        const [owner, node, kind, vmid] = found;
        host = owner;
        path = ["nodes", node, kind, String(vmid), "rrddata"];
        break;
      }
      case "storage": {
        const found = shared.findStorage(id);
        if (found === null) throw unknown();
        const [owner, node, storage] = found;
        host = owner;
        path = ["nodes", node, "storage", storage, "rrddata"];
        break;
      }
    }
    const conn = await connOf(state, host);
    const points = await conn.get(
      path,
      [
        ["timeframe", timeframe],
        ["cf", cf],
      ],
      PATIENT,
      PointsSchema,
      c.req.raw.signal,
    );
    const made: History = historyOf(params.target, of, timeframe, points);
    cache.put(key, made);
    return json(c, historyWire(made));
  });
}

/** A task as the API shows it, on node id `<host>/<node>`. */
export function taskView(host: string, entry: TaskEntry): Task {
  const status = entry.status ?? "running";
  const ok = entry.status == null ? true : status === "OK" || status.startsWith("WARNINGS");
  return {
    upid: entry.upid,
    node: `${host}/${entry.node}`,
    type: entry.type,
    id: entry.id,
    user: entry.user,
    status,
    ok,
    starttime: entry.starttime,
    endtime: entry.endtime,
  };
}

async function clusterTasks(state: AppState, host: HostLive, signal: AbortSignal): Promise<Task[]> {
  try {
    const conn = await connOf(state, host.id);
    const entries = await conn.get(["cluster", "tasks"], [], PATIENT, z.array(TaskEntrySchema), signal);
    return entries.map((entry) => taskView(host.name, entry));
  } catch (error) {
    log.debug("cluster tasks left out", { error: asOmz(error), host: host.name });
    return [];
  }
}

export async function taskList(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const params = queryParams(c, TaskParamsSchema);
    actor.require(READ);
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
    const errors = params.errors ?? false;
    let tasks: Task[];
    if (params.node !== null && params.node !== undefined) {
      const [host, node] = nodeOf(state, params.node);
      const name = live(state).host(host)?.name ?? "";
      const query: [string, string][] = [["limit", String(limit)]];
      if (errors) {
        query.push(["errors", "1"]);
      }
      const conn = await connOf(state, host);
      const entries = await conn.get(
        ["nodes", node, "tasks"],
        query,
        PATIENT,
        z.array(TaskEntrySchema),
        c.req.raw.signal,
      );
      tasks = entries.map((entry) => taskView(name, entry));
    } else {
      const shared = live(state);
      const known: HostLive[] = [];
      for (const id of shared.reach().keys()) {
        const held = shared.host(id);
        if (held !== null) {
          known.push(held);
        }
      }
      tasks = (await Promise.all(known.map((host) => clusterTasks(state, host, c.req.raw.signal)))).flat();
    }
    if (errors) {
      tasks = tasks.filter((task) => !task.ok);
    }
    // `sort_by_key(Reverse(starttime))`: stable, newest first, `None` last.
    tasks.sort((a, b) => {
      if (a.starttime === b.starttime) return 0;
      if (a.starttime === null) return 1;
      if (b.starttime === null) return -1;
      return b.starttime > a.starttime ? 1 : -1;
    });
    return json(c, tasks.slice(0, limit));
  });
}

export async function taskLog(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const [nodeId, upid] = pathTuple(c, [
      ["node", "string"],
      ["upid", "string"],
    ]);
    actor.require(READ);
    const [host, node] = nodeOf(state, nodeId);
    const conn = await connOf(state, host);
    const lines = await conn.get(
      ["nodes", node, "tasks", upid, "log"],
      [["limit", "5000"]],
      PATIENT,
      z.array(LogLineSchema),
      c.req.raw.signal,
    );
    const answer: Lines = { lines: lines.map((line) => line.t) };
    return json(c, answer);
  });
}

/** The journal cursors Proxmox puts before the first line and after the last, `s=…;i=…;b=…;m=…;t=…;x=…`. */
export function isCursor(line: string): boolean {
  return line.startsWith("s=") && [";i=", ";b=", ";t="].every((part) => line.includes(part));
}

/** A cluster log entry as one line: time, node, tag and message. */
export function logLine(entry: ClusterLogEntry): string {
  let time = "";
  // `DateTime::from_timestamp` covers years -262143 to 262142; `time` is a u64, so only the top bound applies.
  if (entry.time !== null && entry.time <= 8_210_266_876_799n) {
    time = timestampFromNanos(entry.time * 1_000_000_000n);
  }
  const tag = entry.pid !== null && entry.pid > 0n ? `${entry.tag}[${entry.pid}]` : entry.tag;
  return `${time} ${entry.node} ${tag}: ${entry.msg}`;
}

async function clusterLog(
  state: AppState,
  host: string,
  lines: number,
  signal: AbortSignal,
): Promise<ClusterLogEntry[]> {
  try {
    const conn = await connOf(state, host);
    return await conn.get(
      ["cluster", "log"],
      [["max", String(lines)]],
      PATIENT,
      z.array(ClusterLogEntrySchema),
      signal,
    );
  } catch (error) {
    log.debug("cluster log left out", { error: asOmz(error), host });
    return [];
  }
}

/** `Option<Vec<String>>`. */
const JournalSchema = z.array(string()).nullish();

export async function journal(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const params = queryParams(c, JournalParamsSchema);
    actor.require(READ);
    const lines = Math.min(Math.max(params.lines ?? 200, 1), 5000);
    if (params.node !== null && params.node !== undefined) {
      const [host, node] = nodeOf(state, params.node);
      const conn = await connOf(state, host);
      const read = await conn.get(
        ["nodes", node, "journal"],
        [["lastentries", String(lines)]],
        PATIENT,
        JournalSchema,
        c.req.raw.signal,
      );
      const answer: Lines = { lines: (read ?? []).filter((line) => !isCursor(line)) };
      return json(c, answer);
    }
    const ids = [...live(state).reach().keys()];
    const entries = (await Promise.all(ids.map((id) => clusterLog(state, id, lines, c.req.raw.signal)))).flat();
    // `sort_by_key(time)`: stable, `None` first.
    entries.sort((a, b) => {
      if (a.time === b.time) return 0;
      if (a.time === null) return -1;
      if (b.time === null) return 1;
      return a.time > b.time ? 1 : -1;
    });
    const skip = Math.max(entries.length - lines, 0);
    const answer: Lines = { lines: entries.slice(skip).map(logLine) };
    return json(c, answer);
  });
}
