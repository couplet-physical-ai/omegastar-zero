import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import * as update from "../lib/update/index.ts";
import { chain } from "./errors.ts";
import {
  type SettingsCommand,
  type UpdateCommand,
  ended,
  olderHint,
  replace,
  resultText,
  runLine,
  selfUpdateRefusal,
  settingsLine,
  rolledBackNote,
  statusSummary,
  toRequest,
} from "./update_cmd.ts";

/** The JSON body of a request: `Payload::Json(body)`, nothing for a form or no body. */
function jsonBody(body: unknown): unknown {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "object" && "kind" in body) {
    const payload = body as { kind: string; value?: unknown };
    return payload.kind === "Json" ? payload.value : undefined;
  }
  return body;
}

function sent(command: UpdateCommand): [string, string, unknown] {
  const request = toRequest(command);
  return [request.method, request.uri, jsonBody(request.body)];
}

/** `omzero server update apply` with clap's defaults. */
function apply(fields: Partial<Extract<UpdateCommand, { kind: "Apply" }>> = {}): UpdateCommand {
  return { kind: "Apply", noWait: false, timeout: 900, ...fields };
}

function set(fields: Omit<SettingsCommand, "kind">): UpdateCommand {
  return { kind: "Settings", command: { kind: "Set", ...fields } };
}

/** A status whose update to `to` ended with `outcome`. */
function endedView(to: string, outcome: unknown): unknown {
  return { run: { from: "0.2.4", to, phase: "finished", outcome, detail: "why" } };
}

