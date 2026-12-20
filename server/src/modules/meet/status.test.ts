// `meet.status` and the room reads against a fake cluster: one background reading shared by every caller,
// the same bodies as one read per call gave.

import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";

import { Actor, type AppState, Config, newId, setState, uuidSimple } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import * as firewall from "./firewall.ts";
import { spec } from "./index.ts";
import * as service from "./service.ts";

/** The pod's three HTTP ports on one loopback server that counts the requests per path. */
interface FakePod {
  server: ReturnType<typeof Bun.serve>;
  hits: Map<string, number>;
}

function fakePod(): FakePod {
  const hits = new Map<string, number>();
  const debug = {
    focus_manager: {
      "busy@muc.meet.jitsi": { chat_room: { members: { focus: {}, ada: {}, bob: {} } } },
      "empty@muc.meet.jitsi": { chat_room: { members: { focus: {} } } },
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      hits.set(path, (hits.get(path) ?? 0) + 1);
      switch (path) {
        case "/":
          return new Response("<html></html>");
        case "/about/health":
          return new Response(null, { status: 200 });
        case "/stats":
          return new Response('{"participants":3,"conferences":2,"largest_conference":2.0}');
        case "/debug?full=true":
          return Response.json(debug);
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  return { server, hits };
}

/**
 * A `k3s` that knows a ready Deployment and a Service `omz-meet` with every port on the loopback `port`.
 * It logs each call's arguments, one line each; the second value reads them back.
 */
function fakeK3s(dir: string, port: number): [string, () => string[]] {
  const log = pathJoin(dir, "k3s-calls.log");
  const found = JSON.stringify({
    spec: {
      clusterIP: "127.0.0.1",
      ports: [
        { name: "http", port },
        { name: "colibri", port },
        { name: "jicofo", port },
      ],
    },
  });
  const ready = JSON.stringify({ spec: { replicas: 1 }, status: { readyReplicas: 1 } });
  const script =
    `#!/bin/sh\necho "$*" >> '${log}'\ncase " $* " in\n` +
    `  *" service omz-meet "*) echo '${found}' ;;\n` +
    `  *" deployment omz-meet "*) echo '${ready}' ;;\n` +
    `  *) cat > /dev/null ;;\nesac\n`;
  const path = pathJoin(dir, "k3s");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  const calls = (): string[] =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "") : [];
  return [path, calls];
}

interface Server {
  state: AppState;
  app: ReturnType<typeof moduleApp>;
  who: { actor: Actor };
  dir: string;
  pod: FakePod;
  /** `k3s get` calls so far for `deployment` and for `service`. */
  gets: () => { deployment: number; service: number };
}

async function started(temp: TempDb): Promise<Server> {
  const dir = mkdtempSync(pathJoin(tmpdir(), "omz-meet-"));
  const pod = fakePod();
  const config = Config.default();
  config.dataDir = dir;
  const [program, calls] = fakeK3s(dir, pod.server.port as number);
  config.runtime.k3s = program;
  const who = { actor: Actor.anonymous() };
  const state = testState([spec()], { config, authenticator: () => Promise.resolve(who.actor) });
  await state.attachDb(await temp.connect());
  const gets = (): { deployment: number; service: number } => {
    const made = calls();
    return {
      deployment: made.filter((argv) => / get .*deployment omz-meet /.test(` ${argv} `)).length,
      service: made.filter((argv) => / get .*service omz-meet /.test(` ${argv} `)).length,
    };
  };
  return { state, app: moduleApp(state), who, dir, pod, gets };
}

async function finish(server: Server, temp: TempDb): Promise<void> {
  await server.state.db().close();
  await temp.drop();
  await server.pod.server.stop(true);
  rmSync(server.dir, { recursive: true, force: true });
}

function user(roles: string[]): Actor {
  const id = newId();
  return Actor.user({ id, email: `${uuidSimple(id)}@example.test`, roles });
}

async function text(server: Server, actor: Actor, method: string, uri: string): Promise<[number, string]> {
  server.who.actor = actor;
  const response = await server.app.request(uri, { method });
  return [response.status, await response.text()];
}

function probes(server: Server): number {
  let total = 0;
  for (const count of server.pod.hits.values()) total += count;
  return total;
}

/** The status body (as serde_json wrote it) for a member, meetings on at `work.example.com`, the pod ready. */
const STATUS_ON =
  '{"enabled":true,"domain":"work.example.com","url":"https://meet.work.example.com","service":"ready",' +
  '"web":true,"bridge":true,"conferences":2,"participants":3,"media_port":10000,"turn":false,' +
  '"advertise_ips":[],"advice":[]}';

/** The same while meetings are off: the pod still answers, so its health and calls show. */
const STATUS_OFF =
  '{"enabled":false,"domain":null,"url":null,"service":"ready","web":true,"bridge":true,"conferences":2,' +
  '"participants":3,"media_port":10000,"turn":false,"advertise_ips":[],"advice":[]}';

describe("meet status", () => {
  test("the_shared_reading_never_answers_for_a_removed_grant_or_a_module_turned_off", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await started(temp);
    try {
      // The full server, with the module gate.
      const app = router(server.state);
      const call = async (actor: Actor, uri: string): Promise<[number, string]> => {
        server.who.actor = actor;
        const response = await app.request(uri);
        return [response.status, await response.text()];
      };
      const id = newId();
      const email = `${uuidSimple(id)}@example.test`;
      const member = Actor.user({ id, email, roles: ["meet:read"] });
      const sameWithoutGrant = Actor.user({ id, email, roles: [] });
      for (const uri of ["/api/v1/meet/status", "/api/v1/meet/rooms"]) {
        expect((await call(member, uri))[0]).toBe(200);
        // The reading is warm; the very next call without the grant is refused.
        const [refused, body] = await call(sameWithoutGrant, uri);
        expect([refused, JSON.parse(body).error.code]).toEqual([403, "forbidden"]);
        expect((await call(member, uri))[0]).toBe(200);
      }
      await setState(server.state, "meet", "disabled");
      for (const uri of ["/api/v1/meet/status", "/api/v1/meet/rooms"]) {
        const [off, body] = await call(member, uri);
        expect([off, JSON.parse(body).error.code]).toEqual([404, "module_disabled"]);
      }
      await setState(server.state, "meet", "enabled");
      expect((await call(member, "/api/v1/meet/status"))[0]).toBe(200);
    } finally {
      await finish(server, temp);
    }
  });

  test("bodies_match_one_read_per_call_for_the_same_cluster", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await started(temp);
    try {
      const member = user(["meet:read", "meet:write"]);
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_OFF]);
      await service.save(server.state, { ...service.Saved.default(), domain: "work.example.com" });
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_ON]);
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_ON]);
      for (const slug of ["busy", "empty", "quiet"]) {
        server.who.actor = member;
        const made = await server.app.request("/api/v1/meet/rooms", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: slug, slug }),
        });
        expect(made.status).toBe(201);
      }
      const [listed, body] = await text(server, member, "GET", "/api/v1/meet/rooms");
      expect(listed).toBe(200);
      const page = JSON.parse(body) as { items: Array<Record<string, unknown>>; next_cursor: unknown };
      expect(page.items.map((room) => [room["slug"], room["participants"], room["status"], room["link"]])).toEqual([
        ["quiet", 0, "open", "https://work.example.com/meet/quiet"],
        ["empty", 0, "open", "https://work.example.com/meet/empty"],
        ["busy", 2, "live", "https://work.example.com/meet/busy"],
      ]);
      expect(Object.keys(page.items[0] as object)).toEqual([
        "id",
        "slug",
        "title",
        "created_by",
        "guests_allowed",
        "starts_at",
        "ends_at",
        "created_at",
        "updated_at",
        "link",
        "participants",
        "status",
      ]);
      const [, live] = await text(server, member, "GET", "/api/v1/meet/rooms?status=live");
      expect((JSON.parse(live) as { items: Array<{ slug: string }> }).items.map((room) => room.slug)).toEqual(["busy"]);
      const busy = page.items[2] as { id: string };
      const [got, one] = await text(server, member, "GET", `/api/v1/meet/rooms/${busy.id}`);
      expect(got).toBe(200);
      expect(JSON.parse(one)).toEqual(page.items[2]);
    } finally {
      await finish(server, temp);
    }
  });

  test("concurrent_status_calls_share_one_read_and_later_ones_read_nothing", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await started(temp);
    try {
      await service.save(server.state, { ...service.Saved.default(), domain: "work.example.com" });
      const member = user(["meet:read"]);
      server.who.actor = member;
      const answers = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const response = await server.app.request("/api/v1/meet/status");
          return [response.status, await response.text()];
        }),
      );
      expect(answers).toEqual(Array.from({ length: 10 }, () => [200, STATUS_ON]));
      expect(server.gets()).toEqual({ deployment: 1, service: 1 });
      expect(Object.fromEntries(server.pod.hits)).toEqual({
        "/": 1,
        "/about/health": 1,
        "/stats": 1,
        "/debug?full=true": 1,
      });
      // Within the next tick, status and room reads answer from that read: no spawn, no probe.
      const before = probes(server);
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_ON]);
      expect((await text(server, member, "GET", "/api/v1/meet/rooms"))[0]).toBe(200);
      expect(server.gets()).toEqual({ deployment: 1, service: 1 });
      expect(probes(server)).toBe(before);
    } finally {
      await finish(server, temp);
    }
  });

  test("turning_meetings_on_off_or_changing_them_reads_the_cluster_again", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await started(temp);
    try {
      const member = user(["meet:read"]);
      const admin = user(["admin"]);
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_OFF]);
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_OFF]);
      expect(server.gets()).toEqual({ deployment: 1, service: 1 });
      // Changed settings (this enable stops at the missing setup, after saving them).
      server.who.actor = admin;
      const enabled = await server.app.request("/api/v1/meet/enable", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turn: true }),
      });
      expect(enabled.status).toBe(503);
      expect(JSON.parse((await text(server, member, "GET", "/api/v1/meet/status"))[1]).turn).toBe(true);
      expect(server.gets()).toEqual({ deployment: 2, service: 2 });
      // Turned off: its answer is read after the pod went away.
      const [off] = await text(server, admin, "POST", "/api/v1/meet/disable");
      expect(off).toBe(200);
      expect(server.gets()).toEqual({ deployment: 3, service: 3 });
      expect((await text(server, member, "GET", "/api/v1/meet/status"))[0]).toBe(200);
      expect(server.gets()).toEqual({ deployment: 3, service: 3 });
      // Turned on at a domain.
      await service.save(server.state, { ...service.Saved.default(), domain: "work.example.com" });
      expect(await text(server, member, "GET", "/api/v1/meet/status")).toEqual([200, STATUS_ON]);
      expect(server.gets()).toEqual({ deployment: 4, service: 4 });
    } finally {
      await finish(server, temp);
    }
  });

  test("an_admin_status_reads_the_host_firewalls_on_every_call", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await started(temp);
    const probed = spyOn(firewall, "probe");
    try {
      const admin = user(["admin"]);
      const member = user(["meet:read"]);
      for (let i = 0; i < 3; i++) {
        const [code, body] = await text(server, admin, "GET", "/api/v1/meet/status");
        expect(code).toBe(200);
        expect(Array.isArray(JSON.parse(body).advice)).toBe(true);
      }
      expect(probed).toHaveBeenCalledTimes(3);
      // The pod's health reaches the probe: a ready pod holds the media port itself.
      expect(await probed.mock.calls[0]?.[0]).toBe("Ready");
      await text(server, member, "GET", "/api/v1/meet/status");
      expect(probed).toHaveBeenCalledTimes(3);
      expect(server.gets()).toEqual({ deployment: 1, service: 1 });
    } finally {
      probed.mockRestore();
      await finish(server, temp);
    }
  });
});
