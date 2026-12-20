import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync as closeFd, existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net, { connect } from "node:net";

import { Config } from "../../core/index.ts";
import { internalAddrs } from "../../modules/services/install.ts";

import {
  adopted,
  BUDGET_MS,
  configPath,
  copyFd,
  type Host,
  internalListeners,
  keepOldListeners,
  type Listener,
  listenersOf,
  listeningPorts,
  sockaddr,
  twinListener,
  watchScript,
} from "./handover.ts";

const SERVER = 4242;
const UNIT = "omegastar-zero.service";
const OLD = "/usr/local/lib/omegastar-zero/versions/0.2.5-1a2b3c4d/omzero";
/// What the check marks: its own release, when inside the old server's versions or staging directory.
const MARK = "mark /usr/local/lib/omegastar-zero/versions /usr/local/lib/omegastar-zero/staging";

/// A machine where this process is v0.2.5's check of a new release, recording what the handover did.
function machine(change: Partial<Host> = {}): { host: Host; did: string[] } {
  const did: string[] = [];
  let stored = 0;
  let next = 100;
  const host: Host = {
    twin: (copy) => {
      did.push(`twin ${copy}`);
      next += 1;
      return Promise.resolve(next);
    },
    watch: (unit, pid) => {
      did.push(`watch ${unit} ${pid}`);
    },
    markOwn: (within) => {
      did.push(`mark ${within.join(" ")}`);
    },
    root: () => true,
    parent: () => SERVER,
    unit: () => UNIT,
    mainPid: () => {
      did.push("ask systemd");
      return Promise.resolve(SERVER);
    },
    stored: () => Promise.resolve(stored),
    exe: () => OLD,
    listeners: () => [
      { fd: 9, port: 7443, everywhere: true, address: [0, 0, 0, 0] },
      { fd: 11, port: 7446, everywhere: true, address: [0, 0, 0, 0] },
      { fd: 12, port: 7444, everywhere: false, address: [127, 0, 0, 1] },
    ],
    listenAt: () => ({ ip: "0.0.0.0", port: 7443 }),
    keepStore: (unit, bin) => {
      did.push(`drop-in ${unit} ${bin}`);
      return Promise.resolve(true);
    },
    copy: (pid, fd) => {
      did.push(`copy ${pid}:${fd}`);
      next += 1;
      return Promise.resolve(next);
    },
    store: (fds) => {
      did.push(`store ${fds.join(",")}`);
      stored += fds.length;
      return Promise.resolve();
    },
    close: (fd) => {
      did.push(`close ${fd}`);
    },
    ...change,
  };
  return { host, did };
}

