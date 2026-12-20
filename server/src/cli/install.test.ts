import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Config } from "../core/index.ts";
import { CURRENT, finish, layout, systemd } from "../lib/update/index.ts";
import { pairing } from "../modules/setup/index.ts";
import {
  type Args,
  FIRST_START,
  K3S_DOWNLOAD_FAILED,
  K3S_READY_MS,
  K3S_VERSION,
  type Links,
  type Need,
  type Output,
  Printer,
  type Progress,
  RESTARTS,
  type Status,
  type System,
  UPGRADED,
  alreadyRuns,
  type UnitWatch,
  checkPlatform,
  confirmPrompt,
  displayIp,
  displayStatus,
  envFile,
  follow,
  installK3s,
  layOut,
  minutes,
  requireRoot,
  retrySteps,
  stalledOn,
  toRetry,
  quietResult,
  setUpBefore,
  stillStarting,
  tuiPath,
  unit,
  upgraded,
  waitForCode,
  writeIfChanged,
} from "./install.ts";

function tempdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "omz-install-"));
}

function message(f: () => unknown): string {
  try {
    f();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected an error");
}

/** Builds `omzero install` args with clap defaults and any supplied overrides. */
function args(extra: Partial<Args> = {}): Args {
  return { yes: false, watch: false, plain: false, noFollow: false, ...extra };
}

/** `Config::default()` with another data directory. */
function configWithDataDir(dataDir: string): Config {
  const statics = Config as unknown as { default?: () => Config };
  const base: Config = typeof statics.default === "function" ? statics.default() : new Config();
  return Object.assign(base, { dataDir });
}

/** A finished command's output. */
function out(code: number, stdout: string, stderr: string): Output {
  return {
    status: { code, signal: null },
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
  };
}

/**
 * The progress object of two steps, images and database, with `needs` as `SetupState::from_steps` derives it:
 * the database step waits for input while it is pending or failed.
 */
function state(images: [Status, number, string], database: Status): Progress {
  const needs: Need | null = database === "pending" || database === "failed" ? "database" : null;
  return {
    steps: [
      { id: "images", label: "Download service images", status: images[0], progress: images[1], detail: images[2] },
      { id: "database", label: "Connect the database", status: database, progress: 0, detail: "" },
    ],
    needs,
    done: false,
  };
}

/** Images done and zulip at `status`. */
function zulip(status: Status): Progress {
  return {
    steps: [
      { id: "images", label: "Download service images", status: "done", progress: 100, detail: "" },
      { id: "zulip", label: "Start Zulip", status, progress: 0, detail: status === "failed" ? "pull refused" : "" },
    ],
    needs: null,
    done: false,
  };
}

/** A stand-in for systemd: `show` answers each of `states` in turn (the last one again), or throws when empty. */
function watch(states: string[], description = "failed/failed, result exit-code, exit status 1, restarted 3 times"): UnitWatch & {
  shown: number;
} {
  const fake = {
    shown: 0,
    show: async (): Promise<string> => {
      const next = states[Math.min(fake.shown, states.length - 1)];
      fake.shown += 1;
      if (next === undefined) throw new Error("systemctl: not found");
      return next;
    },
    describe: async (): Promise<string> => description,
  };
  return fake;
}

/** A unit that runs and never restarts. */
const steady = (): UnitWatch => watch(["ActiveState=active\nNRestarts=0\n"]);

/** The error `f` rejects with. */
async function rejection(f: () => Promise<unknown>): Promise<Error> {
  try {
    await f();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected an error");
}

/** One call the K3s step made: the command line, or `write <file>`. */
interface Call {
  line: string;
  env?: Readonly<Record<string, string>>;
}

/**
 * A stand-in machine that records every call. `fails` names command lines (by prefix) that fail, `running` says
 * whether `systemctl is-active k3s` answers yes, and `written` whether the drop-in changes when written.
 */
function machine(options: { fails?: string[]; k3s?: boolean; running?: boolean; written?: boolean; readyAfter?: number }) {
  const calls: Call[] = [];
  const said: string[] = [];
  let clock = 0;
  let readyChecks = 0;
  const fail = (line: string): void => {
    if (line === "sh /tmp/omz-k3s-test/install.sh") options.k3s = true;
    if (line === "k3s --version" && options.k3s !== true) throw new Error("`k3s` failed (exit status: 127)");
    if (line.startsWith("systemctl is-active") && options.running !== true) throw new Error("`systemctl` failed (exit status: 3)");
    if (line.startsWith("k3s kubectl get --raw=/readyz")) {
      readyChecks += 1;
      if (readyChecks <= (options.readyAfter ?? 0)) throw new Error("`k3s` failed (exit status: 1): connection refused");
    }
    if ((options.fails ?? []).some((prefix) => line.startsWith(prefix))) throw new Error(`\`${line}\` failed (exit status: 6)`);
  };
  const system: System = {
    run(program, words, _seconds, env) {
      const line = [program, ...words].join(" ");
      calls.push(env === undefined ? { line } : { line, env });
      fail(line);
    },
    quiet(program, words) {
      const line = [program, ...words].join(" ");
      calls.push({ line });
      fail(line);
      return "";
    },
    write(file) {
      calls.push({ line: `write ${file}` });
      return options.written ?? true;
    },
    tempDir: () => "/tmp/omz-k3s-test",
    removeDir(dir) {
      calls.push({ line: `remove ${dir}` });
    },
    say(line) {
      said.push(line);
    },
    async sleep(ms) {
      clock += ms;
    },
    now: () => clock,
  };
  return { system, calls, said, lines: () => calls.map((call) => call.line) };
}

/** A stand-in daemon that answers each of `healths` in turn, then the last one again. */
function answers(healths: finish.Health[]): finish.Probe & { asked: number } {
  const probe = {
    asked: 0,
    health: async (): Promise<finish.Health> => {
      const next = healths[Math.min(probe.asked, healths.length - 1)];
      probe.asked += 1;
      if (next === undefined) throw new Error("no answers");
      return next;
    },
  };
  return probe;
}

/** A stand-in systemd that describes the unit as `text` and restarts nothing. */
function described(text: string): systemd.Units & { asked: number } {
  const units = {
    asked: 0,
    restartUnit: async (): Promise<void> => {
      throw new Error("the installer restarts nothing here");
    },
    describeUnit: async (): Promise<string> => {
      units.asked += 1;
      return text;
    },
  };
  return units;
}

function labelled(id: string, status: Status): Progress["steps"][number] {
  return { id, label: `Step ${id}`, status, progress: 0, detail: "" };
}

describe("install", () => {
  test("quiet commands show their output only when they fail", () => {
    expect(quietResult("sh", out(0, "service/traefik patched\n", ""))).toBe("service/traefik patched\n");
    expect(quietResult("sh", out(0, "", ""))).toBe("");
    const error = message(() => quietResult("sh", out(1, "", "Error from server (Forbidden)\n")));
    expect(error.includes("`sh` failed") && error.endsWith(": Error from server (Forbidden)")).toBe(true);
    expect(error).toBe("`sh` failed (exit status: 1): Error from server (Forbidden)");
  });

  test("the environment file carries the public ip and the k3s settings", () => {
    expect(envFile(args())).toBeUndefined();
    expect(envFile(args({ publicIp: "203.0.113.7" }))).toBe("OMZ_PUBLIC_IP=203.0.113.7\n");
    const all = args({ publicIp: "203.0.113.7", k3sConfig: "/srv/k3s.yaml", namespace: "team" });
    expect(envFile(all)).toBe("OMZ_PUBLIC_IP=203.0.113.7\nOMZ_K3S_CONFIG=/srv/k3s.yaml\nOMZ_NAMESPACE=team\n");
    expect(envFile(args({ namespace: "team" }))).toBe("OMZ_NAMESPACE=team\n");
    // `--runtime k3s` is rejected by the clap tree (commands.test.ts).
  });

  test("the installer lays the release out and links through current", async () => {
    const dir = tempdir();
    const release = path.join(dir, "cache");
    fs.mkdirSync(path.join(release, "web"), { recursive: true });
    fs.writeFileSync(path.join(release, "omzero"), "v1");
    fs.writeFileSync(path.join(release, "omzero-tui"), "tui");
    fs.writeFileSync(path.join(release, "web/index.html"), "web v1");
    const links: Links = {
      bin: path.join(dir, "bin/omzero"),
      tui: path.join(dir, "bin/omzero-tui"),
      web: path.join(dir, "share/web"),
    };
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.writeFileSync(links.bin, "old binary");
    fs.mkdirSync(links.web, { recursive: true });
    fs.writeFileSync(path.join(links.web, "index.html"), "old web");
    const releases = new layout.Layout(path.join(dir, "lib"));
    expect(await layOut(releases, path.join(release, "omzero"), links)).toBe(true);
    expect(fs.readFileSync(links.bin, "utf8")).toBe("v1");
    expect(fs.readFileSync(links.tui, "utf8")).toBe("tui");
    expect(fs.readFileSync(path.join(links.web, "index.html"), "utf8")).toBe("web v1");
    expect(() => fs.readlinkSync(links.bin)).not.toThrow();
    // The same release changes nothing.
    expect(await layOut(releases, path.join(release, "omzero"), links)).toBe(false);
    const first: string | undefined = (await releases.currentDir()) ?? undefined;
    expect(first).toBeDefined();
    fs.writeFileSync(path.join(release, "omzero"), "v2");
    expect(await layOut(releases, path.join(release, "omzero"), links)).toBe(true);
    expect(fs.readFileSync(links.bin, "utf8")).toBe("v2");
    expect((await releases.previousDir()) ?? undefined).toBe(first);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("files are written only when they change", () => {
    const dir = tempdir();
    const file = path.join(dir, "env");
    expect(writeIfChanged(file, "A=1\n", 0o600)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("A=1\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(writeIfChanged(file, "A=1\n", 0o600)).toBe(false);
    expect(writeIfChanged(file, "A=2\n", 0o644)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("A=2\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the progress view is found beside the executable first", () => {
    const dir = tempdir();
    const exe = path.join(dir, "release/omzero");
    const installed = path.join(dir, "bin/omzero-tui");
    fs.mkdirSync(path.join(dir, "release"), { recursive: true });
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    expect(tuiPath(exe, installed)).toBeUndefined();
    fs.writeFileSync(installed, "x");
    expect(tuiPath(exe, installed)).toBe(installed);
    expect(tuiPath(undefined, installed)).toBe(installed);
    fs.writeFileSync(path.join(dir, "release/omzero-tui"), "x");
    expect(tuiPath(exe, installed)).toBe(path.join(dir, "release/omzero-tui"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an upgrade is a server with a database and waits for no code", async () => {
    const dir = tempdir();
    const file = path.join(dir, "server.toml");
    expect(await setUpBefore(file)).toBe(false);
    fs.writeFileSync(file, 'setup_token = "tok"\n');
    expect(await setUpBefore(file)).toBe(false);
    fs.writeFileSync(file, 'database_url = "postgres://omz:pw@db.example.com/omz"\n');
    expect(await setUpBefore(file)).toBe(true);
    fs.writeFileSync(file, "not toml [");
    expect(await setUpBefore(file)).toBe(false);
    expect(UPGRADED.includes("omzero server runtime show")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an upgrade ends once the server answers as the new release", async () => {
    const units = described("active/running");
    // Old answers first, then the new release twice in a row.
    const probe = answers([{ kind: "silent", why: "connection refused" }, { kind: "answered", version: "0.2.5" }, { kind: "answered", version: CURRENT }]);
    expect(await upgraded(true, probe, units, 30, 1)).toBe(UPGRADED);
    expect(probe.asked).toBe(4);
    expect(units.asked).toBe(0);
    // A rerun of the same release says so instead of claiming a new one.
    const same = await upgraded(false, answers([{ kind: "answered", version: CURRENT }]), units, 30, 1);
    expect(same).toBe(alreadyRuns(CURRENT));
    expect(same).toContain(CURRENT);
    expect(same).not.toBe(UPGRADED);
  });

  test("an upgrade whose server does not answer as the new release fails with its state and the rollback", async () => {
    const units = described("activating/auto-restart, result exit-code, exit status 1, restarted 4 times; last log: migration 1042 failed");
    const old = await rejection(() => upgraded(true, answers([{ kind: "answered", version: "0.2.5" }]), units, 0, 1));
    expect(units.asked).toBe(1);
    expect(old.message).toContain(CURRENT);
    expect(old.message).toContain("it answered as 0.2.5");
    expect(old.message).toContain("migration 1042 failed");
    expect(old.message).toContain("docs/admin/updates.md#rolling-back-by-hand");
    expect(old.message).toContain("`journalctl -u omegastar-zero`");
    const silent = await rejection(() => upgraded(false, answers([{ kind: "silent", why: "connection refused" }]), units, 0, 1));
    expect(silent.message).toContain("connection refused");
  });

  test("the wait for the first start is long and says how long so far", () => {
    expect(Math.floor(FIRST_START / 1000)).toBe(900);
    expect(minutes(245_000)).toBe("4m 05s");
    expect(minutes(900)).toBe("0m 00s");
    const line = stillStarting(60_000);
    expect(line).toContain("(1m 00s so far)");
    // The pairing code comes seconds after the start, before any image: the line points at the log, not at images.
    expect(line).not.toContain("images");
    expect(line).toContain("`journalctl -u omegastar-zero`");
  });

  test("the pairing code is awaited for a limited time", async () => {
    const dir = tempdir();
    const config = configWithDataDir(dir);
    let error: unknown;
    try {
      await waitForCode(config, 50, steady());
    } catch (caught) {
      error = caught;
    }
    // times out
    expect((error as Error).message).toBe(
      "the server wrote no pairing code in 0m 00s; see `journalctl -u omegastar-zero`",
    );
    const json = JSON.stringify({ v: 1, h: ["203.0.113.7"], p: 7443, t: "tok", f: "ab" });
    const encoded = `OMZ1-${Buffer.from(json).toString("base64url")}`;
    fs.writeFileSync(await pairing.path(dir), encoded);
    const found = await waitForCode(config, 5000, steady());
    expect(found === undefined ? undefined : pairing.PairingCode.encode(found)).toBe(encoded);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("--no-follow prints the pairing code and the install link, then returns", async () => {
    const dir = tempdir();
    const config = configWithDataDir(dir);
    const json = JSON.stringify({ v: 1, h: ["203.0.113.7"], p: 7443, t: "tok", f: "ab" });
    const encoded = `OMZ1-${Buffer.from(json).toString("base64url")}`;
    fs.writeFileSync(await pairing.path(dir), encoded);
    const code = pairing.PairingCode.decode(encoded);
    const printed: string[] = [];
    // `Screen` is skipped too: a provisioning script gets the two lines, never the full-screen view.
    await follow(config, "Screen", { noFollow: true, unit: steady(), print: (line) => printed.push(line) });
    expect(printed.filter((line) => line !== "")).toEqual([
      `Pairing code: ${encoded}`,
      `In a browser:  ${pairing.PairingCode.installUrl(code)}`,
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the wait for the pairing code stops when the unit crash-loops", async () => {
    const dir = tempdir();
    const config = configWithDataDir(dir);
    // Restarts count from the wait's start: a unit that restarted before the install is not crash-looping now.
    const looping = watch(["NRestarts=5\nActiveState=activating\n", "ActiveState=activating\nNRestarts=6\n", "ActiveState=activating\nNRestarts=7\n", "ActiveState=activating\nNRestarts=8\n"]);
    const error = await rejection(() => waitForCode(config, 60_000, looping));
    expect(looping.shown).toBe(1 + RESTARTS);
    expect(error.message).toContain("failed/failed, result exit-code, exit status 1, restarted 3 times");
    expect(error.message).toContain("`journalctl -u omegastar-zero`");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the wait for the pairing code stops when the unit failed", async () => {
    const dir = tempdir();
    const config = configWithDataDir(dir);
    const failed = watch(["ActiveState=failed\nNRestarts=0\n"], "failed/failed, result start-limit-hit");
    const error = await rejection(() => waitForCode(config, 60_000, failed));
    expect(failed.shown).toBe(2);
    expect(error.message).toContain("result start-limit-hit");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("fewer restarts, or no systemd to ask, keep the wait going until its limit", async () => {
    const dir = tempdir();
    const config = configWithDataDir(dir);
    const twice = watch(["ActiveState=activating\nNRestarts=0\n", "ActiveState=activating\nNRestarts=2\n"]);
    const slow = await rejection(() => waitForCode(config, 1500, twice));
    expect(slow.message.startsWith("the server wrote no pairing code in")).toBe(true);
    expect(twice.shown).toBeGreaterThan(2);
    const none = await rejection(() => waitForCode(config, 600, watch([])));
    expect(none.message.startsWith("the server wrote no pairing code in")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a machine without k3s gets the pinned release from a downloaded script, then waits for its api", async () => {
    const fake = machine({ readyAfter: 2 });
    await installK3s(fake.system, false);
    const script = "/tmp/omz-k3s-test/install.sh";
    expect(fake.lines()).toEqual([
      "k3s --version",
      "write /etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml",
      `curl -fsSL --retry 3 --max-time 120 -o ${script} https://get.k3s.io`,
      `sh ${script}`,
      "remove /tmp/omz-k3s-test",
      "k3s --version",
      "k3s kubectl get --raw=/readyz",
      "k3s kubectl get --raw=/readyz",
      "k3s kubectl get --raw=/readyz",
    ]);
    expect(fake.calls[3]?.env).toEqual({ INSTALL_K3S_VERSION: K3S_VERSION });
    expect(K3S_VERSION).toMatch(/^v1\.[0-9]+\.[0-9]+\+k3s[0-9]+$/);
    // The download is never piped into a shell.
    expect(fake.lines().some((line) => line.includes("|"))).toBe(false);
  });

  test("a failed download of the k3s script stops the install and says why", async () => {
    const fake = machine({ fails: ["curl"] });
    const error = await rejection(() => installK3s(fake.system, false));
    expect(error.message.startsWith(K3S_DOWNLOAD_FAILED)).toBe(true);
    // Nothing runs after it, and the download's directory is gone.
    expect(fake.lines().slice(-2)).toEqual([
      "curl -fsSL --retry 3 --max-time 120 -o /tmp/omz-k3s-test/install.sh https://get.k3s.io",
      "remove /tmp/omz-k3s-test",
    ]);
  });

  test("a new k3s whose api never gets ready fails after its limit", async () => {
    const fake = machine({ readyAfter: Number.MAX_SAFE_INTEGER });
    const error = await rejection(() => installK3s(fake.system, false));
    expect(error.message).toContain(`${K3S_READY_MS / 1000} s`);
    expect(error.message).toContain("connection refused");
    expect(error.message).toContain("`journalctl -u k3s`");
    const checks = fake.lines().filter((line) => line === "k3s kubectl get --raw=/readyz").length;
    expect(checks).toBe(K3S_READY_MS / 2000 + 1);
  });

  test("an upgrade over a running k3s leaves k3s alone", async () => {
    const fake = machine({ k3s: true, running: true });
    await installK3s(fake.system, true);
    // No install, no drop-in, no restart, no Traefik patch: the pods keep running.
    expect(fake.lines()).toEqual(["k3s --version", "systemctl is-active --quiet k3s"]);
  });

  test("a fresh install over an existing k3s writes the drop-in and restarts k3s only when it changed", async () => {
    const changed = machine({ k3s: true, running: true, written: true });
    await installK3s(changed.system, false);
    expect(changed.lines().slice(0, 3)).toEqual([
      "k3s --version",
      "write /etc/rancher/k3s/config.yaml.d/50-omegastar-zero.yaml",
      "systemctl restart k3s",
    ]);
    expect(changed.lines()).toHaveLength(4);
    expect(changed.lines()[3]?.startsWith("sh -c ")).toBe(true);
    expect(changed.lines()[3]?.endsWith(" sh 60")).toBe(true);
    const same = machine({ k3s: true, running: true, written: false });
    await installK3s(same.system, false);
    expect(same.lines().includes("systemctl restart k3s")).toBe(false);
    // An upgrade over a stopped k3s gets the drop-in and a restart.
    const stopped = machine({ k3s: true, running: false, written: true });
    await installK3s(stopped.system, true);
    expect(stopped.lines().includes("systemctl restart k3s")).toBe(true);
  });

  test("the prompt names the k3s restart only when this machine already has k3s", () => {
    const existing = confirmPrompt(machine({ k3s: true, running: true }).system, false);
    expect(existing).toContain("Traefik");
    expect(existing).toContain("ports 80 and 443");
    expect(existing).toContain("restarts K3s once");
    expect(existing.endsWith("Continue? [y/N] ")).toBe(true);
    const missing = confirmPrompt(machine({}).system, false);
    expect(missing).not.toContain("Traefik");
    expect(missing).toContain("installs K3s when it is missing");
    // An upgrade over a running k3s leaves it alone, so the prompt says nothing of a restart.
    expect(confirmPrompt(machine({ k3s: true, running: true }).system, true)).not.toContain("Traefik");
    // An upgrade over a stopped k3s gets the drop-in, so the prompt names it.
    expect(confirmPrompt(machine({ k3s: true, running: false }).system, true)).toContain("Traefik");
  });

  test("only ubuntu 24.04 on x86_64 is accepted", () => {
    const ubuntu = 'PRETTY_NAME="Ubuntu 24.04.5 LTS"\nID=ubuntu\nVERSION_ID="24.04"\n';
    expect(() => checkPlatform(ubuntu, "x86_64")).not.toThrow();
    const arm = message(() => checkPlatform(ubuntu, "aarch64"));
    expect(arm).toContain("Ubuntu 24.04.5 LTS on aarch64");
    const old = ubuntu.replaceAll("24.04", "22.04");
    expect(() => checkPlatform(old, "x86_64")).toThrow();
    const debian = 'ID=debian\nVERSION_ID="24.04"\n';
    expect(message(() => checkPlatform(debian, "x86_64"))).toContain("an unknown system on x86_64");
    expect(arm).toBe(
      "omzero install supports Ubuntu 24.04 on x86_64 only; this machine runs Ubuntu 24.04.5 LTS on aarch64. " +
        "Create an Ubuntu 24.04 x86_64 server and run the installer there.",
    );
  });

  test("the unit restarts the daemon with its config", () => {
    const text = unit("/etc/omegastar-zero/server.toml");
    expect(text).toContain("ExecStart=/usr/local/bin/omzero serve --config /etc/omegastar-zero/server.toml\n");
    expect(text).toContain("Restart=always\n");
    expect(text).toContain("KillMode=process\n");
    expect(text).toContain("EnvironmentFile=-/etc/omegastar-zero/env\n");
    expect(text).toContain("WantedBy=multi-user.target\n");
    expect(text).toContain("After=network-online.target k3s.service\n");
  });


  test("printer reports changes once", () => {
    const printer = new Printer();
    expect(printer.lines(state(["running", 3, "redis 1 of 40 MB"], "pending"))).toEqual([
      "[running] Download service images 3%: redis 1 of 40 MB",
      "Waiting for the PostgreSQL connection string: continue in the app with the pairing code above.",
    ]);
    expect(printer.lines(state(["running", 7, "redis 3 of 40 MB"], "pending"))).toEqual([]);
    expect(printer.lines(state(["running", 12, "zulip"], "pending"))).toEqual([
      "[running] Download service images 12%: zulip",
    ]);
    expect(printer.lines(state(["done", 100, "6 images"], "running"))).toEqual([
      "[done] Download service images: 6 images",
      "[running] Connect the database",
    ]);
    expect(printer.lines(state(["done", 100, "6 images"], "failed"))).toEqual([
      "[failed] Connect the database",
      "Waiting for the PostgreSQL connection string: continue in the app with the pairing code above.",
    ]);
  });

  test("a stalled setup gets the retry hint once, and again only after a new stall", () => {
    const printer = new Printer();
    const first = printer.lines(zulip("failed"));
    expect(first.slice(0, 2)).toEqual(["[done] Download service images", "[failed] Start Zulip: pull refused"]);
    expect(first).toHaveLength(3);
    expect(first[2]).toContain("`sudo omzero setup retry zulip`");
    expect(first[2]).toContain("`journalctl -u omegastar-zero`");
    // Polling the same state prints nothing more.
    expect(printer.lines(zulip("failed"))).toEqual([]);
    expect(printer.lines(zulip("failed"))).toEqual([]);
    // Retried, it runs and fails again: a new stall, a new hint.
    expect(printer.lines(zulip("running"))).toEqual(["[running] Start Zulip"]);
    const again = printer.lines(zulip("failed"));
    expect(again).toHaveLength(2);
    expect(again[1]).toContain("setup retry zulip");
  });

  test("a failed step is stalled only while nothing runs and no input would rerun it", () => {
    const failed = { id: "zulip", label: "Start Zulip", status: "failed" as Status, progress: 0, detail: "" };
    const running = { id: "chat", label: "Set up Chat", status: "running" as Status, progress: 5, detail: "" };
    const database = { id: "database", label: "Connect the database", status: "failed" as Status, progress: 0, detail: "" };
    expect(stalledOn({ steps: [failed], needs: null, done: false })?.id).toBe("zulip");
    expect(stalledOn({ steps: [failed, running], needs: null, done: false })).toBeUndefined();
    expect(stalledOn({ steps: [failed], needs: null, done: true })).toBeUndefined();
    expect(stalledOn({ steps: [database], needs: "database", done: false })).toBeUndefined();
    expect(stalledOn({ steps: [database], needs: "admin", done: false })?.id).toBe("database");
    expect(new Printer().lines({ steps: [database], needs: "database", done: false })).toHaveLength(2);
  });

  test("a rerun of the installer retries every failed step but the input the server asks for", async () => {
    const progress: Progress = {
      steps: [labelled("images", "done"), labelled("database", "failed"), labelled("keycloak", "failed"), labelled("zulip", "failed"), labelled("chat", "pending")],
      needs: "database",
      done: false,
    };
    expect(toRetry(progress).map((item) => item.id)).toEqual(["keycloak", "zulip"]);
    expect(toRetry({ ...progress, needs: null }).map((item) => item.id)).toEqual(["database", "keycloak", "zulip"]);
    expect(toRetry({ ...progress, done: true })).toEqual([]);
    expect(toRetry({ steps: [labelled("images", "running")], needs: null, done: false })).toEqual([]);

    const posted: string[] = [];
    const lines = await retrySteps(toRetry(progress), async (id) => {
      posted.push(id);
      if (id === "keycloak") throw new Error("step_not_failed");
    });
    // One request per failed step; a refused one is reported and the next still goes.
    expect(posted).toEqual(["keycloak", "zulip"]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Step keycloak");
    expect(lines[0]).toContain("step_not_failed");
    expect(lines[1]).toContain("Step zulip");
    expect(await retrySteps([], async () => {
      throw new Error("never called");
    })).toEqual([]);
  });

  test("printer repeats no error", () => {
    const printer = new Printer();
    expect(printer.waiting("refused")).toBe("Waiting for the server: refused");
    expect(printer.waiting("refused")).toBeUndefined();
    expect(printer.waiting("timeout")).toBeDefined();
    printer.lines(state(["pending", 0, ""], "pending"));
    expect(printer.waiting("timeout")).toBeDefined();
  });

  test("addresses and exit statuses print as Rust prints them", () => {
    expect(displayIp("203.0.113.7")).toBe("203.0.113.7");
    expect(displayIp("2001:DB8:0:0:0:0:0:0001")).toBe("2001:db8::1");
    expect(displayIp("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
    expect(envFile(args({ publicIp: "2001:DB8::0001" }))).toBe("OMZ_PUBLIC_IP=2001:db8::1\n");
    expect(displayStatus({ code: 3, signal: null })).toBe("exit status: 3");
    expect(displayStatus({ code: null, signal: "SIGTERM" })).toBe("signal: 15 (SIGTERM)");
    expect(displayStatus({ code: null, signal: "SIGKILL" })).toBe("signal: 9 (SIGKILL)");
  });

  test("the installer refuses to run without root", () => {
    if (process.getuid?.() === 0) return;
    expect(message(() => requireRoot())).toBe("the installer needs root: run it again with sudo");
  });
});
