import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Config } from "../core/index.ts";
import { layout } from "../lib/update/index.ts";
import { pairing } from "../modules/setup/index.ts";
import {
  type Args,
  FIRST_START,
  type Links,
  type Need,
  type Output,
  Printer,
  type Progress,
  type Status,
  UPGRADED,
  checkPlatform,
  displayIp,
  displayStatus,
  envFile,
  layOut,
  minutes,
  requireRoot,
  quietResult,
  setUpBefore,
  stillStarting,
  tuiPath,
  unit,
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
  return { yes: false, watch: false, plain: false, ...extra };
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

  test("the wait for the first start is long and says how long so far", () => {
    expect(Math.floor(FIRST_START / 1000)).toBe(900);
    expect(minutes(245_000)).toBe("4m 05s");
    expect(minutes(900)).toBe("0m 00s");
    expect(stillStarting(60_000)).toBe(
      "Waiting for the server to start (1m 00s so far). The first start downloads the service images.",
    );
  });

  test("the pairing code is awaited for a limited time", async () => {
    const dir = tempdir();
    const config = configWithDataDir(dir);
    let error: unknown;
    try {
      await waitForCode(config, 50);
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
    const found = await waitForCode(config, 5000);
    expect(found === undefined ? undefined : pairing.PairingCode.encode(found)).toBe(encoded);
    fs.rmSync(dir, { recursive: true, force: true });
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
