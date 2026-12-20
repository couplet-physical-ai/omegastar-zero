import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UpdateError } from "./errors.ts";
import { endOrphan, Finisher, type Health, type Probe } from "./finish.ts";
import { Job } from "./job.ts";
import { job as testJob } from "./job.testing.ts";
import { Layout } from "./layout.ts";
import type { Units } from "./systemd.ts";

const dirs: string[] = [];

function tempdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-finish-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/// systemd for the tests: counts restarts, fails the ones asked to fail.
class FakeUnits implements Units {
  #restarts = 0;
  readonly failRestart: boolean;

  constructor(failRestart = false) {
    this.failRestart = failRestart;
  }

  static failing(): FakeUnits {
    return new FakeUnits(true);
  }

  restarts(): number {
    return this.#restarts;
  }

  restartUnit(_unit: string): Promise<void> {
    this.#restarts += 1;
    if (this.failRestart) {
      return Promise.reject(new UpdateError({ kind: "Command", command: "systemctl restart", output: "Job failed" }));
    }
    return Promise.resolve();
  }

  describeUnit(_unit: string): Promise<string> {
    return Promise.resolve("activating/auto-restart");
  }
}

/// The daemon for the tests: answers as the release `current` points at, unless that release is broken.
class FakeDaemon implements Probe {
  constructor(
    readonly layout: Layout,
    readonly broken: string,
  ) {}

  answer(): Health {
    const dir = this.layout.currentDir();
    if (dir === undefined) return { kind: "silent", why: "connection refused" };
    const version = readFileSync(join(dir, "omzero"), "utf8");
    if (version === this.broken) return { kind: "silent", why: "connection refused" };
    return { kind: "answered", version };
  }

  health(): Promise<Health> {
    return Promise.resolve(this.answer());
  }
}

function laidOut(root: string): [Layout, Job] {
  const layout = new Layout(root);
  const job = testJob(root);
  for (const side of [job.from, job.to]) {
    mkdirSync(side.dir, { recursive: true });
    writeFileSync(join(side.dir, "omzero"), side.version);
  }
  layout.switch(job.from.dir);
  job.health_secs = 1;
  return [layout, job];
}

function finisher(layout: Layout, broken: string, units: FakeUnits): Finisher<FakeUnits, FakeDaemon> {
  return new Finisher({ units, probe: new FakeDaemon(new Layout(layout.root), broken), pollMs: 10 });
}

describe("finish", () => {
  test("a healthy release stays and the old one becomes previous", async () => {
    const dir = tempdir();
    const [layout, job] = laidOut(dir);
    const path = Job.path(dir);
    job.save(path);
    const finish = finisher(layout, "", new FakeUnits());
    const ended = await finish.run(path);
    expect(ended.outcome).toBe("done");
    expect(ended.phase).toBe("finished");
    expect(ended.detail).toBe("omegastar-zero.service runs 0.2.5");
    expect(layout.currentDir()).toBe(job.to.dir);
    expect(layout.previousDir()).toBe(job.from.dir);
    expect(finish.units.restarts()).toBe(1);
    expect(Job.load(path)).toEqual(ended.clone());
    const again = await finish.run(path);
    // A finished job does not run again.
    expect(again).toEqual(ended);
    expect(finish.units.restarts()).toBe(1);
  });

  test("a release that never answers is rolled back with the reason", async () => {
    const dir = tempdir();
    const [layout, job] = laidOut(dir);
    const path = Job.path(dir);
    job.save(path);
    const finish = finisher(layout, "0.2.5", new FakeUnits());
    const ended = await finish.run(path);
    expect(ended.outcome).toBe("rolled_back");
    expect(
      ended.detail.startsWith(
        "it did not answer as 0.2.5 within 1 s (last: connection refused); the service was activating/auto-restart",
      ),
    ).toBe(true);
    expect(layout.currentDir()).toBe(job.from.dir);
    expect(finish.units.restarts()).toBe(2);
    // the bad release stays for a look
    expect(existsSync(job.to.dir)).toBe(true);
  });

  test("a failed restart rolls back and a failed rollback says so", async () => {
    const dir = tempdir();
    const [layout, job] = laidOut(dir);
    job.previous = job.from.dir;
    const path = Job.path(dir);
    job.save(path);
    const finish = finisher(layout, "", FakeUnits.failing());
    const ended = await finish.run(path);
    expect(ended.outcome).toBe("failed");
    expect(ended.detail).toContain(
      "omegastar-zero.service did not restart: `systemctl restart` failed: Job failed",
    );
    expect(ended.detail).toContain("going back to 0.2.4 failed too");
    expect(layout.currentDir()).toBe(job.from.dir);
  });

  test("an abandoned job ends as done when the new release runs", async () => {
    const dir = tempdir();
    const [layout, job] = laidOut(dir);
    layout.switch(job.to.dir);
    job.phase = "health_check";
    const path = Job.path(dir);
    job.save(path);
    const ended = await endOrphan(job, layout, path, job.to.version);
    expect(ended.outcome).toBe("done");
    expect(Job.load(path)?.inFlight()).toBe(false);
    expect(layout.currentDir()).toBe(job.to.dir);
  });

  test("an abandoned rollback ends as done with the links on the new release when it is the one that runs", async () => {
    const dir = tempdir();
    const [layout, job] = laidOut(dir);
    // The rollback pointed current back, then its unit was killed before it restarted the daemon.
    layout.switch(job.to.dir);
    layout.pointCurrent(job.from.dir);
    job.phase = "rolling_back";
    const path = Job.path(dir);
    job.save(path);
    const ended = await endOrphan(job, layout, path, job.to.version);
    expect(ended.outcome).toBe("done");
    expect(layout.currentDir()).toBe(job.to.dir);
    expect(layout.previousDir()).toBe(job.from.dir);
    expect(Job.load(path)?.outcome).toBe("done");
  });

  test("an abandoned job that switched but did not restart points current back and fails", async () => {
    const dir = tempdir();
    const [layout, job] = laidOut(dir);
    layout.switch(job.to.dir);
    const path = Job.path(dir);
    job.save(path);
    const ended = await endOrphan(job, layout, path, job.from.version);
    expect(ended.outcome).toBe("failed");
    expect(layout.currentDir()).toBe(job.from.dir);
    expect(Job.load(path)?.outcome).toBe("failed");
  });

  test("a missing job is an error", async () => {
    const dir = tempdir();
    const finish = finisher(new Layout(dir), "", new FakeUnits());
    let error: unknown;
    try {
      await finish.run(join(dir, "none.json"));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UpdateError);
    expect((error as UpdateError).variant.kind).toBe("NoJob");
  });
});
