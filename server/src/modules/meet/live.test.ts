import { describe, expect, test } from "bun:test";

import { F64, HttpClient, parseJson } from "../../core/index.ts";
import { conferences, fetch } from "./live.ts";

describe("tests", () => {
  test("conferences_count_members_without_the_focus", () => {
    const debug = {
      focus_manager: {
        "weekly-ops@muc.meet.jitsi": { chat_room: { members: { ada: {}, focus: {}, bob: {} } } },
        "123456789012345@muc.meet.jitsi": { chat_room: { members: {} } },
        "starting@muc.meet.jitsi": 0,
        "odd@elsewhere": { chat_room: { members: { x: {} } } },
      },
    };
    const rooms = conferences(debug);
    expect(rooms.get("weekly-ops")).toBe(2);
    expect(rooms.get("123456789012345")).toBe(0);
    expect(rooms.get("starting")).toBe(0);
    expect(rooms.has("odd@elsewhere")).toBe(false);
    expect(rooms.size).toBe(3);
    expect(conferences({}).size).toBe(0);
  });
});

describe("serde values", () => {
  test("numbers_are_not_objects", () => {
    const debug = parseJson(
      '{"focus_manager":{"a@muc.meet.jitsi":{"chat_room":{"members":1.5}},"b@muc.meet.jitsi":{"chat_room":{"members":18446744073709551615}}}}',
    );
    const rooms = conferences(debug);
    expect([...rooms.entries()]).toEqual([
      ["a", 0],
      ["b", 0],
    ]);
  });

  test("fetch_reads_the_body_as_serde_json_does", async () => {
    const bodies: Record<string, string> = {
      "/stats": '{"participants":3.0,"conferences":18446744073709551615}',
      "/bom": '\uFEFF{"a":1}',
      "/missing": "{}",
    };
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        const body = bodies[path];
        return body === undefined || path === "/missing" ? new Response("{}", { status: 404 }) : new Response(body);
      },
    });
    try {
      const http = new HttpClient();
      const addr = `127.0.0.1:${server.port}`;
      const stats = (await fetch(http, addr, "/stats")) as Record<string, unknown>;
      expect(stats["participants"]).toBeInstanceOf(F64);
      expect(JSON.stringify(stats["conferences"])).toBe("18446744073709551615");
      expect(await fetch(http, addr, "/bom")).toBeUndefined();
      expect(await fetch(http, addr, "/missing")).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });
});
