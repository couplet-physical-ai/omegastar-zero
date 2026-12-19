//! WebSocket routes, as axum's `WebSocketUpgrade` (tungstenite) behaved:
//! - no idle timeout and no pings of the server's own (`idleTimeout: 0`, `sendPings: false`); pings from the
//!   peer are answered with pongs automatically, as tungstenite did;
//! - messages up to 64 MiB (tungstenite's `max_message_size`); modules enforce smaller limits themselves, so
//!   they can close with 1009 as the Rust handlers did;
//! - ping and pong frames reach the route's events as `onPing(data)` / `onPong(data)` (liveness checks), and
//!   Bun's `drain` (send buffer emptied after backpressure) as `onDrain()`.
//!
//! A route: `app.get(path, upgradeWebSocket((c) => ({ onOpen, onMessage, onClose, onPing, onPong })))`. Every
//! `Bun.serve` that serves such routes passes [`websocket`] and `{ server, peer, … }` as the Hono env.

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { Context } from "hono";
import { websocket as honoWebsocket } from "hono/bun";
import { defineWebSocketHelper } from "hono/ws";

import { VERSION } from "./version.ts";

/// tungstenite's default `max_message_size` (64 MiB).
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/// Ping/pong callbacks a route may add to Hono's WebSocket events.
export interface PingEvents {
  onPing?: (data: Uint8Array) => void;
  onPong?: (data: Uint8Array) => void;
  /// The socket's send buffer emptied after `send` returned -1 (backpressure), as Bun's `drain`.
  onDrain?: () => void;
}

type Data = { events?: PingEvents } | undefined;

function bytes(data: Buffer | Uint8Array | ArrayBuffer | undefined): Uint8Array {
  if (data === undefined) return new Uint8Array();
  return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/// The handler `Bun.serve({ websocket })` takes: Hono's, plus ping/pong forwarding and tungstenite's limits.
export const websocket: WebSocketHandler<never> = {
  ...(honoWebsocket as unknown as WebSocketHandler<never>),
  ping(ws: ServerWebSocket<never>, data: Buffer) {
    (ws.data as Data)?.events?.onPing?.(bytes(data));
  },
  pong(ws: ServerWebSocket<never>, data: Buffer) {
    (ws.data as Data)?.events?.onPong?.(bytes(data));
  },
  drain(ws: ServerWebSocket<never>) {
    (ws.data as Data)?.events?.onDrain?.();
  },
  idleTimeout: 0,
  sendPings: false,
  maxPayloadLength: MAX_MESSAGE_BYTES,
};

/// What a listener may add to the Hono env: the headers the layers around the router would put on the `101`
/// (axum ran the upgrade response through every layer; Bun writes the `101` itself), and the request's HTTP
/// version.
export interface UpgradeEnv {
  server?: Server<unknown>;
  upgradeHeaders?: () => Record<string, string>;
  httpVersion?: HttpVersion;
}

/// A request's HTTP version, as `http::Version` prints it.
export type HttpVersion = "HTTP/1.1" | "HTTP/2.0";
export const HTTP_1_1: HttpVersion = "HTTP/1.1";
export const HTTP_2: HttpVersion = "HTTP/2.0";

/// The HTTP version the listener reports in the env; HTTP/1.1 when it says nothing (an in-process call).
export function httpVersion(c: Context): HttpVersion {
  const env = c.env as UpgradeEnv | undefined;
  return env !== undefined && env !== null && env.httpVersion === HTTP_2 ? HTTP_2 : HTTP_1_1;
}

/// axum's `WebSocketUpgrade` rejection of an HTTP/2 request: 405 unless it is a `CONNECT`, else 400 for the
/// missing `:protocol` (the server never enabled extended CONNECT, so no request carries one). Null over HTTP/1.1.
export function http2Rejection(c: Context): Response | null {
  if (httpVersion(c) !== HTTP_2) return null;
  const [status, text] =
    c.req.method === "CONNECT"
      ? [400, "`:protocol` pseudo-header did not include 'websocket'"]
      : [405, "Request method must be `CONNECT`"];
  return new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/// The headers a `101 Switching Protocols` from the main router carries: the version stamp, plus whatever the
/// listener's env adds (`x-omz-public-url` from the hostnames front).
export function upgradeHeaders(c: Context): Record<string, string> {
  const env = (c.env ?? {}) as UpgradeEnv;
  return { "x-omz-version": VERSION, ...env.upgradeHeaders?.() };
}

function bunServer(c: Context): Server<unknown> | undefined {
  const env = c.env as UpgradeEnv | Server<unknown> | undefined;
  if (env === undefined || env === null) return undefined;
  return "server" in env && env.server !== undefined ? env.server : (env as Server<unknown>);
}

/// Registers a WebSocket route: Hono's helper (same `ws.data` shape: `{ events, url, protocol }`), whose `101`
/// also carries [`upgradeHeaders`]. The events may carry `onPing`/`onPong`. An HTTP/2 request gets axum's
/// rejection ([`http2Rejection`]).
export const upgradeWebSocket = defineWebSocketHelper((c, events) => {
  const rejected = http2Rejection(c);
  if (rejected !== null) return rejected;
  const server = bunServer(c);
  if (server === undefined || typeof server.upgrade !== "function") {
    throw new TypeError("env has to include the 2nd argument of fetch.");
  }
  const upgraded = server.upgrade(c.req.raw, {
    data: {
      events,
      url: new URL(c.req.url),
      protocol: c.req.header("sec-websocket-protocol")?.split(",")[0]?.trim() ?? "",
    },
    headers: upgradeHeaders(c),
  });
  return upgraded ? new Response(null) : undefined;
});