describe("the first switch from a release that binds its own ports", () => {
  test("a mark that cannot be written leaves the handover going", async () => {
    const { host, did } = machine({
      markOwn: () => {
        throw new Error("read-only");
      },
    });
    await keepOldListeners(host);
    expect(did.filter((one) => one.startsWith("store"))).toEqual(["store 102,104"]);
  });

  test("each HTTPS listener gets a twin that takes new connections; the twins go to the store, watched", async () => {
    const { host, did } = machine();
    const said = await keepOldListeners(host);
    expect(did).toEqual([
      MARK,
      "ask systemd",
      `drop-in ${UNIT} /usr/local/lib/omegastar-zero/current/omzero`,
      "copy 4242:9",
      "twin 101",
      "close 101",
      "copy 4242:11",
      "twin 103",
      "close 103",
      `watch ${UNIT} 4242`,
      "store 102,104",
      "close 102",
      "close 104",
    ]);
    expect(said).toContain("7443, 7446");
  });

  test("without a twin the old server's socket itself is stored, and nothing is watched", async () => {
    const { host, did } = machine({ twin: () => Promise.reject(new Error("bind failed")) });
    await keepOldListeners(host);
    expect(did.filter((one) => /^(store|watch|close)/.test(one))).toEqual(["store 101,102", "close 101", "close 102"]);
  });

  test("an install from before versioned directories gets the installer's current release in the drop-in", async () => {
    const { host, did } = machine({ exe: () => "/usr/local/bin/omzero" });
    await keepOldListeners(host);
    expect(did[2]).toBe(`drop-in ${UNIT} /usr/local/lib/omegastar-zero/current/omzero`);
  });

  test("nothing happens unless this is the server's own check, as root, of a server that stores nothing", async () => {
    // Not the server's own check: not even the mark, so `sudo omzero version` from a shell writes nothing.
    for (const change of [
      { root: () => false },
      { unit: () => undefined },
      { parent: () => 1 },
      // A root shell running the check makes no systemd round trip at all.
      { exe: () => "/usr/bin/bash" },
      { exe: () => undefined },
    ] satisfies Partial<Host>[]) {
      const { host, did } = machine(change);
      expect([Object.keys(change).join(), await keepOldListeners(host), did]).toEqual([Object.keys(change).join(), undefined, []]);
    }
    for (const change of [
      { mainPid: () => Promise.resolve(SERVER + 1) },
      { stored: () => Promise.resolve(2) },
      { listeners: () => [{ fd: 12, port: 7444, everywhere: false, address: [127, 0, 0, 1] }] },
    ] satisfies Partial<Host>[]) {
      const { host, did } = machine(change);
      expect([Object.keys(change).join(), await keepOldListeners(host), did.filter((one) => one !== "ask systemd")]).toEqual([
        Object.keys(change).join(),
        undefined,
        [MARK],
      ]);
    }
  });

  test("a drop-in systemd did not load stores nothing", async () => {
    const { host, did } = machine({ keepStore: () => Promise.resolve(false) });
    expect(await keepOldListeners(host)).toContain("did not load");
    expect(did).toEqual([MARK, "ask systemd"]);
  });

  test("a hand-over that hangs gives up within its budget, well inside the old server's 30 s", async () => {
    expect(BUDGET_MS).toBeLessThanOrEqual(10_000);
    const { host } = machine({ keepStore: () => new Promise<boolean>(() => undefined) });
    const started = Date.now();
    const said = await keepOldListeners(host, 300);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(said).toContain("gave up");
  });

  test("a failed hand-over is reported, closes its copies and never throws", async () => {
    const { host, did } = machine({ store: () => Promise.reject(new Error("systemd-notify exited 1")) });
    const said = await keepOldListeners(host);
    expect(said).toContain("systemd-notify exited 1");
    expect(did.filter((one) => one.startsWith("close"))).toEqual(["close 101", "close 103", "close 102", "close 104"]);
    const short = machine({ store: () => Promise.resolve() });
    expect(await keepOldListeners(short.host)).toBe("systemd holds 0 of 2 listening sockets");
  });

  test("the internal listeners are adopted on exactly their addresses; other plain listeners are not", () => {
    const all: Listener[] = [
      { fd: 3, port: 7443, everywhere: true, address: [0, 0, 0, 0] },
      { fd: 4, port: 7480, everywhere: false, address: [127, 0, 0, 1] },
      { fd: 5, port: 7480, everywhere: false, address: [10, 42, 0, 1] },
      { fd: 6, port: 7444, everywhere: false, address: [127, 0, 0, 1] },
      { fd: 7, port: 7445, everywhere: false, address: [10, 42, 0, 1] },
      { fd: 8, port: 7480, everywhere: false, address: [10, 0, 0, 9] },
    ];
    const plain = [
      { ip: "127.0.0.1", port: 7480 },
      { ip: "10.42.0.1", port: 7480 },
    ];
    expect(adopted(all, { ip: "0.0.0.0", port: 7443, plain }).map((one) => one.fd)).toEqual([3, 4, 5]);
  });

  test("only HTTPS listeners on every address are adopted: the configured port, 443 and the service host ports", () => {
    const any = [0, 0, 0, 0];
    const all: Listener[] = [
      { fd: 3, port: 8443, everywhere: true, address: any },
      { fd: 4, port: 443, everywhere: true, address: any },
      { fd: 5, port: 7446, everywhere: true, address: any },
      { fd: 6, port: 7499, everywhere: true, address: any },
      { fd: 7, port: 7500, everywhere: true, address: any },
      { fd: 8, port: 7443, everywhere: true, address: any },
      { fd: 9, port: 8443, everywhere: false, address: [127, 0, 0, 1] },
      { fd: 10, port: 7445, everywhere: true, address: any },
      { fd: 11, port: 443, everywhere: false, address: [10, 0, 0, 5] },
    ];
    expect(adopted(all, { ip: "0.0.0.0", port: 8443 }).map((one) => one.fd)).toEqual([3, 4, 5, 6]);
    // A server configured on one address: that listener is the one the new server takes.
    const one: Listener[] = [
      { fd: 3, port: 7443, everywhere: false, address: [10, 0, 0, 5] },
      { fd: 4, port: 7443, everywhere: false, address: [127, 0, 0, 1] },
    ];
    expect(adopted(one, { ip: "10.0.0.5", port: 7443 }).map((listener) => listener.fd)).toEqual([3]);
  });

  test("listening sockets are read from the kernel's tables, with their address", () => {
    const tcp =
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
      "   0: 00000000:1D13 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 111 1\n" +
      "   1: 0100007F:1D14 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 222 1\n" +
      "   2: 0100007F:1D13 0100007F:9C40 01 00000000:00000000 00:00000000 00000000     0        0 333 1\n";
    const tcp6 =
      "  sl  local_address                         remote_address                        st\n" +
      "   0: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 444 1\n";
    expect([...listeningPorts([tcp, tcp6])]).toEqual([
      ["111", { port: 7443, everywhere: true, address: [0, 0, 0, 0] }],
      ["222", { port: 7444, everywhere: false, address: [127, 0, 0, 1] }],
      ["444", { port: 443, everywhere: true, address: Array.from({ length: 16 }, () => 0) }],
    ]);
  });

  test("the configuration comes from the server's command line", () => {
    expect(configPath(["/x/omzero", "serve", "--config", "/etc/a.toml"])).toBe("/etc/a.toml");
    expect(configPath(["/x/omzero", "serve", "--config=/etc/b.toml"])).toBe("/etc/b.toml");
    expect(configPath(["/x/omzero", "serve"])).toBe("/etc/omegastar-zero/server.toml");
  });
});

