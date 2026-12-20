import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  nowTimestamp,
  timestampFromNanos,
  timestampNanos,
} from "../../../core/index.ts";
import { CURRENT } from "../../../lib/update/errors.ts";
import { Job } from "../../../lib/update/job.ts";
import { job as testJob } from "../../../lib/update/job.testing.ts";
import { Layout } from "../../../lib/update/layout.ts";
import type { Release } from "../../../lib/update/release.ts";

// testing.ts stands in for the modules other threads port; the code under test is imported after it.
await import("../testing.ts");

const { abandoned, announcement, automatic, due, inWindow, news, nextCheck } = await import("./schedule.ts");
const { running } = await import("./apply.ts");
const { fixtureWithDb } = await import("../testing.ts");
const { Checked, NaiveTime, UpdateSettings } = await import("./store.ts");

const HOUR = 3_600_000_000_000n;

function release(version: string): Release {
  return {
    version,
    notes: "",
    notes_url: null,
    published_at: null,
    assets: {},
    base: null,
    manifest: null,
  };
}

function time(hours: number, minutes: number) {
  const made = NaiveTime.fromHmsOpt(hours, minutes, 0);
  if (made === undefined) throw new Error("not a time");
  return made;
}

/// `now - TimeDelta::hours(hours)`.
function hoursBefore(now: string, hours: bigint): string {
  return timestampFromNanos(timestampNanos(now) - hours * HOUR);
}

describe("update schedule", () => {
  test("a check is due after the interval", () => {
    const now = nowTimestamp();
    expect(due(null, 6, now)).toBe(true);
    expect(due(hoursBefore(now, 5n), 6, now)).toBe(false);
    expect(due(hoursBefore(now, 6n), 6, now)).toBe(true);
    expect(due(hoursBefore(now, 2n), 1, now)).toBe(true);
    const settings = UpdateSettings.default();
    expect(nextCheck(settings, null)).not.toBeNull();
    const later = nextCheck(settings, now);
    expect(later).not.toBeNull();
    expect(timestampNanos(later ?? "") - timestampNanos(now) >= 5n * HOUR).toBe(true);
    const off = { ...UpdateSettings.default(), check: false };
    expect(nextCheck(off, now)).toBeNull();
  });

  test("the window is the hour after its start across midnight", () => {
    expect(inWindow(time(3, 0), time(3, 0))).toBe(true);
    expect(inWindow(time(3, 59), time(3, 0))).toBe(true);
    expect(inWindow(time(4, 0), time(3, 0))).toBe(false);
    expect(inWindow(time(2, 59), time(3, 0))).toBe(false);
    expect(inWindow(time(0, 10), time(23, 30))).toBe(true);
    expect(inWindow(time(0, 30), time(23, 30))).toBe(false);
  });

  test("automatic installs run once a night in the window for allowed releases", () => {
    const on = { ...UpdateSettings.default(), auto_install: true };
    const checked = { ...Checked.default(), release: release("99.0.0") };
    const night = new Date(2026, 11, 20, 3, 15, 0);
    // A new major version waits for a person.
    expect(automatic(on, checked, night)).toBeUndefined();
    const minor = { ...Checked.default(), release: release("0.999.0") };
    expect(automatic(on, minor, night)?.version).toBe("0.999.0");
    // Off by default.
    expect(automatic(UpdateSettings.default(), minor, night)).toBeUndefined();
    const noon = new Date(2026, 11, 20, 12, 0, 0);
    expect(automatic(on, minor, noon)).toBeUndefined();
    const tried = { ...minor, auto_tried: ["0.999.0", "2026-12-20"] as [string, string] };
    expect(automatic(on, tried, night)).toBeUndefined();
    const nextNight = new Date(2026, 11, 21, 3, 5, 0);
    expect(automatic(on, tried, nextNight)).toBeDefined();
    const old = { ...Checked.default(), release: release("0.0.1") };
    expect(automatic(on, old, night)).toBeUndefined();
  });

  test("admins hear about a new version once", () => {
    const checked = { ...Checked.default(), release: release("0.999.0") as Release | null };
    const found = news(checked);
    if (found === undefined) throw new Error("no news");
    const [release1, judgement] = found;
    expect([release1.version, judgement]).toEqual(["0.999.0", { verdict: "newer" }]);
    const [title, body] = announcement("0.999.0", judgement);
    expect(title).toBe("Omegastar Zero 0.999.0 is available");
    expect(body.endsWith("Update it from Settings, Server, Updates.")).toBe(true);
    checked.notified = "0.999.0";
    expect(news(checked)).toBeUndefined();
    checked.release = release("99.0.0");
    const manual = news(checked);
    if (manual === undefined) throw new Error("no news");
    const [, manualBody] = announcement("99.0.0", manual[1]);
    expect(manualBody).toContain("new major version");
    checked.release = release("0.0.1");
    expect(news(checked)).toBeUndefined();
    checked.release = null;
    expect(news(checked)).toBeUndefined();
  });

  // Beyond the Rust tests: v0.2.5 kept such a job in flight for ever (update_running until someone started the unit).
  test("a job whose update unit stopped is ended, recorded and frees apply", async () => {
    const made = await fixtureWithDb([]);
    if (made === undefined) return;
    const [fx, db] = made;
    const bin = mkdtempSync(join(tmpdir(), "omz-systemctl-"));
    const path = process.env["PATH"];
    try {
      writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho failed\n");
      chmodSync(join(bin, "systemctl"), 0o755);
      process.env["PATH"] = `${bin}:${path ?? ""}`;
      const app = fx.setup.app();
      const root = join(fx.dir.path(), "install");
      const job = testJob(root);
      job.from.version = CURRENT;
      job.to.version = "999.0.0";
      for (const side of [job.from, job.to]) mkdirSync(side.dir, { recursive: true });
      // The unit was killed after the switch and before the restart: this daemon still runs the old release.
      const layout = new Layout(root);
      layout.switch(job.from.dir);
      layout.switch(job.to.dir);
      const file = Job.path(app.config().dataDir);
      mkdirSync(join(file, ".."), { recursive: true });
      job.save(file);
      expect(running(app.config())).toBe(true);
      // One tick that finds the unit stopped is not enough; the second ends the job.
      expect(await abandoned(app, 0)).toBe(1);
      expect(Job.load(file)?.inFlight()).toBe(true);
      expect(await abandoned(app, 1)).toBe(0);
      const ended = Job.load(file);
      expect([ended?.outcome, ended?.recorded]).toEqual(["failed", true]);
      expect(layout.currentDir()).toBe(job.from.dir);
      expect(running(app.config())).toBe(false);
      const audited = await app.db().sql.unsafe("SELECT action FROM omz.audit_log WHERE action LIKE 'server.update.%'");
      expect(audited.map((row) => row["action"])).toEqual(["server.update.failed"]);
    } finally {
      process.env["PATH"] = path;
      rmSync(bin, { recursive: true, force: true });
      await fx.cleanup();
      await db.drop();
    }
  }, 20_000);
});
