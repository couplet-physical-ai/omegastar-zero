// History straight from the hosts' own round-robin databases, kept a short while per timeframe.

import type { Consolidation, History, Series, Timeframe } from "./model.ts";
import { lenient } from "./pve.ts";

/** What a history is of. */
export type Of = "node" | "guest" | "storage";

/** `node:<id>`, `guest:<id>` or `storage:<id>`. */
export function ofParse(target: string): [Of, string] | null {
  const colon = target.indexOf(":");
  if (colon < 0) return null;
  const kind = target.slice(0, colon);
  const id = target.slice(colon + 1);
  if (kind !== "node" && kind !== "guest" && kind !== "storage") return null;
  return id === "" ? null : [kind, id];
}

/** How long an answer is reused, in milliseconds: about one RRD step of its timeframe. */
export function freshFor(timeframe: Timeframe): number {
  const seconds = { hour: 30, day: 120, week: 300, month: 600, year: 600 }[timeframe];
  return seconds * 1000;
}

function defaultStep(timeframe: Timeframe): number {
  return { hour: 60, day: 1800, week: 10_800, month: 43_200, year: 604_800 }[timeframe];
}

type Point = Readonly<Record<string, unknown>>;

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/**
 * `Value::as_i64`: a whole number within the range of an `i64`. Core's `parseJson` keeps an integer past 2^53 as
 * raw JSON, read here as an exact `bigint`, and a float such as `1.0` as an `F64`, which is never an integer.
 */
function asI64(value: unknown): number | bigint | null {
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value) <= 2 ** 63 ? value : null;
  if (value !== null && typeof value === "object" && JSON.isRawJSON(value)) {
    const raw = (value as { rawJSON: string }).rawJSON;
    if (!/^-?\d+$/.test(raw)) return null;
    return exact(BigInt(raw));
  }
  return null;
}

/** An `i64` as a number while that is exact, else as a `bigint`; `null` outside the range of an `i64`. */
function exact(big: bigint): number | bigint | null {
  if (big < I64_MIN || big > I64_MAX) return null;
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

function column(points: readonly Point[], key: string): (number | null)[] {
  return points.map((point) => {
    const value = point[key];
    return value === undefined ? null : lenient.float(value);
  });
}

/** The series `of` has, read from RRD points as Proxmox returns them; a point with only `time` is a gap. */
export function series(of: Of, points: readonly Point[]): Series {
  const time = points.flatMap((point) => {
    const at = asI64(point.time);
    return at === null ? [] : [at];
  });
  const col = (key: string): (number | null)[] => column(points, key);
  switch (of) {
    case "node":
      return {
        time,
        cpu: col("cpu"),
        mem_used: col("memused"),
        mem_total: col("memtotal"),
        net_in: col("netin"),
        net_out: col("netout"),
        loadavg: col("loadavg"),
        iowait: col("iowait"),
      };
    case "guest":
      return {
        time,
        cpu: col("cpu"),
        mem_used: col("mem"),
        mem_total: col("maxmem"),
        net_in: col("netin"),
        net_out: col("netout"),
        disk_read: col("diskread"),
        disk_write: col("diskwrite"),
      };
    case "storage":
      return { time, used: col("used"), total: col("total") };
  }
}

export function history(target: string, of: Of, timeframe: Timeframe, points: readonly Point[]): History {
  const kept = points.filter((point) => asI64(point.time) !== null);
  const made = series(of, kept);
  let step: number | bigint | null = null;
  for (let index = 1; index < made.time.length; index += 1) {
    const a = made.time[index - 1];
    const b = made.time[index];
    if (a === undefined || b === undefined || b <= a) continue;
    const gap = typeof a === "number" && typeof b === "number" ? b - a : exact(BigInt(b) - BigInt(a));
    if (gap !== null && (step === null || gap < step)) {
      step = gap;
    }
  }
  return { target, timeframe, step_s: step ?? defaultStep(timeframe), series: made };
}

export type Key = [string, Timeframe, Consolidation];

/** Answers kept for `freshFor`. */
export class Cache {
  readonly #held = new Map<string, { key: Key; at: number; history: History }>();

  get(key: Key): History | null {
    const found = this.#held.get(JSON.stringify(key));
    if (found === undefined || performance.now() - found.at >= freshFor(key[1])) {
      return null;
    }
    return found.history;
  }

  put(key: Key, made: History): void {
    const now = performance.now();
    for (const [name, entry] of this.#held) {
      if (now - entry.at >= freshFor(entry.key[1])) {
        this.#held.delete(name);
      }
    }
    this.#held.set(JSON.stringify(key), { key, at: now, history: made });
  }
}
