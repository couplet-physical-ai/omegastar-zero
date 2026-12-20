import { expect, test } from "bun:test";

import { Actor } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import type { Guest } from "./model.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { Backlog, filterGuests, routes } = await import("./api.ts");
const { live } = await import("./live.ts");

const guest = (over: Partial<Guest>): Guest => ({
  id: "lab/100",
  vmid: 100,
  name: "web",
  type: "qemu",
  node: "lab/pve-1",
  status: "running",
  cpu: null,
  cpus: null,
  mem_used: null,
  mem_total: null,
  disk_used: null,
  disk_total: null,
  net_in_bps: null,
  net_out_bps: null,
  uptime_s: null,
  tags: [],
  ...over,
});

test("guest filters combine and the query matches name, vmid or tag", () => {
  const guests = [
    guest({}),
    guest({ id: "lab/101", vmid: 101, name: "DB-main", type: "lxc", status: "stopped", tags: ["Prod"] }),
    guest({ id: "lab/102", vmid: 102, name: "cache", node: "lab/pve-2" }),
  ];
  const none = { node: null, type: null, status: null, q: null };
  expect(filterGuests(guests, none)).toHaveLength(3);
  expect(filterGuests(guests, { ...none, node: "lab/pve-2" }).map((g) => g.vmid)).toEqual([102]);
  expect(filterGuests(guests, { ...none, type: "lxc" }).map((g) => g.vmid)).toEqual([101]);
  expect(filterGuests(guests, { ...none, status: "running" }).map((g) => g.vmid)).toEqual([100, 102]);
  expect(filterGuests(guests, { ...none, q: " db " }).map((g) => g.vmid)).toEqual([101]);
  expect(filterGuests(guests, { ...none, q: "102" }).map((g) => g.vmid)).toEqual([102]);
  expect(filterGuests(guests, { ...none, q: "10" })).toEqual([]);
  expect(filterGuests(guests, { ...none, q: "prod" }).map((g) => g.vmid)).toEqual([101]);
  expect(filterGuests(guests, { ...none, q: "  " })).toHaveLength(3);
});

test("a stream that falls behind gets a snapshot, then the events it kept", () => {
  const backlog = new Backlog(2);
  backlog.push({ kind: "Cleared", id: "a" });
  backlog.push({ kind: "Cleared", id: "b" });
  expect(backlog.take()).toEqual({ kind: "Cleared", id: "a" });
  backlog.push({ kind: "Cleared", id: "c" });
  backlog.push({ kind: "Cleared", id: "d" });
  expect(backlog.take()).toEqual({ kind: "Snapshot" });
  expect(backlog.take()).toEqual({ kind: "Cleared", id: "c" });
  expect(backlog.take()).toEqual({ kind: "Cleared", id: "d" });
  expect(backlog.take()).toBeNull();
});

function app(actor: Actor, state = testState([], { authenticator: fixedAuthenticator(actor) })) {
  const spec = {
    id: "proxmox",
    name: "Proxmox",
    defaultEnabled: true,
    migrations: null,
    routes,
    openapi: () => ({ openapi: "3.1.0", info: { title: "", version: "" }, paths: {} }),
  };
  return moduleApp(state, [spec as never]);
}

const reader = Actor.user({ id: "01900000-0000-7000-8000-000000000001", email: "r@example.com", roles: ["admin"] });

test("the live routes answer from memory with serde's JSON", async () => {
  const api = app(reader);
  const overview = await api.request("/api/v1/proxmox/overview");
  expect(overview.status).toBe(200);
  expect(overview.headers.get("content-type")).toBe("application/json");
  expect(await overview.text()).toBe(
    '{"clusters":[],"nodes":[],"totals":{"cpu_used":0.0,"cpu_total":0,"mem_used":0,"mem_total":0,' +
      '"disk_used":0,"disk_total":0,"guests_running":0,"guests_total":0},"alerts":[],"updated_at":null}',
  );
  for (const path of ["guests", "storage", "alerts"]) {
    const list = await api.request(`/api/v1/proxmox/${path}`);
    expect(await list.text()).toBe("[]");
  }
  const node = await api.request("/api/v1/proxmox/nodes/lab%2Fpve-1");
  expect(node.status).toBe(404);
  expect(((await node.json()) as { error: { code: string } }).error.code).toBe("not_found");
});