describe("update_cmd", () => {
  test("each command sends its operation", () => {
    const route = (command: UpdateCommand): string => {
      const [method, uri] = sent(command);
      return `${method} ${uri}`;
    };
    expect(route({ kind: "Status" })).toBe("GET /api/v1/server/update");
    expect(route({ kind: "Check" })).toBe("POST /api/v1/server/update/check");
    expect(route(apply())).toBe("POST /api/v1/server/update/apply");
    expect(route({ kind: "Settings" })).toBe("GET /api/v1/server/update/settings");
    expect(route(set({ window: "04:00" }))).toBe("PATCH /api/v1/server/update/settings");
    // `apply --version 0.2.5 --no-wait`
    expect(sent(apply({ version: "0.2.5", noWait: true }))[2]).toEqual({ version: "0.2.5" });
    // `settings set --auto-install on --check-every-hours 12`
    expect(sent(set({ autoInstall: true, checkEveryHours: 12 }))[2]).toEqual({
      auto_install: true,
      check_every_hours: 12,
    });
    // `settings set --check off`
    expect(sent(set({ check: false }))[2]).toEqual({ check: false });
    // clap validates these options: `--check no` is false; hours 0 and 25 are refused.
  });

  test("an apply without a version sends a null one and settings set sends only what is given", () => {
    expect(sent(apply())[2]).toEqual({ version: null });
    expect(sent(set({}))[2]).toEqual({});
    expect(sent(set({ check: true, checkEveryHours: 6, autoInstall: false, window: "03:00" }))[2]).toEqual({
      check: true,
      check_every_hours: 6,
      auto_install: false,
      window: "03:00",
    });
  });

  test("the status reads as lines", () => {
    const view = {
      current: "0.2.4",
      latest: { version: "0.2.5", notes_url: "https://example.com/notes" },
      available: true,
      installable: true,
      blocked: null,
      checked_at: "2026-12-16T20:00:00Z",
      check_error: null,
      source: "GitHub Releases",
      run: { phase: "downloading", from: "0.2.4", to: "0.2.5", progress: 45, detail: "", outcome: null },
      settings: { check: true, check_every_hours: 6, auto_install: false, window: "03:00" },
    };
    let text = statusSummary(view);
    expect(text).toContain("version      0.2.4\n");
    expect(text).toContain("latest       0.2.5 (ready to install: `omzero server update apply`)");
    expect(text).toContain("notes        https://example.com/notes");
    expect(text).toContain("update       0.2.4 → 0.2.5: downloading (45%)");
    expect(text.endsWith("settings     checks every 6 h; installs when an admin says; window 03:00")).toBe(true);
    const fresh = {
      current: "0.2.4",
      latest: null,
      checked_at: null,
      source: "file:///srv/rel",
      settings: { check: false, auto_install: true, window: "04:30" },
    };
    text = statusSummary(fresh);
    expect(text).toContain("latest       not checked yet");
    expect(text).toContain("checked      never");
    expect(text).toContain("automatic checks off; installs on its own; window 04:30");
    const manual = {
      current: "0.2.4",
      latest: { version: "1.0.0" },
      available: true,
      installable: false,
      blocked: "1.0.0 is a new major version",
      settings: {},
    };
    text = statusSummary(manual);
    expect(text).toContain("1.0.0 (needs the installer)");
    expect(text).toContain("why          1.0.0 is a new major version");
    const handRolledBack = { current: "0.3.0", run: { phase: "done", from: "0.3.0", to: "0.3.1", outcome: "done", detail: "" } };
    expect(statusSummary(handRolledBack)).toContain("update       0.3.0 → 0.3.1: done");
    expect(rolledBackNote(handRolledBack)).toBe("note: the server runs 0.3.0, not 0.3.1: it went back to 0.3.0 after this update (a rollback)");
    expect(rolledBackNote({ current: "0.3.1", run: { from: "0.3.0", to: "0.3.1", outcome: "done" } })).toBeUndefined();
    expect(rolledBackNote(view)).toBeUndefined();
    expect(rolledBackNote(fresh)).toBeUndefined();
    expect(settingsLine({ check: true, check_every_hours: 12, auto_install: true, window: "02:00" })).toBe(
      "checks every 12 h; installs on its own; window 02:00",
    );
  });

  test("the whole status, line by line", () => {
    const view = {
      current: "0.2.4",
      latest: { version: "0.2.4" },
      available: false,
      installable: false,
      checked_at: "2026-12-16T20:00:00Z",
      check_error: "cannot reach https://example.com",
      source: "GitHub Releases",
      run: null,
      settings: { check: true, auto_install: false, window: "03:00" },
    };
    expect(statusSummary(view)).toBe(
      [
        "version      0.2.4",
        "latest       0.2.4 (up to date)",
        "checked      2026-12-16T20:00:00Z",
        "check failed cannot reach https://example.com",
        "source       GitHub Releases",
        "settings     checks every 0 h; installs when an admin says; window 03:00",
      ].join("\n"),
    );
    expect(statusSummary({})).toBe(
      [
        "version      ",
        "latest       not checked yet",
        "checked      never",
        "source       ",
        "settings     automatic checks off; installs when an admin says; window ",
      ].join("\n"),
    );
  });

  test("a followed update ends with its outcome for its version", () => {
    expect(ended(endedView("0.2.5", "done"), "0.2.5")).toBe(true);
    expect(ended(endedView("0.2.5", "rolled_back"), "0.2.5")).toBe(false);
    expect(ended(endedView("0.2.5", "failed"), "0.2.5")).toBe(false);
    expect(ended(endedView("0.2.5", null), "0.2.5")).toBeUndefined();
    // an older update is not this one
    expect(ended(endedView("0.2.3", "done"), "0.2.5")).toBeUndefined();
    expect(ended({ run: null }, "0.2.5")).toBeUndefined();
    expect(
      runLine({ from: "0.2.4", to: "0.2.5", phase: "finished", outcome: "rolled_back", detail: "no answer" }),
    ).toBe("0.2.4 → 0.2.5: rolled back: no answer");
    expect(runLine({ from: "0.2.4", to: "0.2.5", phase: "health_check", detail: "" })).toBe(
      "0.2.4 → 0.2.5: health check",
    );
    expect(
      runLine({ from: "0.2.4", to: "0.2.5", phase: "downloading", progress: 7, detail: "downloading 0.2.5" }),
    ).toBe("0.2.4 → 0.2.5: downloading 0.2.5 (7%)");
    expect(runLine({ from: "0.2.4", to: "0.2.5", phase: "finished", outcome: "done", detail: "" })).toBe(
      "0.2.4 → 0.2.5: done",
    );
  });

  test("a run line takes only whole progress and a null run still makes one", () => {
    expect(runLine({ from: "a", to: "b", phase: "rolling_back", progress: 4.5, detail: "" })).toBe(
      "a → b: rolling back",
    );
    expect(runLine({ from: "a", to: "b", phase: "x", progress: -1, detail: "" })).toBe("a → b: x");
    expect(runLine({ from: "a", to: "b", phase: "x", progress: 2n ** 60n, detail: "" })).toBe(
      `a → b: x (${(2n ** 60n).toString()}%)`,
    );
    expect(runLine(null)).toBe(" → : ");
  });

  test("only a cli of its own replaces itself and an older one hears about it", () => {
    expect(selfUpdateRefusal("/usr/local/lib/omegastar-zero/versions/0.2.4+aaaaaaaa/omzero")).toBeDefined();
    expect(selfUpdateRefusal("/home/me/.cache/omegastar-zero/bin/0.2.4/omzero")).toContain(
      "npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz",
    );
    expect(selfUpdateRefusal("/home/me/.local/bin/omzero")).toBeUndefined();
    const mine = "/home/me/.local/bin/omzero";
    const hint = olderHint(mine, "0.2.4", "0.2.5");
    expect(hint).toBeDefined();
    expect(
      hint?.startsWith(
        "note: the server runs 0.2.5 and this omzero is 0.2.4; update it with `omzero self-update`",
      ),
    ).toBe(true);
    expect(olderHint(mine, "0.2.5", "0.2.5")).toBeUndefined();
    expect(olderHint(mine, "0.2.6", "0.2.5")).toBeUndefined();
    expect(olderHint(mine, "0.2.4", "garbage")).toBeUndefined();
    const servers = "/usr/local/lib/omegastar-zero/versions/0.2.4+aaaaaaaa/omzero";
    // the server's own omzero follows the server
    expect(olderHint(servers, "0.2.4", "0.2.5")).toBeUndefined();
    const npx = "/root/.cache/omegastar-zero/bin/0.2.4/omzero";
    expect(olderHint(npx, "0.2.4", "0.2.5")?.endsWith("update it with `npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz`")).toBe(true);
  });

  test("the hint names the release base or both ways to update", () => {
    const mine = "/home/me/.local/bin/omzero";
    const saved = process.env[update.release.BASE_ENV];
    try {
      delete process.env[update.release.BASE_ENV];
      expect(olderHint(mine, "v0.2.4", "0.2.5-rc.1+build")).toBe(
        "note: the server runs 0.2.5-rc.1 and this omzero is 0.2.4; update it with " +
          "`omzero self-update` (or `npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz`)",
      );
      process.env[update.release.BASE_ENV] = "file:///srv/rel";
      expect(olderHint(mine, "0.2.4", "0.2.5")).toBe(
        "note: the server runs 0.2.5 and this omzero is 0.2.4; update it with `omzero self-update`",
      );
    } finally {
      if (saved === undefined) {
        delete process.env[update.release.BASE_ENV];
      } else {
        process.env[update.release.BASE_ENV] = saved;
      }
    }
  });

  test("what the new omzero said, or why it did not run", () => {
    expect(resultText({ ok: 'omzero "1.0"' })).toBe('said "omzero \\"1.0\\""');
    expect(resultText({ err: new Error("spawnSync x ENOEXEC") })).toBe("spawnSync x ENOEXEC");
  });
});

