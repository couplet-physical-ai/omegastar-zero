import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { VERSION } from "./version.ts";
import { MAX_MESSAGE_BYTES, upgradeWebSocket, websocket } from "./ws.ts";

describe("ws", () => {
  test("pings and pongs reach the route; peer pings are answered; limits as tungstenite", async () => {
    const seen: string[] = [];
    const app = new Hono();
    app.get(
      "/ws",
      upgradeWebSocket(() => ({
        onOpen: (_event, ws) => (ws.raw as { ping: (d: string) => void }).ping("srv"),
        onMessage: (event, ws) => ws.send(`echo ${String(event.data)}`),
        onPing: (data: Uint8Array) => seen.push(`ping ${Buffer.from(data).toString()}`),
        onPong: (data: Uint8Array) => seen.push(`pong ${Buffer.from(data).toString()}`),
      })),
    );
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => app.fetch(req, { server: s }), websocket });
    try {
      const probe = await fetch(`http://127.0.0.1:${server.port}/ws`, {
        headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
      });
      expect(probe.status).toBe(101);
      expect(probe.headers.get("x-omz-version")).toBe(VERSION);
      const client = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      const pongs: string[] = [];
      client.addEventListener("pong", () => pongs.push("pong"));
      await new Promise((resolve) => client.addEventListener("open", resolve));
      (client as unknown as { ping: (d: string) => void }).ping("cli");
      const echo = new Promise<string>((resolve) => client.addEventListener("message", (e) => resolve(String(e.data))));
      client.send("hi");
      expect(await echo).toBe("echo hi");
      await Bun.sleep(100);
      expect(seen.toSorted()).toEqual(["ping cli", "pong srv"]);
      expect(pongs).toEqual(["pong"]);
      client.close();
    } finally {
      server.stop(true);
    }
    expect(websocket.idleTimeout).toBe(0);
    expect(websocket.sendPings).toBe(false);
    expect(websocket.maxPayloadLength).toBe(MAX_MESSAGE_BYTES);
  });
});
