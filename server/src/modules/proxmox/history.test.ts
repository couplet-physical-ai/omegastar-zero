import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { deserializeJson, jsonText, parseJson } from "../../core/index.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { history, ofParse } = await import("./history.ts");
const { historyWire } = await import("./model.ts");
const { PointsSchema } = await import("./pve.ts");


function points(fixture: string): Record<string, unknown>[] {
  const doc = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", fixture), "utf8")) as {
    data: Record<string, unknown>[];
  };
  return doc.data;
}

/** The history as it goes on the wire. */
function wire(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

describe("history", () => {
  test("a node history keeps its own series with gaps", () => {
    const rrd = points("rrd_node_hour.json");
    const made = history("node:omzlab/pve-1", "node", "hour", rrd);
    const doc = wire(made);
    expect(made.step_s).toBe(60);
    expect(made.series.time.length).toBe(60);
    const series = doc.series as Record<string, unknown[]>;
    const keys = Object.keys(series).toSorted();
    expect(keys).toEqual(["cpu", "iowait", "loadavg", "mem_total", "mem_used", "net_in", "net_out", "time"]);
    expect(series.cpu?.[0]).toBeNull();
    expect(series.mem_total?.[59]).toBe(8_114_155_520.0);
    expect(Math.abs((series.net_in?.[59] as number) - 7984.173)).toBeLessThan(0.01);
    expect(series.time?.[59]).toBe(1_797_444_600);
  });

  test("guest and storage histories name their series", () => {
    const lxc = history("guest:omzlab/101", "guest", "hour", points("rrd_lxc_hour.json"));
    const doc = wire(lxc);
    const series = doc.series as Record<string, unknown>;
    for (const key of ["disk_read", "disk_write", "mem_used", "mem_total", "cpu"]) {
      expect(Array.isArray(series[key]), key).toBe(true);
    }
    expect("loadavg" in series).toBe(false);
    expect(Math.abs(((series.mem_total as number[])[58] as number) - 536_870_912.0)).toBeLessThan(1.0);
    const storage = history("storage:omzlab/pve-1/tank", "storage", "hour", points("rrd_storage_hour.json"));
    const stored = wire(storage).series as Record<string, unknown>;
    expect(Object.keys(stored).toSorted()).toEqual(["time", "total", "used"]);
    expect((stored.total as number[])[58]).toBe(9_882_050_560.0);
  });

  test("without two points the step is the timeframe default", () => {
    const one = [{ time: 100, used: 1 }];
    expect(history("storage:a/b/c", "storage", "week", one).step_s).toBe(10_800);
    expect(ofParse("guest:omzlab/101")).toEqual(["guest", "omzlab/101"]);
    expect(ofParse("vm:1")).toBeNull();
    expect(ofParse("node:")).toBeNull();
  });

  test("points read by parseJson keep whole floats and big integers", () => {
    // Core's `parseJson` gives `1.0` as an `F64` and an integer past 2^53 as raw JSON, as serde's `Value` holds them.
    const doc = parseJson(
      '{"data":[{"time":60,"used":1.0,"total":50.0},{"time":120.0,"used":2},' +
        '{"time":4611686018427387904,"used":18446744073709551615,"total":1.5},' +
        '{"time":9223372036854775808,"used":3}]}',
    ) as { data: Record<string, unknown>[] };
    const made = history("storage:a/b/c", "storage", "hour", doc.data);
    // `as_i64` reads no float (`120.0`) and nothing past i64 (`2^63`); those points are left out.
    expect(made.series.time).toEqual([60, 4_611_686_018_427_387_904n]);
    expect(made.series.used).toEqual([1, 2 ** 64]); // u64::MAX as an f64
    expect(made.series.total).toEqual([50, 1.5]);
    expect(made.step_s).toBe(4_611_686_018_427_387_844n);
    expect(jsonText(historyWire(made))).toBe(
      '{"target":"storage:a/b/c","timeframe":"hour","step_s":4611686018427387844,' +
        '"series":{"time":[60,4611686018427387904],"used":[1.0,1.8446744073709552e+19],"total":[50.0,1.5]}}',
    );
  });

  test("points read from the answer's bytes, as Pve::get reads them, keep every digit", () => {
    const body = new TextEncoder().encode(
      '{"data":[{"time":9007199254740993,"used":"5","total":" 7.5 "},{"time":9007199254741053,"used":null}]}',
    );
    const read = deserializeJson(body, z.object({ data: PointsSchema }), { paths: false });
    const made = history("storage:a/b/c", "storage", "hour", read.data);
    expect(made.series.time).toEqual([9_007_199_254_740_993n, 9_007_199_254_741_053n]);
    // `lenient::float` reads a string number such as "5"; `null` is a gap.
    expect(made.series.used).toEqual([5, null]);
    expect(made.series.total).toEqual([7.5, null]);
    expect(jsonText(historyWire(made))).toBe(
      '{"target":"storage:a/b/c","timeframe":"hour","step_s":60,' +
        '"series":{"time":[9007199254740993,9007199254741053],"used":[5.0,null],"total":[7.5,null]}}',
    );
  });
});