/** A release archive at `<dir>/omzero.tar.gz` holding `omzero` with `contents`, and its SHA-256. */
function archiveOf(dir: string, contents: string): { archive: string; url: string; sum: string } {
  const stage = fs.mkdtempSync(path.join(dir, "stage-"));
  fs.writeFileSync(path.join(stage, "omzero"), contents, { mode: 0o755 });
  const archive = path.join(dir, "omzero.tar.gz");
  const made = spawnSync("tar", ["-czf", archive, "-C", stage, "omzero"], { timeout: 30_000, stdio: "ignore" });
  expect(made.status).toBe(0);
  const sum = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  return { archive, url: pathToFileURL(archive).href, sum };
}

/** A temporary directory with an old `bin/omzero` to replace. */
function scene(): { dir: string; exe: string; download: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omz-self-update-"));
  fs.mkdirSync(path.join(dir, "bin"));
  const exe = path.join(dir, "bin", "omzero");
  fs.writeFileSync(exe, "old", { mode: 0o755 });
  return { dir, exe, download: path.join(dir, "bin", `.omzero.tar.gz.${process.pid}`) };
}

function messageOf(error: unknown): string {
  return chain(error);
}

describe("replace", () => {
  test("a good archive takes the executable's place, executable, in one rename", async () => {
    const { dir, exe, download } = scene();
    try {
      const script = '#!/bin/sh\necho "omzero 9.9.9"\n';
      const { url, sum } = archiveOf(dir, script);
      await replace(update.release.httpClient(), { url, expected: sum, version: "9.9.9" }, download, exe);
      expect(fs.readFileSync(exe, "utf8")).toBe(script);
      expect(fs.statSync(exe).mode & 0o777).toBe(0o755);
      expect(fs.existsSync(`${exe}.new`)).toBe(false);
      expect(fs.existsSync(download)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a checksum mismatch leaves the executable alone", async () => {
    const { dir, exe, download } = scene();
    try {
      const { url, sum } = archiveOf(dir, '#!/bin/sh\necho "omzero 9.9.9"\n');
      const expected = "a".repeat(64);
      const failed = await replace(update.release.httpClient(), { url, expected, version: "9.9.9" }, download, exe)
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(messageOf(failed)).toBe(`checksum mismatch for ${url}: expected ${expected}, got ${sum}`);
      expect(fs.readFileSync(exe, "utf8")).toBe("old");
      expect(fs.existsSync(`${exe}.new`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an omzero that says another version, or does not run, is not put in place", async () => {
    const { dir, exe, download } = scene();
    try {
      let { url, sum } = archiveOf(dir, '#!/bin/sh\necho "  omzero 1.0  "\n');
      let failed = await replace(update.release.httpClient(), { url, expected: sum, version: "9.9.9" }, download, exe)
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(messageOf(failed)).toBe('the downloaded omzero does not run here (said "omzero 1.0")');
      expect(fs.readFileSync(exe, "utf8")).toBe("old");
      expect(fs.existsSync(`${exe}.new`)).toBe(false);
      fs.rmSync(download, { force: true });
      ({ url, sum } = archiveOf(dir, "garbage\n"));
      failed = await replace(update.release.httpClient(), { url, expected: sum, version: "9.9.9" }, download, exe)
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(messageOf(failed)).toStartWith("the downloaded omzero does not run here (");
      expect(messageOf(failed)).toContain("exec format error");
      expect(fs.readFileSync(exe, "utf8")).toBe("old");
      expect(fs.existsSync(`${exe}.new`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