describe.skipIf(process.platform !== "linux")("a copied listening socket", () => {
  test("keeps the port listening after the process that bound it exits", async () => {
    const child = Bun.spawn(
      [process.execPath, "-e", "const s = Bun.listen({ hostname: '0.0.0.0', port: 0, socket: { data() {} } }); console.log(s.port); setInterval(() => {}, 1000)"],
      { stdout: "pipe", stderr: "ignore" },
    );
    const reader = child.stdout.getReader();
    const first = await reader.read();
    const port = Number(new TextDecoder().decode(first.value).trim());
    const found = listenersOf(child.pid).filter((one) => one.port === port);
    expect(found.map((one) => one.everywhere)).toEqual([true]);
    const fd = found[0]?.fd ?? -1;
    const copy = await copyFd(child.pid, fd);
    expect(readlinkSync(`/proc/self/fd/${copy}`)).toBe(readlinkSync(`/proc/${child.pid}/fd/${fd}`));
    child.kill();
    await child.exited;
    // The kernel still completes the handshake: the connection waits in the queue for the next server.
    const reached = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    expect(reached).toBe(true);
    const { closeSync } = await import("node:fs");
    closeSync(copy);
    const refused = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolve(false);
      });
      socket.on("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });
});

/// A plain listening socket on the loopback without SO_REUSEPORT, as v0.2.5 binds its ports: Node's server here.
function answering(text: string, options: net.ListenOptions | { fd: number }): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end(text));
    server.once("error", reject);
    server.listen(options as net.ListenOptions, () => resolve(server));
  });
}

/// What a new connection to `port` reads before the server ends it.
function ask(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let got = "";
    socket.on("data", (chunk) => (got += String(chunk)));
    socket.on("end", () => resolve(got));
    socket.on("error", reject);
  });
}

