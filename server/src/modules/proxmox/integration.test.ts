// Polls replay answers recorded on a Proxmox VE 9.3 lab and a fake host behind a pinned certificate.
// Enrollment also runs end to end on a real database.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { z } from "zod";

import {
  Actor,
  type AppState,
  Config,
  fromValue,
  jsonText,
  nowTimestamp,
  type OmzEnv,
  onError,
  parseJson,
  uuidFromU128,
} from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import type { Found } from "./alerts.ts";
import type { Fast, Slow, Slower } from "./collect.ts";
import type { HostLive } from "./live.ts";
import type { AlertKind, Node, Settings } from "./model.ts";
import type { DiskEntry, Member, NodeStatus as RawStatus, PoolEntry, Resource, Token } from "./pve.ts";
import type { HostRow } from "./store.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { fast } = await import("./collect.ts");
const { spkiPin } = await import("./enroll.ts");
const { discover, discoveredNames } = await import("./hosts.ts");
const { Live, look, mergeFast } = await import("./live.ts");
const { overviewWire, settingsDefault } = await import("./model.ts");
const { frame } = await import("./api.ts");
const pve = await import("./pve.ts");
const { ProxmoxError } = await import("./error.ts");
const { spec } = await import("./index.ts");

const { Conn, Pve, QUICK, normalizeUrl } = pve;

function fixture(name: string): string {
  return readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
}

/** `data::<T>(fixture)`: the `data` of a recorded answer, read as the client reads it. */
function data<S extends z.ZodType>(name: string, schema: S): z.output<S> {
  const doc = parseJson(fixture(name)) as { data: unknown };
  return fromValue(schema, doc.data);
}

const ID7 = uuidFromU128(7n);

function row(name: string, cluster: string | null): HostRow {
  return {
    id: ID7,
    name,
    url: "https://10.0.0.11:8006/",
    cluster,
    token_id: "omz@pve!omz",
    token_secret: new Uint8Array(),
    fingerprint: null,
    endpoints: [],
    nodes: [],
    added_by: null,
    added_at: nowTimestamp(),
    updated_at: nowTimestamp(),
    last_seen: null,
    last_error: null,
  };
}

function labPoll(): Fast {
  return {
    resources: data("cluster_resources.json", z.array(pve.ResourceSchema)),
    members: data("cluster_status.json", z.array(pve.MemberSchema)),
    statuses: new Map<string, RawStatus>([
      ["pve-1", data("node_status.json", pve.NodeStatusSchema)],
      ["pve-2", data("node_status_2.json", pve.NodeStatusSchema)],
    ]),
  };
}

function lab(): [InstanceType<typeof Live>, HostLive] {
  const live = new Live();
  live.retain([row("omzlab", "omzlab")]);
  const host = live.host(ID7);
  if (host === null) throw new Error("the lab host is missing");
  return [live, host];
}

/** `t0 + Duration::seconds(s)` for t0 = 2026-12-16T18:05:00Z, as chrono prints it. */
function at(seconds = 0): string {
  return new Date(Date.UTC(2026, 11, 16, 18, 5, seconds)).toISOString().replace(".000Z", "Z");
}

function checkPve1(pve1: Node, seen: string): void {
  expect(pve1.id).toBe("omzlab/pve-1");
  expect(pve1.status).toBe("online");
  expect(pve1.cpus).toBe(2);
  expect([pve1.mem_used, pve1.mem_total]).toEqual([2_976_468_992n, 8_114_155_520n]);
  expect(pve1.rootfs_total).toBe(42_027_126_784n);
  expect(pve1.load).toEqual([0.4, 0.67, 0.53]);
  expect(pve1.pve_version).toBe("9.3.1");
  expect(pve1.kernel).toBe("7.0.14-34-pve");
  expect(pve1.last_seen).toBe(seen);
  expect([pve1.guests_running, pve1.guests_total]).toEqual([3, 5]);
}

function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`${what} is missing`);
  return value;
}

