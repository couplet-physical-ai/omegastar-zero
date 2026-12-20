import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UpdateError } from "./errors.ts";
import {
  describeText,
  LISTEN_STORE_FILE,
  LISTEN_STORE_MARK,
  listenDropIn,
  listenDropInFile,
  markListenStore,
  ownReleaseDir,
  loadListenStore,
  runCommand,
  unitBusy,
  unitOfCgroup,
  updateUnit,
  updateUnitFile,
} from "./systemd.ts";

/// What the drop-in's check decides for the release directory `release`.
function check(release: string): string {
  return Bun.spawnSync(["sh", "-c", `test -e ${join(release, LISTEN_STORE_FILE)} && echo keep || echo drop`]).stdout.toString().trim();
}

describe("systemd", () => {
  test("the unit comes from the cgroup", () => {
    expect(unitOfCgroup("0::/system.slice/omegastar-zero.service\n")).toBe("omegastar-zero.service");
    expect(unitOfCgroup("12:pids:/system.slice/omz-test.service\n1:name=systemd:/user.slice\n")).toBe(
      "omz-test.service",
    );
    expect(unitOfCgroup("0::/user.slice/user-1000.slice/session-3.scope\n")).toBeUndefined();
    expect(unitOfCgroup("")).toBeUndefined();
  });

  test("the update unit runs the finish step of the job once", () => {
    expect(updateUnit("omegastar-zero.service")).toBe("omegastar-zero-update.service");
    const text = updateUnitFile(
      "omegastar-zero.service",
      "/usr/local/lib/omegastar-zero/current/omzero",
      "/var/lib/omegastar-zero/update/job.json",
    );
    expect(text).toContain("Type=oneshot\n");
    expect(text).toContain(
      "ExecStart=/usr/local/lib/omegastar-zero/current/omzero update-finish --job /var/lib/omegastar-zero/update/job.json\n",
    );
    expect(text).toContain("Description=Omegastar Zero server update for omegastar-zero.service\n");
    // nothing starts it at boot
    expect(text).not.toContain("[Install]");
  });

  test("a unit is described in a line", () => {
    const show =
      "ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\nNRestarts=4\n";
    expect(describeText(show, "\nerror: cannot bind\n")).toBe(
      "activating/auto-restart, result exit-code, exit status 1, restarted 4 times; last log: error: cannot bind",
    );
    expect(describeText("", "")).toBe("/, result , exit status , restarted  times");
  });

  // The unit file matches the Rust version byte for byte. A v0.2.5 daemon wrote that file.
  // This build rewrites it only when it differs. `run` reports failures as `systemd::run` does.
  test("the unit file text is the Rust text", () => {
    expect(updateUnitFile("a.service", "/r/current/omzero", "/d/update/job.json")).toBe(
      "# Written by omzero: switches a.service to a downloaded release, restarts it and rolls back when it does not\n" +
        "# come up. The daemon starts it; nothing else does.\n" +
        "[Unit]\n" +
        "Description=Omegastar Zero server update for a.service\n" +
        "\n" +
        "[Service]\n" +
        "Type=oneshot\n" +
        "ExecStart=/r/current/omzero update-finish --job /d/update/job.json\n" +
        "TimeoutStartSec=20min\n",
    );
    expect(updateUnit("a.service.service")).toBe("a-update.service");
    expect(updateUnit("plain")).toBe("plain-update.service");
  });

  test("a command's output and status make the error", async () => {
    expect(await runCommand("sh", ["-c", "echo '  hi  '"], 10)).toBe("hi");
    let error: unknown;
    try {
      await runCommand("sh", ["-c", "echo out; echo err >&2; exit 3"], 10);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UpdateError);
    expect((error as UpdateError).message).toBe("`sh -c echo out; echo err >&2; exit 3` failed: out; err; exit status: 3");
    try {
      await runCommand("sh", ["-c", "kill -KILL $$"], 10);
      error = undefined;
    } catch (caught) {
      error = caught;
    }
    expect((error as UpdateError).message).toBe("`sh -c kill -KILL $$` failed: signal: 9 (SIGKILL)");
    try {
      await runCommand("sleep", ["5"], 1);
      error = undefined;
    } catch (caught) {
      error = caught;
    }
    expect((error as UpdateError).message).toBe("`sleep 5` failed: exit status: 124");
  });

  // Rust blocked one runtime worker while the command ran; the daemon kept answering. Here the event loop must too.
  test("the event loop keeps running while a command runs", async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 50);
    const started = performance.now();
    let output: string;
    let ticksWhenDone: number;
    try {
      const pending = runCommand("sh", ["-c", "sleep 1; echo slept"], 10);
      // the call hands back a promise before the child is done (a blocking spawn returns only after 1 s)
      expect(performance.now() - started).toBeLessThan(900);
      output = await pending;
      ticksWhenDone = ticks;
    } finally {
      clearInterval(timer);
    }
    expect(output).toBe("slept");
    expect(performance.now() - started).toBeGreaterThanOrEqual(1000);
    // about 20 ticks of 50 ms fit in the second the child slept; a blocked loop gets at most 1. The bound leaves room
    // for a loaded machine.
    expect(ticksWhenDone).toBeGreaterThanOrEqual(5);
  });

  // `timeout` sends TERM after the limit and KILL 10 s later to a command that ignores TERM; that kills `timeout`
  // itself too, so the status Rust printed is the signal.
  test("a command that ignores the stop is killed 10 s later", async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 100);
    const started = performance.now();
    let error: unknown;
    try {
      await runCommand("sh", ["-c", "trap '' TERM; echo waiting; sleep 30"], 1);
    } catch (caught) {
      error = caught;
    } finally {
      clearInterval(timer);
    }
    const took = performance.now() - started;
    expect(error).toBeInstanceOf(UpdateError);
    expect((error as UpdateError).variant.kind).toBe("Command");
    expect((error as UpdateError).message).toBe(
      "`sh -c trap '' TERM; echo waiting; sleep 30` failed: waiting; signal: 9 (SIGKILL)",
    );
    expect(took).toBeGreaterThanOrEqual(10_500);
    expect(took).toBeLessThan(20_000);
    // about 100 ticks fit in those 10 s; a blocked loop gets at most 1 (room for a loaded machine)
    expect(ticks).toBeGreaterThanOrEqual(20);
  }, 30_000);

  test("a unit is busy unless systemd says it is inactive or failed, or when systemd cannot be asked", async () => {
    const bin = mkdtempSync(join(tmpdir(), "omz-systemctl-"));
    const fake = join(bin, "systemctl");
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      const states: [string, boolean][] = [
        ["active", true],
        ["activating", true],
        ["deactivating", true],
        ["inactive", false],
        ["failed", false],
      ];
      for (const [state, busy] of states) {
        writeFileSync(fake, `#!/bin/sh\n[ "$*" = "show omegastar-zero-update.service --property=ActiveState --value" ] && echo ${state}\n`);
        chmodSync(fake, 0o755);
        expect([state, await unitBusy("omegastar-zero-update.service")]).toEqual([state, busy]);
      }
      writeFileSync(fake, "#!/bin/sh\nexit 1\n");
      expect(await unitBusy("omegastar-zero-update.service")).toBe(true);
    } finally {
      process.env["PATH"] = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("listening socket store", () => {
  // A server that died between writing the drop-in and reloading systemd left it on disk but unloaded.
  test("systemd reloads when the drop-in is new or not loaded, and the store is used only once it is", async () => {
    const bin = mkdtempSync(join(tmpdir(), "omz-systemctl-"));
    const fake = join(bin, "systemctl");
    const calls = join(bin, "calls");
    const before = join(bin, "before");
    const after = join(bin, "after");
    const loaded = "NeedDaemonReload=no\nFileDescriptorStoreMax=64\nNotifyAccess=all\n";
    const stale = "NeedDaemonReload=yes\nFileDescriptorStoreMax=0\nNotifyAccess=none\n";
    const shadowed = "NeedDaemonReload=no\nFileDescriptorStoreMax=0\nNotifyAccess=all\n";
    // systemd shows `before` until a daemon-reload, then `after`.
    writeFileSync(
      fake,
      `#!/bin/sh\necho "$*" >> ${calls}\n` +
        `[ "$1" = daemon-reload ] && { cp ${after} ${before}; exit 0; }\n` +
        `[ "$*" = "show omegastar-zero.service --property=NeedDaemonReload --property=FileDescriptorStoreMax --property=NotifyAccess" ] && exec cat ${before}\n` +
        "exit 1\n",
    );
    chmodSync(fake, 0o755);
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    const run = async (shown: string, reloaded: string, written: boolean): Promise<[string, number]> => {
      writeFileSync(before, shown);
      writeFileSync(after, reloaded);
      writeFileSync(calls, "");
      const store = await loadListenStore("omegastar-zero.service", written);
      const reloads = readFileSync(calls, "utf8").split("\n").filter((line) => line === "daemon-reload").length;
      return [store, reloads];
    };
    try {
      expect(await run(loaded, loaded, false)).toEqual(["loaded", 0]);
      expect(await run(stale, loaded, false)).toEqual(["reloaded", 1]);
      expect(await run(loaded, loaded, true)).toEqual(["reloaded", 1]);
      expect(await run(stale, stale, false)).toEqual(["unloaded", 1]);
      expect(await run(shadowed, shadowed, false)).toEqual(["unloaded", 1]);
      writeFileSync(fake, "#!/bin/sh\nexit 1\n");
      expect(loadListenStore("omegastar-zero.service", false)).rejects.toBeInstanceOf(UpdateError);
    } finally {
      process.env["PATH"] = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("the drop-in keeps the sockets across restarts and drops them before a release that does not take them", () => {
    const text = listenDropInFile("/usr/local/lib/omegastar-zero/current/omzero");
    expect(listenDropIn("omegastar-zero.service")).toBe(
      "/etc/systemd/system/omegastar-zero.service.d/50-listen-store.conf",
    );
    expect(text).toContain("[Service]\nFileDescriptorStoreMax=64\nFileDescriptorStorePreserve=restart\nNotifyAccess=all\n");
    expect(text).toContain(
      "ExecStartPre=+/bin/sh -c 'test -e /usr/local/lib/omegastar-zero/current/omz-listen-store || " +
        "systemd-notify FDSTOREREMOVE=1 FDNAME=omz-listen || true'\n",
    );
  });

  test("the drop-in's check is one stat of the mark file, which a release writes once into its own directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-mark-"));
    try {
      expect([markListenStore(dir), markListenStore(dir)]).toEqual([true, false]);
      expect(readFileSync(join(dir, LISTEN_STORE_FILE), "utf8")).toBe(`${LISTEN_STORE_MARK}\n`);
      // The drop-in's own command, run by a shell: kept with the mark, dropped without it.
      const bare = join(dir, "v025");
      mkdirSync(bare);
      expect([check(dir), check(bare)]).toEqual(["keep", "drop"]);
      // Only an `omzero` inside the layout's directories is marked, found through links as `current` is.
      const versions = join(dir, "versions");
      const release = join(versions, "0.3.0-1a2b3c4d");
      mkdirSync(release, { recursive: true });
      writeFileSync(join(release, "omzero"), "");
      symlinkSync(release, join(dir, "current"));
      writeFileSync(join(bare, "omzero"), "");
      expect([
        ownReleaseDir([versions], join(dir, "current", "omzero")),
        ownReleaseDir([versions], join(bare, "omzero")),
        ownReleaseDir([join(dir, "missing")], join(release, "omzero")),
        ownReleaseDir([dir], process.execPath),
      ]).toEqual([release, undefined, undefined, undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
