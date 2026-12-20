import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { z } from "zod";

import { fromValue, jsonText, parseJson, string, value } from "../../core/index.ts";
import { ProxmoxError } from "./error.ts";
import type { Pve as PveClient, Token } from "./pve.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { fast, lastRates, slow, slower } = await import("./collect.ts");
const { Conn, Pve, QUICK, ResourceSchema, lenient } = await import("./pve.ts");

const SECRET = "4c1b3f55-8d0e-4c2a-9a51-2f6a3c1d9e70";

function fixture(name: string): string {
  return readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
}

const routes: Record<string, string> = {
  "/api2/json/version": fixture("version.json"),
  "/api2/json/cluster/status": fixture("cluster_status.json"),
  "/api2/json/cluster/resources": fixture("cluster_resources.json"),
  "/api2/json/nodes/pve-1/status": fixture("node_status.json"),
  "/api2/json/nodes/pve-1/rrddata": fixture("rrd_node_hour.json"),
  "/api2/json/nodes/pve-1/disks/list": fixture("disks_list.json"),
  "/api2/json/nodes/pve-1/disks/zfs": fixture("disks_zfs.json"),
  "/api2/json/nodes/pve-1/tasks": fixture("node_tasks_vzdump.json"),
  "/api2/json/cluster/ha/status/current": fixture("ha_status.json"),
  "/api2/json/nodes/pve-1/apt/update": '{"data":null}',
  // Counters as Proxmox may write them: past 2^53, as strings, as floats, null and left out.
  "/api2/json/counters":
    '{"data":[{"type":"qemu","vmid":"101","cpu":"0.5","mem":9007199254740993,"maxmem":"18446744073709551615",' +
    '"disk":1.0,"maxdisk":null,"netin":" 5 ","netout":"-1","template":"yes","shared":null}],"extra":1}',
  "/api2/json/untyped": '{"data":[{"vmid":1}]}',
};

const seen: string[] = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    seen.push(`${url.pathname}${url.search}`);
    if (request.headers.get("authorization") !== `PVEAPIToken=omz@pve!omz=${SECRET}`) {
      return new Response('{"data":null,"message":"authentication failure\\n"}', { status: 401 });
    }
    if (url.pathname === "/api2/json/journal") {
      return new Response(gzipSync(Buffer.from('{"data":["a line"]}')), {
        headers: { "content-encoding": "gzip" },
      });
    }
    if (url.pathname === "/api2/json/broken") {
      return new Response('{"nodata":1}');
    }
    const body = routes[url.pathname];
    if (body === undefined) {
      return new Response('{"data":null}', { status: 595 });
    }
    return new Response(body, { headers: { "content-type": "application/json" } });
  },
});

afterAll(() => server.stop(true));

function token(secret: string): Token {
  return { id: "omz@pve!omz", secret };
}

function pve(secret = SECRET): PveClient {
  return new Pve(new URL(`http://127.0.0.1:${server.port}/`), null, token(secret));
}

async function failure(read: Promise<unknown>): Promise<ProxmoxError> {
  try {
    await read;
  } catch (error) {
    if (error instanceof ProxmoxError) return error;
    throw error;
  }
  throw new Error("the read worked");
}