function bump(read: Fast, vmid: number, netin: number, netout: number): void {
  const res: Resource = must(
    read.resources.find((r) => r.vmid === vmid),
    `resource ${vmid}`,
  );
  res.netin = res.netin === null ? null : res.netin + BigInt(netin);
  res.netout = res.netout === null ? null : res.netout + BigInt(netout);
}

function kinds(host: HostLive, settings: Settings): [AlertKind, string][] {
  return look(host, settings.thresholds).found.map((f): [AlertKind, string] => [f.kind, f.target]);
}

function fedLab(): InstanceType<typeof Live> {
  const [live] = lab();
  live.applyFast(ID7, { kind: "Ok", fast: labPoll() }, nowTimestamp());
  const pools: PoolEntry[] = data("disks_zfs.json", z.array(pve.PoolEntrySchema));
  pools.push({ ...must(pools[0], "pool 0"), name: "rpool", health: "DEGRADED" });
  const slow: Slow = {
    ha: data("ha_status.json", z.array(pve.HaEntrySchema)),
    pools: new Map([["pve-1", pools]]),
    net: new Map([["pve-1", [7_984.2, 9_006.7]]]),
    backups: data("node_tasks_vzdump.json", z.array(pve.TaskEntrySchema)),
  };
  live.applySlow(ID7, slow);
  const disks: DiskEntry[] = data("disks_list.json", z.array(pve.DiskEntrySchema));
  must(disks[1], "disk 1").health = "FAILED";
  must(disks[0], "disk 0").wearout = 7;
  const slower: Slower = {
    disks: new Map([["pve-1", disks]]),
    updates: new Map([["pve-1", 12]]),
  };
  live.applySlower(ID7, slower);
  live.applyFast(ID7, { kind: "Ok", fast: labPoll() }, nowTimestamp());
  return live;
}

