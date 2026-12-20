//! The first update from a release that binds its own ports keeps those ports listening (v0.2.5 is such a release).
//!
//! Before it switches and restarts, such a release runs `<new>/omzero version` to check the build it downloaded.
//! The server runs that check as root, inside its own unit.
//! The new release uses that call to copy the server's listening sockets into systemd's file descriptor store.
//!
//! Each of those sockets gets a twin on the same address and port (`SO_REUSEPORT`).
//! From then on the kernel hands every new connection to the twin.
//! So the old server accepts nothing new before it stops, and it cuts no connection it accepted when it exits.
//! The twins go to the store and wait there with their queues.
//!
//! When the restart stops the old server, it closes its own sockets.
//! The new server takes the twins from the store, as on every later restart.
//! Sometimes the switch does not happen.
//! If the old server still runs the unit 15 s after the check, the twins leave the store.
//! The old server then takes the new connections again.
//!
//! Other callers of `omzero version` change nothing.
//! These are a person, a client machine, and a server that stores its sockets itself.

import { closeSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import ipaddr from "ipaddr.js";

import { Config, DEFAULT_PATH } from "../../core/index.ts";
import { Layout } from "./layout.ts";
import {
  LISTEN_FDNAME,
  loadListenStore,
  markListenStore,
  ownReleaseDir,
  ownUnit,
  runCommand,
  writeListenDropIn,
} from "./systemd.ts";
import { BINARY } from "./unpack.ts";

/// A listening TCP socket of the old server: its fd in that process, its port and the address it listens on.
/// `everywhere` says that address is `0.0.0.0` or `::`.
export interface Listener {
  fd: number;
  port: number;
  everywhere: boolean;
  /// The address as bytes (4 or 16), for a match with the configured one.
  address: readonly number[];
}

/// The address and port the server serves HTTPS on, from its configuration, and its plain internal listeners.
export interface ListenAt {
  ip: string;
  port: number;
  /// The internal listeners for service modules and engines, which the new server also takes from the store.
  plain?: readonly { ip: string; port: number }[];
}

/// The dedicated ports of service hosts.
const SERVICE_PORTS = { first: 7446, last: 7499 };

/// The listeners the new server takes from the store: the configured port, 443 for the domain, and the service host
/// ports, each on every address. The configured port counts on the configured address too.
/// The internal listeners count on exactly their addresses, the loopback and the K3s node address.
/// The new server takes each of these by address and port. Other plain listeners, such as the push bouncer, bind
/// afresh, so a stored copy would keep their port taken.
export function adopted(listeners: readonly Listener[], listen: ListenAt): Listener[] {
  const configured = bytesOf(listen.ip);
  const plain = (listen.plain ?? []).map((one) => ({ port: one.port, address: bytesOf(one.ip) }));
  return listeners.filter((one) => {
    if (one.port === listen.port) return one.everywhere || sameBytes(one.address, configured);
    if (plain.some((at) => at.port === one.port && sameBytes(one.address, at.address))) return true;
    return one.everywhere && (one.port === 443 || (one.port >= SERVICE_PORTS.first && one.port <= SERVICE_PORTS.last));
  });
}

/// Where the server serves its internal listeners for `config`.
/// That is the loopback, and the K3s node address when it has one that is not a loopback.
/// The same as `services.internalAddrs`, which this fast path does not load.
export function internalListeners(config: Config): { ip: string; port: number }[] {
  const port = config.services.internalPort;
  const daemon = config.runtime.daemonAddress;
  const loopback = daemon === undefined || (daemon.includes(":") ? daemon === "::1" : daemon.split(".")[0] === "127");
  return loopback ? [{ ip: "127.0.0.1", port }] : [{ ip: "127.0.0.1", port }, { ip: daemon, port }];
}

/// The bytes of an IP address, or none when it does not parse.
function bytesOf(ip: string): number[] {
  try {
    return ipaddr.parse(ip).toByteArray();
  } catch {
    return [];
  }
}

function sameBytes(a: readonly number[], b: readonly number[]): boolean {
  return a.length > 0 && a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/// What the handover reads from and does to the machine, so the tests can stand in for it.
export interface Host {
  /// Whether this process runs as root.
  root(): boolean;
  /// Marks this process's own release directory as one that takes its sockets from the store, when it lies inside
  /// one of `within`.
  markOwn(within: readonly string[]): void;
  /// The process that ran this one.
  parent(): number;
  /// The service unit this process runs in, from its cgroup.
  unit(): string | undefined;
  /// The unit's main process, or 0 when it has none; `seconds` bounds every systemd call here and below.
  mainPid(unit: string, seconds: number): Promise<number>;
  /// How many fds the unit's file descriptor store holds.
  stored(unit: string, seconds: number): Promise<number>;
  /// The executable of process `pid`.
  exe(pid: number): string | undefined;
  /// The listening TCP sockets of process `pid`.
  listeners(pid: number): Listener[];
  /// Where the server `pid` serves HTTPS, from the configuration it was started with.
  listenAt(pid: number): ListenAt;
  /// Writes the unit's drop-in that keeps its sockets in the store, then makes systemd load it.
  /// Answers whether systemd has it loaded.
  keepStore(unit: string, bin: string, seconds: number): Promise<boolean>;
  /// A copy, in this process, of fd `fd` of process `pid`.
  copy(pid: number, fd: number): Promise<number>;
  /// A twin of the listening socket `copy` (the old server's, `at`) that takes every new connection from now on.
  twin(copy: number, at: Listener): Promise<number>;
  /// Drops the twins from the store when `pid` still runs the unit after the switch should have happened.
  watch(unit: string, pid: number): void;
  /// Hands `fds` to the unit's file descriptor store.
  store(fds: number[], seconds: number): Promise<void>;
  close(fd: number): void;
}

/// What the handover did, in a line for standard error; `undefined` when it had nothing to do.
export type Outcome = string | undefined;

/// How long the handover may take in all.
/// The old server gives the whole check 30 s, and fails the update when it takes longer.
export const BUDGET_MS = 8000;

/// Copies the running server's listening sockets into its unit's store.
/// It does so only when this process is that server's check of a new release.
/// It never throws and never takes longer than `budgetMs`.
/// After a failure, the switch refuses connections for a moment, as it did before.
export async function keepOldListeners(host: Host = SYSTEM, budgetMs = BUDGET_MS): Promise<Outcome> {
  const deadline = Date.now() + budgetMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve(`gave up keeping the listening sockets after ${budgetMs / 1000} s`), budgetMs);
  });
  try {
    return await Promise.race([handOver(host, deadline), late]);
  } catch (error) {
    return `could not keep the listening sockets for the restart: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    clearTimeout(timer);
  }
}

async function handOver(host: Host, deadline: number): Promise<Outcome> {
  // Whole seconds left for one systemd call, at least one.
  const left = (): number => Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
  if (!host.root()) return undefined;
  const unit = host.unit();
  if (unit === undefined) return undefined;
  const parent = host.parent();
  if (parent <= 1) return undefined;
  // Only a server runs this check; a root shell running `omzero version` stops here, before any systemd call.
  const exe = host.exe(parent);
  if (exe === undefined || basename(exe) !== BINARY) return undefined;
  // The drop-in keeps the stored sockets only for a release with the mark, so this release marks its own directory
  // before the switch. That holds for every update to it, also one from a server that stores its sockets itself.
  // Only a release inside the server's layout is marked. That layout's `current` is the release the old server
  // switches to; an install from before versioned directories gets the installer's layout on that switch.
  const layout = Layout.ofExe(exe) ?? Layout.standard();
  try {
    host.markOwn([layout.versions(), layout.staging()]);
  } catch {
    // Without the mark the release binds its ports itself after the switch, as one from before the store did.
  }
  if ((await host.mainPid(unit, left())) !== parent) return undefined;
  // A server that stores its sockets itself has them there already.
  if ((await host.stored(unit, left())) > 0) return undefined;
  const listeners = adopted(host.listeners(parent), host.listenAt(parent));
  if (listeners.length === 0) return undefined;
  if (!(await host.keepStore(unit, join(layout.current(), BINARY), left()))) {
    return "systemd did not load the drop-in that keeps the listening sockets";
  }
  const kept: number[] = [];
  const missed: string[] = [];
  let twins = 0;
  try {
    for (const listener of listeners) {
      const copy = await host.copy(parent, listener.fd);
      try {
        kept.push(await host.twin(copy, listener));
        host.close(copy);
        twins += 1;
      } catch (error) {
        // Without a twin the old server's own socket is kept: it still accepts until it stops.
        kept.push(copy);
        missed.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (twins > 0) host.watch(unit, parent);
    await host.store(kept, left());
  } finally {
    for (const fd of kept) host.close(fd);
  }
  const held = await host.stored(unit, left());
  if (held < kept.length) return `systemd holds ${held} of ${kept.length} listening sockets`;
  const ports = listeners.map((one) => one.port).join(", ");
  const why = missed.length > 0 ? `; no twin: ${missed.join("; ")}` : "";
  return `systemd keeps the listening sockets (ports ${ports}; ${twins} take new connections now${why}) while ${unit} restarts`;
}

/// A listening socket's local address and port, as the kernel's tables give them.
export type Local = Omit<Listener, "fd">;

/// The local address of every listening TCP socket, by inode (`/proc/net/tcp` and `tcp6`, state 0A).
export function listeningPorts(tables: readonly string[]): Map<string, Local> {
  const ports = new Map<string, Local>();
  for (const text of tables) {
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== "0A") continue;
      const [address = "", hex = ""] = (cols[1] ?? "").split(":");
      const port = Number.parseInt(hex, 16);
      if (!Number.isInteger(port)) continue;
      ports.set(cols[9] ?? "", { port, everywhere: /^0+$/.test(address), address: addressBytes(address) });
    }
  }
  return ports;
}

/// The bytes of an address in the kernel's tables: 32-bit words in host order (little-endian here), 1 or 4 of them.
function addressBytes(hex: string): number[] {
  const bytes: number[] = [];
  for (let word = 0; word + 8 <= hex.length; word += 8) {
    for (let at = 6; at >= 0; at -= 2) bytes.push(Number.parseInt(hex.slice(word + at, word + at + 2), 16));
  }
  return bytes;
}

/// The configuration path in a server's command line (`serve --config <path>`), or the default one.
export function configPath(argv: readonly string[]): string {
  const at = argv.indexOf("--config");
  const given = at >= 0 ? argv[at + 1] : argv.find((one) => one.startsWith("--config="))?.slice("--config=".length);
  return given ?? DEFAULT_PATH;
}

/// The listening TCP sockets among the fds of process `pid`.
export function listenersOf(pid: number): Listener[] {
  const tables: string[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      tables.push(readFileSync(file, "utf8"));
    } catch {
      // No IPv6 on this machine.
    }
  }
  const ports = listeningPorts(tables);
  const found: Listener[] = [];
  for (const entry of readdirSync(`/proc/${pid}/fd`)) {
    const fd = Number(entry);
    let link: string;
    try {
      link = readlinkSync(`/proc/${pid}/fd/${entry}`);
    } catch {
      continue;
    }
    const local = ports.get(/^socket:\[(\d+)\]$/.exec(link)?.[1] ?? "");
    if (local !== undefined && Number.isInteger(fd)) found.push({ fd, ...local });
  }
  return found.toSorted((a, b) => a.fd - b.fd);
}

/// Linux system call numbers; the same on every architecture since they were added (5.3 and 5.6).
const PIDFD_OPEN = 434n;
const PIDFD_GETFD = 438n;

/// libc's `syscall`, loaded on first use.
// KEEP(H1: pidfd_getfd has no Node or Bun API and every npm package for it is a native addon; bun:ffi is Bun's own)
let syscall: ((n: bigint, a: bigint, b: bigint, c: bigint) => bigint) | undefined;

async function loadSyscall(): Promise<(n: bigint, a: bigint, b: bigint, c: bigint) => bigint> {
  if (syscall !== undefined) return syscall;
  const { dlopen, FFIType } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", {
    syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
  });
  const call = (n: bigint, a: bigint, b: bigint, c: bigint): bigint => BigInt(libc.symbols.syscall(n, a, b, c));
  syscall = call;
  return call;
}

/// A copy of fd `fd` of process `pid` (`pidfd_open` + `pidfd_getfd`); needs root for a process that is not a child.
export async function copyFd(pid: number, fd: number): Promise<number> {
  const call = await loadSyscall();
  const pidfd = Number(call(PIDFD_OPEN, BigInt(pid), 0n, 0n));
  if (pidfd < 0) throw new Error(`pidfd_open(${pid}) failed`);
  try {
    const copy = Number(call(PIDFD_GETFD, BigInt(pidfd), BigInt(fd), 0n));
    if (copy < 0) throw new Error(`pidfd_getfd(${pid}, ${fd}) failed`);
    return copy;
  } finally {
    closeSync(pidfd);
  }
}

/// How long after the handover the old server may still run the unit before its twins are dropped.
/// The old server switches a second or two after its check.
export const WATCH_S = 15;

/// The watch's shell script. After [`WATCH_S`] it looks once a second, for up to a minute.
/// It ends as soon as another process runs the unit: the switch happened.
/// It drops the twins only when the old server `pid` still runs the unit, active and with no job queued.
/// So a restart under way, with the old server's drain of up to 10 s, never loses them.
/// The unit's `KillMode=process` leaves the watch running through a restart.
export function watchScript(unit: string, pid: number): string {
  const value = (name: string): string => `systemctl show ${unit} --property=${name} --value`;
  return [
    `main() { ${value("MainPID")}; }`,
    `settled() { [ "$(${value("ActiveState")})" = active ] && [ -z "$(${value("Job")})" ]; }`,
    `sleep ${WATCH_S}; i=0`,
    `while [ $i -lt 60 ]; do [ "$(main)" = ${pid} ] || exit 0; settled && break; sleep 1; i=$((i+1)); done`,
    `[ "$(main)" = ${pid} ] && settled && systemd-notify FDSTOREREMOVE=1 FDNAME=${LISTEN_FDNAME}`,
  ].join("\n");
}

/// Socket constants, the same on x86_64 and aarch64 Linux.
const SOCK = {
  AF_INET: 2,
  AF_INET6: 10,
  SOCK_STREAM_CLOEXEC: 1 | 0o2000000,
  SOL_SOCKET: 1,
  SO_REUSEADDR: 2,
  SO_REUSEPORT: 15,
  SO_ATTACH_REUSEPORT_CBPF: 51,
  IPPROTO_IPV6: 41,
  IPV6_V6ONLY: 26,
  BACKLOG: 4096,
};

type Bytes = Int32Array | Uint32Array | Uint8Array | BigUint64Array;

interface SocketCalls {
  /// The calling thread's `errno`.
  errno(): number;
  socket(domain: number, type: number, protocol: number): number;
  setsockopt(fd: number, level: number, name: number, value: Bytes, length: number): number;
  getsockopt(fd: number, level: number, name: number, value: Bytes, length: Bytes): number;
  bind(fd: number, addr: Bytes, length: number): number;
  listen(fd: number, backlog: number): number;
}

let socketCalls: SocketCalls | undefined;

// KEEP(H1: SO_REUSEPORT on an existing socket and a reuseport BPF program have no Node or Bun API; bun:ffi is Bun's own)
async function loadSocketCalls(): Promise<SocketCalls> {
  if (socketCalls !== undefined) return socketCalls;
  const { dlopen, FFIType, ptr, read } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", {
    __errno_location: { args: [], returns: FFIType.ptr },
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const f = libc.symbols;
  socketCalls = {
    errno: () => {
      const at = f["__errno_location"]();
      return at === null ? 0 : read.i32(at);
    },
    socket: (d, t, p) => f.socket(d, t, p),
    setsockopt: (fd, level, name, value, length) => f.setsockopt(fd, level, name, ptr(value), length),
    getsockopt: (fd, level, name, value, length) => f.getsockopt(fd, level, name, ptr(value), ptr(length)),
    bind: (fd, addr, length) => f.bind(fd, ptr(addr), length),
    listen: (fd, backlog) => f.listen(fd, backlog),
  };
  return socketCalls;
}

/// A socket address as the kernel takes it: `sockaddr_in` for 4 address bytes, `sockaddr_in6` for 16.
export function sockaddr(address: readonly number[], port: number): Uint8Array {
  const v6 = address.length === 16;
  const out = new Uint8Array(v6 ? 28 : 16);
  const view = new DataView(out.buffer);
  view.setUint16(0, v6 ? SOCK.AF_INET6 : SOCK.AF_INET, true);
  view.setUint16(2, port, false);
  out.set(address, v6 ? 8 : 4);
  return out;
}

/// A reuseport program in classic BPF: `ret #1`, the second socket of the group, which is the twin.
/// Once the old socket closes, index 1 is out of range and the kernel picks by hash among what is left: the twin.
function steerProgram(): { program: Uint8Array; fprog: BigUint64Array } {
  const program = new Uint8Array(8);
  const view = new DataView(program.buffer);
  view.setUint16(0, 0x06, true);
  view.setUint32(4, 1, true);
  return { program, fprog: new BigUint64Array(2) };
}

/// A new listening socket on `at`'s address and port, in a reuseport group with the old server's socket `copy`,
/// that takes every new connection from now on. The old server keeps the connections it has.
export async function twinListener(copy: number, at: Listener): Promise<number> {
  const call = await loadSocketCalls();
  const one = new Int32Array([1]);
  const fail = (what: string): never => {
    throw new Error(`${what} failed for port ${at.port} (errno ${call.errno()})`);
  };
  if (call.setsockopt(copy, SOCK.SOL_SOCKET, SOCK.SO_REUSEPORT, one, 4) !== 0) fail("SO_REUSEPORT on the old socket");
  const v6 = at.address.length === 16;
  let v6only = new Int32Array([0]);
  if (v6) {
    const length = new Uint32Array([4]);
    if (call.getsockopt(copy, SOCK.IPPROTO_IPV6, SOCK.IPV6_V6ONLY, v6only, length) !== 0) fail("reading IPV6_V6ONLY");
    v6only = new Int32Array([v6only[0] ?? 0]);
  }
  const fd = call.socket(v6 ? SOCK.AF_INET6 : SOCK.AF_INET, SOCK.SOCK_STREAM_CLOEXEC, 0);
  if (fd < 0) fail("socket");
  try {
    if (call.setsockopt(fd, SOCK.SOL_SOCKET, SOCK.SO_REUSEPORT, one, 4) !== 0) fail("SO_REUSEPORT");
    // The port also has the old server's connections and their TIME_WAIT remains, which took the old socket's
    // SO_REUSEADDR and not its late SO_REUSEPORT. The twin binds beside them only with SO_REUSEADDR set too.
    if (call.setsockopt(fd, SOCK.SOL_SOCKET, SOCK.SO_REUSEADDR, one, 4) !== 0) fail("SO_REUSEADDR");
    if (v6 && call.setsockopt(fd, SOCK.IPPROTO_IPV6, SOCK.IPV6_V6ONLY, v6only, 4) !== 0) fail("IPV6_V6ONLY");
    const addr = sockaddr(at.address, at.port);
    if (call.bind(fd, addr, addr.length) !== 0) fail("bind");
    if (call.listen(fd, SOCK.BACKLOG) !== 0) fail("listen");
    const { program, fprog } = steerProgram();
    const { ptr } = await import("bun:ffi");
    fprog[0] = 1n;
    fprog[1] = BigInt(ptr(program));
    if (call.setsockopt(fd, SOCK.SOL_SOCKET, SOCK.SO_ATTACH_REUSEPORT_CBPF, fprog, 16) !== 0) fail("the steering program");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/// `systemctl show <unit> --property=<name> --value`.
async function show(unit: string, name: string, seconds: number): Promise<string> {
  return (await runCommand("systemctl", ["show", unit, `--property=${name}`, "--value"], seconds)).trim();
}

/// The machine itself.
const SYSTEM: Host = {
  root: () => {
    try {
      return statSync("/proc/self").uid === 0;
    } catch {
      return false;
    }
  },
  markOwn: (within) => {
    const dir = ownReleaseDir(within);
    if (dir !== undefined) markListenStore(dir);
  },
  parent: () => process.ppid,
  unit: ownUnit,
  mainPid: async (unit, seconds) => Number(await show(unit, "MainPID", seconds)) || 0,
  stored: async (unit, seconds) => Number(await show(unit, "NFileDescriptorStore", seconds)) || 0,
  exe: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/exe`);
    } catch {
      return undefined;
    }
  },
  listeners: listenersOf,
  listenAt: (pid) => {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((one) => one !== "");
    const config = Config.load(configPath(argv));
    return { ip: config.listen.ip, port: config.listen.port, plain: internalListeners(config) };
  },
  keepStore: async (unit, bin, seconds) =>
    (await loadListenStore(unit, writeListenDropIn(unit, bin), { show: seconds, reload: seconds })) !== "unloaded",
  copy: copyFd,
  twin: twinListener,
  watch: (unit, pid) => {
    // In the unit, so systemd-notify may speak for it (NotifyAccess=all).
    const child = Bun.spawn(["setsid", "sh", "-c", watchScript(unit, pid)], {
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, NOTIFY_SOCKET: process.env["NOTIFY_SOCKET"] ?? "/run/systemd/notify" },
    });
    child.unref();
  },
  store: async (fds, seconds) => {
    // The old server's unit sets no NOTIFY_SOCKET for it, so systemd's own socket is named.
    const child = Bun.spawn(["systemd-notify", ...fds.map((_, i) => `--fd=${3 + i}`), "FDSTORE=1", `FDNAME=${LISTEN_FDNAME}`], {
      stdio: ["ignore", "ignore", "pipe", ...fds],
      env: { ...process.env, NOTIFY_SOCKET: process.env["NOTIFY_SOCKET"] ?? "/run/systemd/notify" },
      timeout: seconds * 1000,
    });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`systemd-notify exited ${code}: ${err.trim()}`);
  },
  close: (fd) => {
    try {
      closeSync(fd);
    } catch {
      // Closed already.
    }
  },
};