describe("the twin of a listening socket", () => {
  test("takes every new connection while the old socket still listens, and all of them once it closes", async () => {
    const old = await answering("old", { host: "127.0.0.1", port: 0 });
    const port = (old.address() as net.AddressInfo).port;
    const oldFd = listenersOf(process.pid).find((one) => one.port === port)?.fd ?? -1;
    expect(oldFd).toBeGreaterThan(2);
    // A connection the old server holds, and remains of closed ones (TIME_WAIT), share the port as under load.
    expect(await Promise.all(Array.from({ length: 3 }, () => ask(port)))).toEqual(["old", "old", "old"]);
    const held = net.connect(port, "127.0.0.1");
    await new Promise((resolve) => held.once("connect", resolve));
    const copy = await copyFd(process.pid, oldFd);
    const fd = await twinListener(copy, { fd: oldFd, port, everywhere: false, address: [127, 0, 0, 1] });
    held.destroy();
    closeFd(copy);
    const twin = await answering("twin", { fd });
    try {
      const before = await Promise.all(Array.from({ length: 20 }, () => ask(port)));
      expect(new Set(before)).toEqual(new Set(["twin"]));
      await new Promise<void>((resolve) => old.close(() => resolve()));
      const after = await Promise.all(Array.from({ length: 5 }, () => ask(port)));
      expect(new Set(after)).toEqual(new Set(["twin"]));
    } finally {
      twin.close();
      if (old.listening) old.close();
    }
  });

  test("the socket address is the kernel's sockaddr_in or sockaddr_in6", () => {
    expect([...sockaddr([127, 0, 0, 1], 7443)]).toEqual([2, 0, 0x1d, 0x13, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    const six = sockaddr(Array.from({ length: 16 }, (_, i) => (i === 15 ? 1 : 0)), 443);
    expect([six.length, six[0], six[2], six[3], six[23]]).toEqual([28, 10, 0x01, 0xbb, 1]);
  });

  test("the internal listeners are the ones the services module serves", () => {
    for (const daemon of [undefined, "127.0.0.1", "10.42.0.1"]) {
      const config = new Config();
      config.runtime.daemonAddress = daemon;
      expect(internalListeners(config)).toEqual(internalAddrs(config).map((one) => ({ ip: one.ip, port: one.port })));
    }
  });
});

/// Runs the watch with stand-ins. Each of `polls` is the unit at one look, `state job pid` (`-`: no job).
/// The MainPID and Job answers follow the last ActiveState answer.
function watched(polls: string[]): string[] {
  const bin = mkdtempSync(join(tmpdir(), "omz-watch-"));
  try {
    writeFileSync(join(bin, "polls"), `${polls.join("\n")}\n`);
    writeFileSync(join(bin, "now"), `${polls[0] ?? ""}\n`);
    const field = (n: number): string => `cut -d' ' -f${n} '${bin}/now'`;
    writeFileSync(
      join(bin, "systemctl"),
      "#!/bin/sh\n" +
        `case "$*" in\n` +
        `*ActiveState*) if [ -s '${bin}/polls' ]; then head -n 1 '${bin}/polls' > '${bin}/now'; sed -i 1d '${bin}/polls'; fi; ${field(1)} ;;\n` +
        `*Job*) j=$(${field(2)}); [ "$j" = - ] || echo "$j" ;;\n` +
        `*MainPID*) ${field(3)} ;;\n` +
        "esac\n",
    );
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\n");
    writeFileSync(join(bin, "systemd-notify"), `#!/bin/sh\necho "$*" >> '${bin}/told'\n`);
    for (const name of ["systemctl", "sleep", "systemd-notify"]) chmodSync(join(bin, name), 0o755);
    Bun.spawnSync(["sh", "-c", watchScript("omegastar-zero.service", 4242)], { env: { PATH: `${bin}:/usr/bin:/bin` } });
    return existsSync(join(bin, "told")) ? readFileSync(join(bin, "told"), "utf8").trim().split("\n") : [];
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("the watch after the check", () => {
  test("drops the twins only when the old server still runs the unit, active and with no job", () => {
    const DROP = ["FDSTOREREMOVE=1 FDNAME=omz-listen"];
    expect(watched(["active - 4242"])).toEqual(DROP);
    expect(watched(["active - 5151"])).toEqual([]);
    // A restart under way: the old server drains 10 s and more past the 15 s, then the new one runs the unit.
    const draining = Array.from({ length: 12 }, () => "deactivating 77 4242");
    expect(watched([...draining, "activating 77 5151", "active - 5151"])).toEqual([]);
    // A job queued for the unit, before the stop begins.
    expect(watched(["active 77 4242", "active 77 4242", "deactivating 77 4242", "activating 77 0"])).toEqual([]);
    // A job that ends with the old server still in place: the switch did not happen.
    expect(watched(["active 77 4242", "active - 4242"])).toEqual(DROP);
  });
});