describe("polls replayed from the lab", () => {
  test("a cluster poll becomes nodes, guests and storage", () => {
    const [, host] = lab();
    const t = at();
    const events = mergeFast(host, labPoll(), t);
    expect(events).toEqual([{ kind: "Snapshot" }]);
    expect(host.reach).toEqual({ kind: "Ok" });
    expect(host.quorate).toBe(true);
    checkPve1(must(host.nodes.get("pve-1"), "pve-1"), t);
    const loadgen = must(host.guests.get(101), "guest 101");
    expect(loadgen.id).toBe("omzlab/101");
    expect(loadgen.node).toBe("omzlab/pve-1");
    expect(loadgen.tags).toEqual(["lab", "load"]);
    expect(loadgen.net_in_bps).toBeNull(); // one sample has no rate yet
    const stopped = must(host.guests.get(190), "guest 190");
    expect(stopped.status).toBe("stopped");
    expect([stopped.cpu, stopped.mem_used]).toEqual([null, null]);
    expect(host.guests.size).toBe(9);
    const tiny = must(
      host.storage.find((s) => s.id === "omzlab/pve-1/tinybk"),
      "tinybk",
    );
    expect([tiny.used, tiny.total]).toEqual([50_176n, 88_566_784n]);
    expect(tiny.content).toEqual(["backup"]);
    expect(host.storage).toHaveLength(8); // network zones are not storage
  });

  test("byte counters stay exact past 2^53, summed and on the wire", () => {
    const [live] = lab();
    const read = labPoll();
    const big = 2n ** 53n + 1n; // no double holds it
    for (const status of read.statuses.values()) {
      status.memory = { used: big, total: big + 2n };
    }
    const guest = must(
      read.resources.find((r) => r.vmid === 101),
      "resource 101",
    );
    guest.netin = big;
    guest.mem = big;
    live.applyFast(ID7, { kind: "Ok", fast: read }, at());
    const host = must(live.host(ID7), "the lab host");
    const node = must(host.nodes.get("pve-1"), "pve-1");
    expect([node.mem_used, node.mem_total]).toEqual([big, big + 2n]);
    // The totals add in `u64`: exact, where a double sum would have lost the odd digits.
    const totals = live.overview().totals;
    expect(totals.mem_used).toBe(2n * big);
    expect(totals.mem_total).toBe(2n * (big + 2n));
    const snapshot = jsonText(overviewWire(live.overview()));
    expect(snapshot).toContain(`"mem_used":${2n * big},"mem_total":${2n * (big + 2n)}`);
    // `cpu_used` stays an `f64` on the wire.
    expect(snapshot).toMatch(/"cpu_used":\d+\.\d+,"cpu_total":4,/u);
    // The SSE frames carry every digit too.
    const nodeFrame = frame(live, { kind: "Node", node });
    expect(nodeFrame).toStartWith("event: node\ndata: ");
    expect(nodeFrame).toContain(`"mem_used":9007199254740993,"mem_total":9007199254740995`);
    const guestFrame = frame(live, { kind: "Guest", guest: must(host.guests.get(101), "guest 101") });
    expect(guestFrame).toContain(`"mem_used":9007199254740993`);
    expect(frame(live, { kind: "Snapshot" })).toContain(`"mem_used":${2n * big}`);
    // A rate over counters past 2^53 is taken in `u64`, then turned into an `f64`: 10 000 bytes in 10 s.
    guest.netin = big + 10_000n;
    live.applyFast(ID7, { kind: "Ok", fast: read }, at(10));
    const rated = must(must(live.host(ID7), "the lab host").guests.get(101), "guest 101");
    expect(rated.net_in_bps).toBe(1_000);
    expect(frame(live, { kind: "Guest", guest: rated })).toContain(`"net_in_bps":1000.0`);
  });

  test("guest rates come from counters over ten seconds", () => {
    const [, host] = lab();
    const read = labPoll();
    mergeFast(host, read, at());
    bump(read, 101, 5_000, 500);
    const early = mergeFast(host, read, at(5));
    expect(host.guests.get(101)?.net_in_bps).toBeNull(); // under ten seconds
    expect(early.every((e) => e.kind === "Node" || e.kind === "Guest")).toBe(true);
    bump(read, 101, 5_000, 500);
    mergeFast(host, read, at(10));
    expect(host.guests.get(101)?.net_in_bps).toBe(1_000.0);
    expect(host.guests.get(101)?.net_out_bps).toBe(100.0);
    const restarted = must(
      read.resources.find((r) => r.vmid === 101),
      "resource 101",
    );
    restarted.netin = 10n;
    mergeFast(host, read, at(12));
    expect(host.guests.get(101)?.net_in_bps).toBe(0.0); // a reset counter
  });

  test("a standalone host is its own quorate cluster", () => {
    const live = new Live();
    live.retain([row("pve-3", null)]);
    const host = must(live.host(ID7), "pve-3");
    const read: Fast = {
      resources: data("cluster_resources_standalone.json", z.array(pve.ResourceSchema)),
      members: data("cluster_status_standalone.json", z.array(pve.MemberSchema)),
      statuses: new Map(),
    };
    mergeFast(host, read, nowTimestamp());
    expect(host.quorate).toBe(true);
    const node = must(host.nodes.get("pve-3"), "pve-3");
    expect(node.id).toBe("pve-3/pve-3");
    expect(node.last_seen).toBeNull(); // no node status, so not seen
    expect(node.cpu).not.toBeNull(); // the resources still carry the CPU
    expect([...host.guests.values()].some((g) => g.vmid === 390 && g.status === "running")).toBe(true);
  });

  test("the rules find offline nodes, full storage and lost quorum", () => {
    const [, host] = lab();
    const read = labPoll();
    let settings = settingsDefault();
    mergeFast(host, read, nowTimestamp());
    expect(kinds(host, settings)).toEqual([]);
    settings.thresholds.storage = 0.0005;
    expect(kinds(host, settings)).toContainEqual(["storage_full", "storage:omzlab/pve-1/tinybk"]);
    settings = settingsDefault();
    settings.thresholds.cpu = 0.2;
    expect(kinds(host, settings)).toContainEqual(["cpu_high", "node:omzlab/pve-1"]);
    const node: Resource = must(
      read.resources.find((r) => r.type === "node" && r.node === "pve-2"),
      "pve-2",
    );
    node.status = "offline";
    const cluster: Member = must(
      read.members.find((m) => m.type === "cluster"),
      "cluster",
    );
    cluster.quorate = false;
    mergeFast(host, read, nowTimestamp());
    const found = kinds(host, settingsDefault());
    expect(found).toContainEqual(["node_offline", "node:omzlab/pve-2"]);
    expect(found).toContainEqual(["quorum_lost", "cluster:omzlab"]);
    expect(host.nodes.get("pve-2")?.cpu).toBeNull();
    const looked = look(host, settingsDefault().thresholds);
    expect(looked.kinds.has("disk_failing")).toBe(false); // no disks read yet
  });

  test("an unreachable host only says so", () => {
    const [live] = lab();
    live.applyFast(ID7, { kind: "Ok", fast: labPoll() }, nowTimestamp());
    live.applyFast(ID7, { kind: "Err", code: "host_unreachable", error: "connect timed out" }, nowTimestamp());
    const host = must(live.host(ID7), "host");
    expect([...host.nodes.values()].every((n) => n.status === "unknown")).toBe(true);
    const looked = look(host, settingsDefault().thresholds);
    expect(looked.kinds.size).toBe(1);
    expect(looked.found[0]?.kind).toBe("host_unreachable");
    expect(looked.found[0]?.message).toContain("connect timed out");
    expect(live.overview().clusters[0]?.quorate).toBeNull();
  });

  /** The lab after a minute and a quarter-hour read: a failed backup, a degraded pool, a failing and a worn disk,
   * and 12 pending updates. */
  test("backups, disks and pools feed their rules", () => {
    const live = fedLab();
    const host = must(live.host(ID7), "host");
    const found = look(host, settingsDefault().thresholds).found;
    const byTarget = new Map<string, Found>(found.map((f) => [f.target, f]));
    const backup = must(byTarget.get("guest:omzlab/102"), "backup 102");
    expect(backup.kind).toBe("backup_failed");
    expect(backup.message).toContain("job errors");
    expect(byTarget.has("guest:omzlab/103")).toBe(false); // 103 backed up fine
    expect(byTarget.get("pool:omzlab/pve-1/rpool")?.kind).toBe("zfs_degraded");
    expect(byTarget.has("pool:omzlab/pve-1/tank")).toBe(false);
    expect(byTarget.get("disk:omzlab/pve-1:/dev/nvme1n1")?.severity).toBe("critical");
    const worn = must(byTarget.get("disk:omzlab/pve-1:/dev/nvme0n1"), "worn disk");
    expect(worn.severity).toBe("warning");
    expect(worn.message).toContain("7%");
  });

  test("a node shows its extras and the overview its totals", () => {
    const live = fedLab();
    const detail = must(live.nodeDetail("omzlab/pve-1"), "detail");
    expect(detail.updates_pending).toBe(12);
    expect(detail.net_in_bps).toBe(7_984.2);
    expect([detail.disks.length, detail.zfs.length]).toEqual([2, 2]);
    expect(detail.guests).toHaveLength(5);
    expect(detail.ha.some((h) => h.id === "quorum")).toBe(true);
    const overview = live.overview();
    expect(overview.totals.cpu_total).toBe(4);
    expect(overview.totals.guests_total).toBe(9);
    expect(overview.clusters[0]?.nodes_online).toBe(2);
  });
});