test("guest filters that do not parse are refused as axum's Query refuses them", async () => {
  const api = app(reader);
  const bad = await api.request("/api/v1/proxmox/guests?type=vm");
  expect(bad.status).toBe(400);
  const body = (await bad.json()) as { error: { code: string } };
  expect(body.error.code).toBe("bad_request");
  expect((await api.request("/api/v1/proxmox/guests?type=lxc&q=")).status).toBe(200);
});

test("the live routes need proxmox:read", async () => {
  const api = app(Actor.user({ id: "01900000-0000-7000-8000-000000000002", email: "n@example.com", roles: [] }));
  expect((await api.request("/api/v1/proxmox/overview")).status).toBe(403);
  expect((await api.request("/api/v1/proxmox/events")).status).toBe(403);
  expect((await app(Actor.anonymous()).request("/api/v1/proxmox/alerts")).status).toBe(401);
});

test("the event stream starts with a snapshot frame", async () => {
  const res = await app(reader).request("/api/v1/proxmox/events");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  const stream = res.body;
  if (stream === null) throw new Error("no body");
  const reading = stream.getReader();
  const first = new TextDecoder().decode((await reading.read()).value);
  expect(first.startsWith('event: snapshot\ndata: {"clusters":[],')).toBe(true);
  expect(first.endsWith('"updated_at":null}\n\n')).toBe(true);
  await reading.cancel();
});

test("the event stream stops listening when its client goes away", async () => {
  const state = testState([], { authenticator: fixedAuthenticator(reader) });
  const listeners = (): number => (Reflect.get(live(state), "listeners") as Set<unknown>).size;
  const client = new AbortController();
  const res = await app(reader, state).request("/api/v1/proxmox/events", { signal: client.signal });
  expect(res.status).toBe(200);
  expect(listeners()).toBe(1);
  // The client disconnects without reading. The stream ends and removes its listener.
  client.abort();
  expect(listeners()).toBe(0);
  const reading = res.body?.getReader();
  if (reading === undefined) throw new Error("no body");
  expect(new TextDecoder().decode((await reading.read()).value)).toStartWith("event: snapshot\n");
  expect((await reading.read()).done).toBe(true);
});