describe("collect", () => {
  test("the newest point with rates wins", () => {
    expect(lastRates([{ time: 1, netin: 5, netout: "7.5" }, { time: 2 }])).toEqual([5, 7.5]);
    expect(lastRates([{ time: 2 }])).toEqual([null, null]);
    expect(lastRates([{ netin: null }])).toEqual([null, null]);
  });

  test("lenient numbers and flags read as Proxmox writes them", () => {
    expect(lenient.float(" 1.5 ")).toBe(1.5);
    expect(lenient.float("x")).toBeNull();
    expect(lenient.float("inf")).toBe(Infinity);
    expect(lenient.whole("12")).toBe(12n);
    expect(lenient.whole(" +5 ")).toBe(5n);
    expect(lenient.whole("-0")).toBeNull();
    expect(lenient.whole(-1)).toBeNull();
    expect(lenient.whole(1.5)).toBeNull();
    expect(lenient.u32(2 ** 32)).toBeNull();
    expect(lenient.u32("4294967295")).toBe(4_294_967_295);
    expect(lenient.flag("yes")).toBe(true);
    expect(lenient.flag(0)).toBe(false);
    expect(lenient.flag(null)).toBe(false);
    // `Option::<Value>::deserialize` gives the hooks `None` for null; an empty string parses as nothing.
    expect([lenient.float(null), lenient.whole(null), lenient.u32(null)]).toEqual([null, null, null]);
    expect([lenient.float(""), lenient.whole(""), lenient.u32(""), lenient.flag("")]).toEqual([null, null, null, false]);
  });

  test("answers read by parseJson: whole floats and big integers", () => {
    // `parseJson` gives `1.0` as an `F64` and an integer past 2^53 as raw JSON, as serde's `Value` holds them.
    const doc = parseJson(
      '{"type":"qemu","vmid":101.0,"cpu":1.0,"maxcpu":4,"mem":18446744073709551615,"maxmem":9007199254740993,' +
        '"disk":50.0,"netin":-1,"template":1.0,"shared":0.0,"uptime":"7"}',
    );
    const resource = fromValue(ResourceSchema, doc);
    // `as_f64` reads any number; `as_u64` no float and nothing negative; every u64 stays exact.
    expect(resource.cpu).toBe(1);
    expect(resource.vmid).toBeNull();
    expect(resource.maxcpu).toBe(4);
    expect(resource.mem).toBe(18_446_744_073_709_551_615n);
    expect(resource.maxmem).toBe(9_007_199_254_740_993n);
    expect(resource.disk).toBeNull();
    expect(resource.netin).toBeNull();
    expect(resource.uptime).toBe(7n);
    expect([resource.template, resource.shared]).toEqual([true, false]);
    // Missing: the default, the hook does not run; `null`: the hook runs and reads `None` (or `false`).
    const bare = fromValue(ResourceSchema, parseJson('{"type":"node","mem":null,"template":null}'));
    expect([bare.mem, bare.maxmem, bare.vmid, bare.cpu, bare.template, bare.shared]).toEqual([null, null, null, null, false, false]);
    expect(lenient.u32(parseJson("4294967296"))).toBeNull();
    expect(lenient.float(parseJson("1e-7"))).toBe(1e-7);
    expect(lastRates([parseJson('{"netin":1.0,"netout":18446744073709551615}') as Record<string, unknown>])).toEqual([
      1,
      2 ** 64,
    ]);
    // `type` is a plain `String`: refused when it is missing or no string.
    expect(() => fromValue(ResourceSchema, parseJson('{"vmid":1}'))).toThrow();
    expect(() => fromValue(ResourceSchema, parseJson('{"type":null}'))).toThrow();
    // A journal line that is no string is refused.
    expect(() => fromValue(z.array(string()), parseJson('["a", 1.0]'))).toThrow();
    expect(() => fromValue(z.array(string()), parseJson("[9223372036854775808]"))).toThrow();
  });

  test("an answer is read from its bytes as serde_json::from_slice::<Envelope<T>> read it", async () => {
    const [resource] = await pve().get(["counters"], [], QUICK, z.array(ResourceSchema));
    expect(resource).toEqual({
      type: "qemu",
      vmid: 101,
      cpu: 0.5,
      maxcpu: null,
      mem: 9_007_199_254_740_993n,
      maxmem: 18_446_744_073_709_551_615n,
      disk: null,
      maxdisk: null,
      netin: 5n,
      netout: null,
      uptime: null,
      template: true,
      shared: false,
    });
    expect(jsonText(resource?.mem)).toBe("9007199254740993");
    // The decode failure is a `Decode` error that names the missing field.
    const untyped = await failure(pve().get(["untyped"], [], QUICK, z.array(ResourceSchema)));
    expect(untyped.kind).toBe("Decode");
    expect(untyped.chain()).toContain("type");
    const broken = await failure(pve().get(["broken"], [], QUICK));
    expect(broken.chain()).toContain("data");
    // Without a schema the `data` is a `serde_json::Value`.
    expect(await pve().get(["journal"], [], QUICK, z.array(value()))).toEqual(["a line"]);
  });

  test("a cluster falls back to another node and leaves out failed statuses", async () => {
    const down = new Pve(new URL("http://127.0.0.1:1/"), null, token(SECRET));
    const conn = new Conn([down, pve()]);
    const read = await fast(conn);
    expect(read.resources.length).toBeGreaterThan(0);
    expect(read.members.filter((m) => m.type === "node").length).toBe(2);
    expect([...read.statuses.keys()]).toEqual(["pve-1"]);
  });

  test("the slower reads keep what answered", async () => {
    const conn = new Conn([pve()]);
    const read = await slow(conn, ["pve-1", "pve-2"]);
    expect(read.ha).not.toBeNull();
    expect([...read.pools.keys()]).toEqual(["pve-1"]);
    expect([...read.net.keys()]).toEqual(["pve-1"]);
    expect(read.backups).toBeNull();
    expect(seen).toContain("/api2/json/nodes/pve-1/rrddata?timeframe=hour&cf=AVERAGE");
    expect(seen).toContain("/api2/json/nodes/pve-1/tasks?typefilter=vzdump&limit=50");
    const later = await slower(conn, ["pve-1"]);
    expect(later.updates.get("pve-1")).toBe(0);
    expect(later.disks.get("pve-1")?.length).toBeGreaterThan(0);
  });

  test("refusals, gzip and odd bodies answer as Proxmox meant", async () => {
    const bad = await failure(pve("nope").get(["version"], [], QUICK));
    expect(bad.kind).toBe("TokenInvalid");
    expect(bad.variant).toMatchObject({ status: 401, message: "authentication failure" });
    const proxied = await failure(pve().get(["nodes", "pve-2", "status"], [], QUICK));
    expect(proxied.variant).toMatchObject({ kind: "Pve", status: 595 });
    const lines = await pve().get(["journal"], [], QUICK, z.array(value()));
    expect(lines).toEqual(["a line"]);
    const broken = await failure(pve().get(["broken"], [], QUICK));
    expect(broken.kind).toBe("Decode");
    const gone = await failure(new Pve(new URL("http://127.0.0.1:1/"), null, token(SECRET)).get(["version"], [], QUICK));
    expect(gone.kind).toBe("Unreachable");
  });
});
