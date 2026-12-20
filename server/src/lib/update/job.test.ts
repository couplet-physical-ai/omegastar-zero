import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { UpdateError } from "./errors.ts";
import { Job } from "./job.ts";
import { job } from "./job.testing.ts";

const dirs: string[] = [];

function tempdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-job-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("job", () => {
  test("the job survives a round trip and only root reads it", () => {
    const dir = tempdir();
    const path = Job.path(dir);
    expect(Job.load(path)).toBeUndefined();
    const saved = job(dir);
    saved.save(path);
    expect(Job.load(path)).toEqual(saved.clone());
    const mode = statSync(path).mode;
    expect(mode & 0o777).toBe(0o600);
    expect(saved.inFlight()).toBe(true);
    saved.enter("health_check", "waiting");
    expect([saved.phase, saved.detail]).toEqual(["health_check", "waiting"]);
    saved.end("rolled_back", "no answer");
    expect(saved.inFlight()).toBe(false);
    expect(saved.phase).toBe("finished");
    expect(saved.finished_at).not.toBeNull();
    saved.save(path);
    expect(Job.load(path)?.outcome).toBe("rolled_back");
    writeFileSync(path, "{");
    expect(() => Job.load(path)).toThrow(UpdateError);
    const leftovers = readdirSync(dirname(path)).length;
    expect(leftovers).toBe(1);
  });

  // A v0.2.5 daemon wrote the fixture. This build round-trips it byte for byte.
  // A rollback to the Rust build can read the job file this build writes.
  test("a job file the Rust build wrote reads and writes back byte for byte", () => {
    const dir = tempdir();
    const path = Job.path(dir);
    const rust = `{
  "id": "0193e8b0-0000-7000-8000-00000000000a",
  "from": {
    "version": "0.2.5",
    "dir": "/usr/local/lib/omegastar-zero/versions/0.2.5+aaaaaaaa"
  },
  "to": {
    "version": "0.3.0",
    "dir": "/usr/local/lib/omegastar-zero/versions/0.3.0+bbbbbbbb"
  },
  "previous": null,
  "root": "/usr/local/lib/omegastar-zero",
  "unit": "omegastar-zero.service",
  "base": "https://127.0.0.1:443",
  "fingerprint": "${"ab".repeat(32)}",
  "requester": {
    "kind": "system",
    "person": null
  },
  "started_at": "2026-12-19T10:00:00.123456789Z",
  "phase": "health_check",
  "detail": "waiting up to 120 s for omegastar-zero.service to answer as 0.3.0 \\"quoted\\" \\u001b",
  "outcome": null,
  "finished_at": null,
  "health_secs": 120,
  "recorded": false
}`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rust);
    const loaded = Job.load(path);
    expect(loaded?.started_at).toBe("2026-12-19T10:00:00.123456789Z");
    expect(loaded?.detail.endsWith('"quoted" \u001b')).toBe(true);
    loaded?.save(path);
    expect(readFileSync(path, "utf8")).toBe(rust);
    const older = rust.replace(',\n  "recorded": false', "").replace('"previous": null,\n  ', "");
    writeFileSync(path, older);
    const legacy = Job.load(path);
    expect(legacy?.recorded).toBe(false);
    expect(legacy?.previous).toBeNull();
    legacy?.save(path);
    expect(readFileSync(path, "utf8")).toBe(rust);
  });

  test("timestamps come back as chrono writes them and bad fields fail the load", () => {
    const dir = tempdir();
    const path = Job.path(dir);
    const saved = job(dir);
    const text = JSON.stringify(
      { ...saved.toJSON(), started_at: "2026-12-19T12:00:00.5+02:00", extra: 1 },
      null,
      2,
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    const loaded = Job.load(path);
    expect(loaded?.started_at).toBe("2026-12-19T10:00:00.500Z");
    expect(Object.keys(loaded?.toJSON() ?? {})).not.toContain("extra");
    for (const [key, value] of [
      ["phase", "sleeping"],
      ["health_secs", -1],
      ["started_at", "yesterday"],
      ["recorded", null],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...saved.toJSON(), [key]: value }));
      expect(() => Job.load(path)).toThrow(UpdateError);
    }
    const { id: _id, ...noId } = saved.toJSON();
    writeFileSync(path, JSON.stringify(noId));
    expect(() => Job.load(path)).toThrow(UpdateError);
  });
  test("a corrupt or mistyped job file is refused as a Json error", () => {
    const dir = tempdir();
    const path = join(dir, "job.json");
    const good = {
      id: "j1",
      from: { version: "0.2.5", dir: "/srv/omz/versions/0.2.5" },
      to: { version: "0.3.0", dir: "/srv/omz/versions/0.3.0" },
      previous: null,
      root: "/srv/omz",
      unit: "omzero.service",
      base: "https://127.0.0.1:8443",
      fingerprint: "ab",
      requester: { kind: "user", person: null },
      started_at: "2026-12-19T10:00:00Z",
      phase: "restarting",
      detail: "",
      outcome: null,
      finished_at: null,
      health_secs: 120,
      recorded: false,
    };
    const set = (key: string, value: unknown): string => JSON.stringify({ ...good, [key]: value });
    const { fingerprint: _fingerprint, ...noFingerprint } = good;
    // Every input below is refused, as the Rust `Job::load` (serde_json 1.0.157, chrono 0.4.45) refused the same
    // bytes: a `Json` error naming the file, with the parser's error as its source.
    const cases: string[] = [
      // syntax
      "{x",
      '{"id":"j1",}',
      `${JSON.stringify(good, null, 2)}\n,`,
      // end of input
      "",
      "  \n",
      '{"id":"j1"',
      '{"id":"j1",',
      '{"id":"j1',
      // missing fields
      "{}",
      JSON.stringify(noFingerprint),
      JSON.stringify(noFingerprint, null, 2),
      // wrong types and values
      set("health_secs", "120"),
      set("health_secs", -1),
      set("health_secs", 1.5),
      set("recorded", null),
      set("from", "/srv"),
      set("phase", "sleeping"),
      set("phase", 3),
      set("outcome", "won"),
      // refused dates
      set("started_at", "yesterday"),
      set("started_at", "2026-02-30T10:00:00Z"),
    ];
    for (const text of cases) {
      writeFileSync(path, text);
      let error: unknown;
      try {
        Job.load(path);
      } catch (caught) {
        error = caught;
      }
      expect([text, error instanceof UpdateError]).toEqual([text, true]);
      const variant = (error as UpdateError).variant;
      expect([text, variant.kind, (variant as { what?: string }).what]).toEqual([text, "Json", path]);
      expect((error as UpdateError).message).toBe(`${path} is not valid JSON`);
      expect((variant as { source?: unknown }).source).toBeInstanceOf(Error);
    }
    // `{"finished": null}` is the other form of a unit variant, and a missing `Option` is `None`.
    writeFileSync(path, set("phase", { finished: null }).replace('"person":null', '"x":1'));
    const loaded = Job.load(path);
    expect(loaded?.phase).toBe("finished");
    expect(loaded?.requester.person).toBeNull();
  });
});