test("a repeated query key is refused as serde refuses a duplicate field", async () => {
  const api = app(reader);
  for (const [uri, key] of [
    ["/api/v1/proxmox/guests?node=a&node=b", "node"],
    ["/api/v1/proxmox/history?target=x&target=y", "target"],
  ] as const) {
    const answer = await api.request(uri);
    expect(answer.status).toBe(400);
    expect([key, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([key, "bad_request"]);
  }
});

/** An axum path rejection answers 400 with code `bad_request` (its text is axum's, not pinned). */
const rejected = () => ({ error: { code: "bad_request" } });
const codeOnly = async (res: Response) => ({ error: { code: ((await res.json()) as { error: { code: string } }).error.code } });

test("path parameters are refused as axum's Path refuses them, per Rust type", async () => {
  const api = app(reader);
  // `Path<String>` (nodes/{id}): any UTF-8 text, so only bytes that are no UTF-8 are refused.
  const node = await api.request("/api/v1/proxmox/nodes/%FF");
  expect(node.status).toBe(400);
  expect(await codeOnly(node)).toEqual(rejected());
  // `Path<(String, String)>` (tasks/{node}/{upid}/log): the first parameter that is no UTF-8 is named.
  const log = await api.request("/api/v1/proxmox/tasks/lab%2Fpve-1/%C3%28/log");
  expect(log.status).toBe(400);
  expect(await codeOnly(log)).toEqual(rejected());
  // `Path<Uuid>` (hosts/{id}), before the permission check as axum extracts it.
  for (const [method, uri] of [
    ["DELETE", "/api/v1/proxmox/hosts/not-a-uuid"],
    ["POST", "/api/v1/proxmox/hosts/not-a-uuid/test"],
  ] as const) {
    const host = await app(Actor.anonymous()).request(uri, { method });
    expect(host.status).toBe(400);
    expect(await codeOnly(host)).toEqual(rejected());
  }
});

const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

test("extractors answer in argument order before the permission check, as axum runs them", async () => {
  const nobody = Actor.user({ id: "01900000-0000-7000-8000-000000000003", email: "x@example.com", roles: [] });
  const viewer = Actor.user({ id: "01900000-0000-7000-8000-000000000004", email: "v@example.com", roles: ["proxmox:read"] });
  // The gates are there for well-formed requests.
  expect((await app(nobody).request("/api/v1/proxmox/guests")).status).toBe(403);
  expect((await app(viewer).request("/api/v1/proxmox/hosts/01900000-0000-7000-8000-0000000000aa", { method: "DELETE" })).status).toBe(403);
  // (Actor, Query): a bad query is 400 before the 403 / 401.
  for (const actor of [nobody, Actor.anonymous()]) {
    const bad = await app(actor).request("/api/v1/proxmox/guests?type=vm");
    expect(bad.status).toBe(400);
    expect(await code(bad)).toBe("bad_request");
    const decade = await app(actor).request("/api/v1/proxmox/history?target=x&timeframe=decade");
    expect(decade.status).toBe(400);
    expect(await code(decade)).toBe("bad_request");
  }
  // Queries the readers refuse: a missing key, a bad enum, a bad or empty or overflowing number, a bad bool.
  for (const uri of [
    "/api/v1/proxmox/history?timeframe=day",
    "/api/v1/proxmox/history?target=x&cf=average",
    "/api/v1/proxmox/tasks?limit=-1",
    "/api/v1/proxmox/tasks?limit=",
    "/api/v1/proxmox/tasks?limit=4294967296",
    "/api/v1/proxmox/tasks?errors=1",
    "/api/v1/proxmox/journal?lines=x",
  ]) {
    const bad = await app(nobody).request(uri);
    expect([uri, bad.status, await code(bad)]).toEqual([uri, 400, "bad_request"]);
  }
  // (Actor, Path): a bad id before the admin check.
  const host = await app(viewer).request("/api/v1/proxmox/hosts/not-a-uuid/test", { method: "POST" });
  expect(host.status).toBe(400);
  expect(await code(host)).toBe("bad_request");
  expect((await app(nobody).request("/api/v1/proxmox/nodes/%FF")).status).toBe(400);
  // (Actor, Json): a body that does not fit is 4xx before the admin check; no content type is 415.
  const put = (body: string, headers: Record<string, string> = { "content-type": "application/json" }) =>
    app(viewer).request("/api/v1/proxmox/settings", { method: "PUT", headers, body });
  const syntax = await put("{");
  expect(syntax.status).toBe(400);
  expect(await code(syntax)).toBe("bad_request");
  const seq = await put("[]");
  expect(seq.status).toBe(422);
  expect(await code(seq)).toBe("invalid_body");
  // `u32` was a zod `.min(0)` before: serde refuses a negative `poll_s` itself, before the admin check.
  const negative = await put(`{"poll_s":-1,"thresholds":{"cpu":0.9,"mem":0.9,"storage":0.9,"sustain_s":60},"notify":true}`);
  expect(negative.status).toBe(422);
  expect(await code(negative)).toBe("invalid_body");
  expect((await put("{}", {})).status).toBe(415);
  expect((await app(Actor.anonymous()).request("/api/v1/proxmox/hosts", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(422);
});
