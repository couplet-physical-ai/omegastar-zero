import { describe, expect, test } from "bun:test";

import { Alerts, foundId, sustain } from "./alerts.ts";
import type { Change, Found, Look } from "./alerts.ts";
import { alertKindAll, settingsDefault } from "./model.ts";
import type { Alert, AlertKind } from "./model.ts";

const HOST = "00000000-0000-0000-0000-000000000001";
const OTHER = "00000000-0000-0000-0000-000000000002";

function cpu(target: string): Found {
  return { kind: "cpu_high", severity: "warning", target, message: `${target} CPU at 97%` };
}

function look(kinds: readonly AlertKind[], found: Found[]): Look {
  return { kinds: new Set(kinds), found };
}

function wait(kind: AlertKind): number {
  return sustain(kind, settingsDefault().thresholds);
}

const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);

/** `t0 + s` seconds, as chrono writes it. */
function at(s: number): string {
  return new Date(T0 + s * 1000).toISOString().replace(".000Z", "Z");
}

const alert = (id: string, severity: Alert["severity"], since: string): Alert => ({
  id,
  severity,
  kind: "cpu_high",
  target: id,
  message: id,
  since,
});

describe("alerts", () => {
  test("a condition alerts once after its sustain window and clears when gone", () => {
    const alerts = new Alerts();
    const all: AlertKind[] = ["cpu_high", "node_offline"];
    expect(alerts.observe(HOST, look(all, [cpu("node:lab/pve1")]), at(0), wait)).toEqual([]);
    expect(alerts.observe(HOST, look(all, [cpu("node:lab/pve1")]), at(299), wait)).toEqual([]);
    const opened = alerts.observe(HOST, look(all, [cpu("node:lab/pve1")]), at(300), wait);
    expect(opened.length).toBe(1);
    const [first] = opened as [Change];
    expect(first.kind).toBe("Opened");
    expect(first.alert.id).toBe("cpu_high:node:lab/pve1");
    expect(first.alert.since).toBe(at(0));
    expect(alerts.observe(HOST, look(all, [cpu("node:lab/pve1")]), at(305), wait)).toEqual([]);
    expect(alerts.list().length).toBe(1);
    const cleared = alerts.observe(HOST, look(all, []), at(310), wait);
    expect(cleared.length).toBe(1);
    expect(cleared[0]?.kind).toBe("Cleared");
    expect(cleared[0]?.alert.id).toBe("cpu_high:node:lab/pve1");
    expect(alerts.list()).toEqual([]);
    // the window starts again
    expect(alerts.observe(HOST, look(all, [cpu("node:lab/pve1")]), at(315), wait)).toEqual([]);
  });

  test("a short spike never alerts", () => {
    const alerts = new Alerts();
    const kinds: AlertKind[] = ["cpu_high"];
    alerts.observe(HOST, look(kinds, [cpu("node:a/b")]), at(0), wait);
    alerts.observe(HOST, look(kinds, []), at(200), wait);
    const later = alerts.observe(HOST, look(kinds, [cpu("node:a/b")]), at(400), wait);
    expect(later).toEqual([]);
    expect(alerts.list()).toEqual([]);
    alerts.observe(OTHER, look(kinds, []), at(600), wait);
    const held = alerts.observe(HOST, look(kinds, [cpu("node:a/b")]), at(700), wait);
    // another host's poll keeps this host's window
    expect(held.length).toBe(1);
  });

  test("kinds a poll did not look at keep their alerts", () => {
    const alerts = new Alerts();
    const unreachable: Found = {
      kind: "host_unreachable",
      severity: "critical",
      target: "host:1",
      message: "no answer",
    };
    const disk: Found = {
      kind: "disk_failing",
      severity: "critical",
      target: "disk:lab/pve1:/dev/sda",
      message: "SMART FAILED",
    };
    const opened = alerts.observe(HOST, look(["disk_failing"], [disk]), at(0), wait);
    // no sustain for a failing disk
    expect(opened.length).toBe(1);
    const frozen = alerts.observe(HOST, look(["host_unreachable"], [unreachable]), at(5), wait);
    expect(frozen).toEqual([]);
    const down = alerts.observe(HOST, look(["host_unreachable"], [unreachable]), at(35), wait);
    expect(down.length).toBe(1);
    expect(down[0]?.kind).toBe("Opened");
    expect(down[0]?.alert.kind).toBe("host_unreachable");
    expect(alerts.list().some((a) => a.id === foundId(disk))).toBe(true);
    // another host clears nothing of this one
    expect(alerts.observe(OTHER, look(alertKindAll, []), at(40), wait)).toEqual([]);
    const gone = alerts.forget(HOST);
    expect(gone.length).toBe(2);
    expect(alerts.list()).toEqual([]);
  });

  test("restored alerts are not announced again and clear normally", () => {
    const alerts = new Alerts();
    const first = new Alerts();
    const kinds: AlertKind[] = ["disk_failing"];
    const disk: Found = {
      kind: "disk_failing",
      severity: "critical",
      target: "disk:a/b:/dev/sdb",
      message: "SMART FAILED",
    };
    const opened = first.observe(HOST, look(kinds, [disk]), at(0), wait);
    expect(opened.length).toBe(1);
    const [change] = opened as [Change];
    if (change.kind !== "Opened") {
      throw new Error("not opened");
    }
    alerts.restore([[HOST, change.alert]]);
    expect(alerts.observe(HOST, look(kinds, [disk]), at(60), wait)).toEqual([]);
    expect(alerts.observe(HOST, look(kinds, []), at(120), wait).length).toBe(1);
  });

  test("open alerts list critical first, then oldest, comparing fractional times exactly", () => {
    const alerts = new Alerts();
    alerts.restore([
      [HOST, alert("a", "warning", "2026-12-16T12:00:00.5Z")],
      [HOST, alert("b", "warning", "2026-12-16T12:00:00Z")],
      [HOST, alert("c", "critical", "2026-12-16T12:00:01Z")],
    ]);
    expect(alerts.list().map((a) => a.id)).toEqual(["c", "b", "a"]);
  });
});