// ---- a fake Proxmox host behind a self-signed certificate ----

const SECRET = "4c1b3f55-8d0e-4c2a-9a51-2f6a3c1d9e70";

interface Made {
  cert: string;
  key: string;
  der: Uint8Array;
}

const scratch = mkdtempSync(join(tmpdir(), "omz-proxmox-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** `rcgen::generate_simple_self_signed(names)`: a fresh P-256 key and a self-signed certificate. */
function selfSigned(name: string, san: string): Made {
  const dir = mkdtempSync(join(scratch, "cert-"));
  const made = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-subj",
      `/CN=${name}`,
      "-addext",
      `subjectAltName=${san}`,
      "-days",
      "2",
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  const key = readFileSync(join(dir, "key.pem"), "utf8");
  return { cert, key, der: new Uint8Array(new X509Certificate(cert).raw) };
}

interface FakePve {
  addr: string;
  fingerprint: string;
  stop(): void;
}

function answer(request: Request, body: string): Response {
  if (request.headers.get("authorization") !== `PVEAPIToken=omz@pve!omz=${SECRET}`) {
    return new Response('{"data":null,"message":"authentication failure\\n"}', { status: 401 });
  }
  return new Response(body, { headers: { "content-type": "application/json" } });
}

function fakePve(): FakePve {
  const made = selfSigned("pve-1", "DNS:pve-1");
  const routes: Record<string, string> = {
    "/api2/json/version": fixture("version.json"),
    "/api2/json/cluster/status": fixture("cluster_status.json"),
    "/api2/json/cluster/resources": fixture("cluster_resources.json"),
  };
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: made.cert, key: made.key },
    fetch(request) {
      const path = new URL(request.url).pathname;
      const fixed = routes[path];
      if (fixed !== undefined) return answer(request, fixed);
      const status = /^\/api2\/json\/nodes\/([^/]+)\/status$/.exec(path);
      if (status !== null) {
        return status[1] === "pve-1"
          ? answer(request, fixture("node_status.json"))
          : new Response('{"data":null}', { status: 595 });
      }
      return new Response("", { status: 404 });
    },
  });
  return {
    addr: `127.0.0.1:${listener.port}`,
    fingerprint: createHash("sha256").update(made.der).digest("hex"),
    stop: () => void listener.stop(true),
  };
}