// Moved from chrono-ns.test.ts (core's `datetime()` replaced the local parser): `DateTime<Utc>` in job.json, read
// through `Job.load`. Every input is read or refused as chrono 0.4.45 (through serde_json 1.0.157 into `Job`) did
// for the same input (a throwaway Rust build of the same types).
function jobText(startedAt: unknown): string {
  return JSON.stringify({
    id: "j1",
    from: { version: "0.2.5", dir: "/a" },
    to: { version: "0.3.0", dir: "/b" },
    previous: null,
    root: "/o",
    unit: "u",
    base: "b",
    fingerprint: "ab",
    requester: { kind: "user", person: "p" },
    started_at: startedAt,
    phase: "health_check",
    detail: "d",
    outcome: null,
    finished_at: "1960-01-01T00:00:00.0000001Z",
    health_secs: 120,
    recorded: false,
  });
}

/// `Job.load` of `jobText(startedAt)`: `<started_at> <finished_at>`, or `refused` when it fails with a `Json` error.
function loadStarted(startedAt: unknown): string {
  const path = join(tempdir(), "job.json");
  writeFileSync(path, jobText(startedAt));
  try {
    const loaded = Job.load(path);
    return `${loaded?.started_at} ${loaded?.finished_at}`;
  } catch (error) {
    if (error instanceof UpdateError && error.variant.kind === "Json") return "refused";
    throw error;
  }
}

describe("job.json's DateTime<Utc>", () => {
  test("parses as chrono's relaxed RFC 3339 and writes back in UTC, nanoseconds and leap seconds kept", () => {
    const cases: [string, string][] = [
      ["2026-12-19t10:00:00z", "2026-12-19T10:00:00Z"],
      ["2026-12-19 10:00:00+01:00", "2026-12-19T09:00:00Z"],
      ["2026-12-19T10:00:00.5-05:30", "2026-12-19T15:30:00.500Z"],
      ["2026-12-19T10:00:00.123+0100", "2026-12-19T09:00:00.123Z"],
      ["2026-12-19T10:00:00 UTC", "2026-12-19T10:00:00Z"],
      ["2016-12-31T23:59:60Z", "2016-12-31T23:59:60Z"],
      ["2016-12-31T23:59:60.5+01:00", "2016-12-31T22:59:60.500Z"],
      ["2016-12-31T23:59:60.999999999Z", "2016-12-31T23:59:60.999999999Z"],
      ["2026-12-19T10:00:00.123456789Z", "2026-12-19T10:00:00.123456789Z"],
      ["2026-12-19T10:00:00.000000001Z", "2026-12-19T10:00:00.000000001Z"],
      ["2026-12-19T10:00:00.1234567891234Z", "2026-12-19T10:00:00.123456789Z"],
      ["1960-01-01T00:00:00.0000001Z", "1960-01-01T00:00:00.000000100Z"],
      ["-0001-12-19T10:00:00Z", "-0001-12-19T10:00:00Z"],
      ["+10000-01-01T00:00:00Z", "+10000-01-01T00:00:00Z"],
      ["2026-12-19T10:00:00\u221205:00", "2026-12-19T15:00:00Z"],
      ["2026-12-19T10:00:00+05 : 30", "2026-12-19T04:30:00Z"],
      ["2026-12-19T10:00:00\u00a0Z", "2026-12-19T10:00:00Z"],
    ];
    for (const [text, utc] of cases) expect(loadStarted(text)).toBe(`${utc} 1960-01-01T00:00:00.000000100Z`);
    // Refused (the wording is the date library's).
    const errors: string[] = [
      "2026-12-19T10:00",
      "2026-12-19T10:00:00Zx",
      "2026-12-19T10:00:00+05:60",
      "2026-12-19T10:00:00+24:00",
      "+262142-12-31T23:59:59-01:00",
      "2026-12-19T10:00:00+05",
      "yesterday",
    ];
    for (const text of errors) expect([text, loadStarted(text)]).toEqual([text, "refused"]);
  });

  test("Job.load keeps them and refuses what chrono refused", () => {
    expect(loadStarted("2016-12-31T23:59:60.999999999Z")).toBe("2016-12-31T23:59:60.999999999Z 1960-01-01T00:00:00.000000100Z");
    expect(loadStarted("yesterday")).toBe("refused");
    expect(loadStarted(1)).toBe("refused");
  });
});
