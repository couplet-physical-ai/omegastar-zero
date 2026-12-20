//! A server process for the listener tests.
//! It serves the listening sockets passed to it the way systemd passes the stored ones.
//! They are fds from 3, named in `LISTEN_PID`, `LISTEN_FDS` and `LISTEN_FDNAMES`.
//!
//! The first argument lists the listeners as JSON, each `{ "ip": "127.0.0.1", "port": 7000, "name": "one" }`.
//! A TLS listener also has `"tls"`, a certificate and key in PEM.
//! Each answers `GET /peer` with its name and the request's peer.
//!
//! Commands come as lines on stdin.
//! `serve` starts the listeners and prints `ready`, or `failed` and the error.
//! `take <ip> <port>` prints the fd that a listener on that address and port takes, or `none`.
//! `close-unclaimed` closes the stored sockets no listener took and prints `closed`.
//! The end of stdin drains the listeners, and the process ends.

import { createInterface } from "node:readline";

import { Hono } from "hono";

import { type OmzEnv, SocketAddr } from "../../core/index.ts";
import { closeUnclaimedSockets, Handle, inheritedSockets, type PemPair, serveOn, type ServeEnv, takeInherited } from "../listen.ts";
import { pinnedTls } from "../listen-testing.ts";

interface Wanted {
  ip: string;
  port: number;
  name: string;
  tls?: PemPair;
}

const wanted = JSON.parse(process.argv[2] ?? "[]") as Wanted[];
// The server reads the sockets as it starts; the variables then leave the environment.
inheritedSockets();
const handles: Handle[] = [];
const served: Promise<void>[] = [];

function named(name: string): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/peer", (c) => c.json({ name, peer: (c.env as ServeEnv).peer ?? null }));
  return app;
}

async function serve(): Promise<string> {
  try {
    for (const one of wanted) {
      const handle = new Handle();
      handles.push(handle);
      const tls = one.tls === undefined ? undefined : pinnedTls(one.tls);
      const running = serveOn(SocketAddr.of(one.ip, one.port), named(one.name), { handle, tls });
      served.push(running);
      await Promise.race([handle.listening(), running.then(() => Promise.reject(new Error(`${one.name} ended`)))]);
    }
    return "ready";
  } catch (error) {
    return `failed ${error instanceof Error ? error.message : String(error)}`;
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const [command = "", ip = "", port = ""] = line.split(" ");
  if (command === "serve") process.stdout.write(`${await serve()}\n`);
  if (command === "take") process.stdout.write(`${takeInherited(SocketAddr.of(ip, Number(port))) ?? "none"}\n`);
  if (command === "close-unclaimed") {
    await closeUnclaimedSockets();
    process.stdout.write("closed\n");
  }
}
for (const handle of handles) handle.drain(1000);
await Promise.allSettled(served);
process.exit(0);