function token(secret: string): Token {
  return { id: "omz@pve!omz", secret };
}

async function failure(read: Promise<unknown>): Promise<InstanceType<typeof ProxmoxError>> {
  try {
    await read;
  } catch (error) {
    if (error instanceof ProxmoxError) return error;
    throw error;
  }
  throw new Error("the read worked");
}

describe("a fake host behind a pinned certificate", () => {
  let fake: FakePve;
  beforeAll(() => {
    fake = fakePve();
  });
  afterAll(() => fake.stop());

  test("the client pins the certificate and sends the token", async () => {
    const url = normalizeUrl(fake.addr);
    const good = new Pve(url, fake.fingerprint, token(SECRET));
    const found = await discover(good);
    expect(found.version).toBe("9.3.1");
    expect(found.cluster).toBe("omzlab");
    expect(discoveredNames(found)).toEqual(["pve-1", "pve-2"]);
    const other = "ab".repeat(32);
    const pinnedWrong = new Pve(url, other, token(SECRET));
    let error = await failure(pinnedWrong.get(["version"], [], QUICK));
    expect(error.kind).toBe("FingerprintMismatch");
    expect(error.code()).toBe("fingerprint_mismatch");
    const untrusted = new Pve(url, null, token(SECRET));
    error = await failure(untrusted.get(["version"], [], QUICK));
    expect(error.code()).toBe("fingerprint_mismatch"); // a self-signed certificate needs its pin
    const badToken = new Pve(url, fake.fingerprint, token("nope"));
    error = await failure(badToken.get(["version"], [], QUICK));
    expect(error.kind).toBe("TokenInvalid");
    expect(error.variant).toMatchObject({ status: 401, message: "authentication failure" });
    const gone = new Pve(normalizeUrl("127.0.0.1:1"), fake.fingerprint, token(SECRET));
    error = await failure(gone.get(["version"], [], QUICK));
    expect(error.code()).toBe("host_unreachable");
    const proxied = await failure(good.get(["nodes", "pve-2", "status"], [], QUICK));
    expect(proxied.kind).toBe("Pve");
    expect(proxied.variant).toMatchObject({ status: 595 });
  });

  test("a cluster falls back to another node", async () => {
    const down = new Pve(normalizeUrl("127.0.0.1:1"), fake.fingerprint, token(SECRET));
    const up = new Pve(normalizeUrl(fake.addr), fake.fingerprint, token(SECRET));
    const conn = new Conn([down, up]);
    const read = await fast(conn);
    expect(read.statuses.size).toBe(1); // pve-2's status failed and is left out
  });

  test("a cancelled fast read stops its requests", async () => {
    const up = new Pve(normalizeUrl(fake.addr), fake.fingerprint, token(SECRET));
    const controller = new AbortController();
    controller.abort();
    const error = await failure(fast(new Conn([up]), controller.signal));
    expect(error.code()).toBe("host_unreachable");
  });
});

// ---- enrollment end to end on a real database ----

function admin(): Actor {
  return Actor.user({
    id: uuidFromU128(42n),
    email: "ada@example.test",
    roles: ["proxmox:admin", "proxmox:read"],
  });
}

/** The module's routes with `actor` as the request's actor, as Rust inserted it in the request extensions. */
function router(state: AppState, actor: Actor): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", spec().routes(state));
  return app;
}

async function call(
  state: AppState,
  actor: Actor,
  method: string,
  uri: string,
  body: unknown = undefined,
): Promise<[number, unknown]> {
  const headers: Record<string, string> = { host: "203.0.113.7:7443" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await router(state, actor).request(`http://203.0.113.7:7443${uri}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
  return [response.status, value];
}

const read = (state: AppState, actor: Actor, uri: string) => call(state, actor, "GET", uri);
const send = (state: AppState, actor: Actor, uri: string, body?: unknown) => call(state, actor, "POST", uri, body);

/** A server on a fresh database whose pinned certificate is `cert`, in `dir`. */
async function server(db: TempDb, dir: string, cert: Made): Promise<AppState> {
  mkdirSync(join(dir, "tls"), { recursive: true });
  writeFileSync(join(dir, "tls", "cert.pem"), cert.cert);
  const config = Config.default();
  config.dataDir = dir;
  const state = testState([spec()], { config });
  await state.attachDb(await db.connect());
  return state;
}

const PVE2 = "0A:DE:7C:6F:27:D3:EB:D7:DA:57:62:C2:65:80:23:F1:F9:B5:65:4B:F8:C8:43:29:57:F9:01:8D:4F:0E:D8:17";

type Obj = Record<string, unknown>;

/** Makes a code and checks that the command and the script pin `cert`; returns the code. */
async function codeFor(state: AppState, cert: Made): Promise<string> {
  const [status, code] = await send(state, admin(), "/api/v1/proxmox/enroll-codes");
  expect(status).toBe(201);
  const command = (code as Obj).command as string;
  const pin = spkiPin(cert.der);
  expect(command).toContain(`--pinnedpubkey '${pin}'`);
  expect(command).toContain("https://203.0.113.7:7443/api/v1/proxmox/enroll.sh");
  const [scriptStatus, script] = await read(state, Actor.anonymous(), "/api/v1/proxmox/enroll.sh");
  expect(scriptStatus).toBe(200);
  expect(script as string).toContain(`OMZ_PIN='${pin}'`);
  return ((code as Obj).code as string).toLowerCase();
}

async function checkSaved(state: AppState, fake: FakePve): Promise<string> {
  const [, listed] = await read(state, admin(), "/api/v1/proxmox/hosts");
  expect(JSON.stringify(listed)).not.toContain(SECRET);
  const first = (listed as Obj[])[0] as Obj;
  expect(first.fingerprint).toBe(fake.fingerprint);
  expect(first.cluster).toBe("omzlab");
  const rows = await state.db().sql`SELECT token_secret, endpoints FROM omz.proxmox_hosts`;
  const saved = rows[0] as { token_secret: Uint8Array; endpoints: unknown };
  expect(Buffer.from(saved.token_secret).includes(Buffer.from(SECRET))).toBe(false);
  const endpoints = (typeof saved.endpoints === "string" ? JSON.parse(saved.endpoints) : saved.endpoints) as Obj[];
  expect(endpoints[0]?.url).toBe("https://10.0.0.12:8006/");
  return first.id as string;
}

describe("enrollment on a real database", () => {
  test("a node enrolls once with a code and its secret stays sealed", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const fake = fakePve();
    const dir = mkdtempSync(join(scratch, "data-"));
    try {
      const made = selfSigned("203.0.113.7", "IP:203.0.113.7");
      const state = await server(db, dir, made);
      const enroll = {
        code: await codeFor(state, made),
        url: `https://${fake.addr}`,
        token_id: "omz@pve!omz",
        token_secret: SECRET,
        fingerprint: fake.fingerprint.toUpperCase(),
        node: "pve-1",
        cluster: "omzlab",
        nodes: [{ name: "pve-2", fingerprint: PVE2 }],
      };
      const anyone = Actor.anonymous();
      const [status, enrolled] = await send(state, anyone, "/api/v1/proxmox/enroll", enroll);
      expect(status, JSON.stringify(enrolled)).toBe(201);
      expect((enrolled as Obj).name).toBe("omzlab");
      expect((enrolled as Obj).nodes).toEqual(["pve-1", "pve-2"]);
      const [againStatus, again] = await send(state, anyone, "/api/v1/proxmox/enroll", enroll);
      expect([againStatus, ((again as Obj).error as Obj).code]).toEqual([403, "code_expired"]);
      const id = await checkSaved(state, fake);
      const [testStatus, tested] = await send(state, admin(), `/api/v1/proxmox/hosts/${id}/test`);
      expect(testStatus).toBe(200);
      expect([(tested as Obj).ok, (tested as Obj).version], JSON.stringify(tested)).toEqual([true, "9.3.1"]);
      const reader = Actor.user({ id: uuidFromU128(43n), email: "bob@example.test", roles: ["proxmox:read"] });
      const gone = `/api/v1/proxmox/hosts/${id}`;
      expect((await call(state, reader, "DELETE", gone))[0]).toBe(403);
      expect((await call(state, admin(), "DELETE", gone))[0]).toBe(204);
      expect((await read(state, admin(), "/api/v1/proxmox/hosts"))[1]).toEqual([]);
      const unknown = { code: "00000-00000", token_id: "x", token_secret: "y", fingerprint: "zz", node: "n" };
      const [refusedStatus, refused] = await send(state, anyone, "/api/v1/proxmox/enroll", unknown);
      expect([refusedStatus, ((refused as Obj).error as Obj).code]).toEqual([403, "code_expired"]);
      await state.db().close();
    } finally {
      fake.stop();
      await db.drop();
    }
  });

  test("settings round trip and bad ones are refused", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    try {
      const state = testState([spec()]);
      await state.attachDb(await db.connect());
      const [, first] = await call(state, admin(), "GET", "/api/v1/proxmox/settings");
      expect(first).toEqual({
        poll_s: 5,
        thresholds: { cpu: 0.9, mem: 0.9, storage: 0.85, sustain_s: 300 },
        notify: true,
      });
      const changed = {
        poll_s: 10,
        thresholds: { cpu: 0.8, mem: 0.95, storage: 0.9, sustain_s: 60 },
        notify: false,
      };
      const [status] = await call(state, admin(), "PUT", "/api/v1/proxmox/settings", changed);
      expect(status).toBe(200);
      const [, again] = await call(state, admin(), "GET", "/api/v1/proxmox/settings");
      expect(again).toEqual(changed);
      const bad = { ...changed, poll_s: 1 };
      const [badStatus, reply] = await call(state, admin(), "PUT", "/api/v1/proxmox/settings", bad);
      expect(badStatus).toBe(400);
      expect(Object.keys(((reply as Obj).error as Obj).fields as Obj)).toEqual(["poll_s"]);
      const [anonymous] = await call(state, Actor.anonymous(), "GET", "/api/v1/proxmox/overview");
      expect(anonymous).toBe(401);
      await state.db().close();
    } finally {
      await db.drop();
    }
  });
});
