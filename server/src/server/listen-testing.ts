//! Helpers for the listener tests: self-signed certificates, a ClientHello reader with setup's rules, a TLS
//! identity holding one certificate, an HTTP/2 client (node:http2) and a raw HTTP/1.1 client, with every wait bounded.

import { readFileSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";

import type { ClientHelloInfo, PemPair, Tls } from "./listen.ts";

/// A self-signed certificate for `name` in `dir`, made with openssl.
export function makeCert(dir: string, name: string): PemPair {
  const key = join(dir, `${name}.key`);
  const cert = join(dir, `${name}.crt`);
  const made = Bun.spawnSync(
    [
      "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", key, "-out", cert, "-days", "2", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`,
    ],
    { stdout: "ignore", stderr: "pipe", timeout: 20_000 },
  );
  if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
  return { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
}

/// The SNI and ALPN of a TLS ClientHello, as setup's `parseClientHello` reads them for these tests: the name
/// lowercased, an address dropped, an invalid name flagged.
export function parseClientHello(buf: Uint8Array): ClientHelloInfo | "incomplete" | null {
  if (buf.length < 5) return "incomplete";
  if (buf[0] !== 0x16) return null;
  const length = ((buf[3] ?? 0) << 8) | (buf[4] ?? 0);
  if (buf.length < 5 + length) return "incomplete";
  const view = Buffer.from(buf.subarray(5, 5 + length));
  if (view[0] !== 0x01) return null;
  let at = 4 + 2 + 32;
  at += 1 + view.readUInt8(at);
  at += 2 + view.readUInt16BE(at);
  at += 1 + view.readUInt8(at);
  const hello: ClientHelloInfo = { alpn: [] };
  if (at + 2 > view.length) return hello;
  const end = at + 2 + view.readUInt16BE(at);
  at += 2;
  while (at + 4 <= end) {
    const type = view.readUInt16BE(at);
    const size = view.readUInt16BE(at + 2);
    const body = view.subarray(at + 4, at + 4 + size);
    if (type === 0 && body.length > 5) {
      const name = body.subarray(5, 5 + body.readUInt16BE(3)).toString();
      if (net.isIP(name) === 0) {
        if (/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/i.test(name)) hello.serverName = name.toLowerCase();
        else hello.invalidServerName = true;
      }
    }
    if (type === 16) {
      for (let i = 2; i < body.length; ) {
        const n = body.readUInt8(i);
        hello.alpn.push(body.subarray(i + 1, i + 1 + n).toString());
        i += 1 + n;
      }
    }
    at += 4 + size;
  }
  return hello;
}

/// A TLS identity that serves `pair` to every hello and takes no ACME challenge.
export function pinnedTls(pair: PemPair): Tls {
  return {
    parseClientHello,
    resolver: {
      resolve: () => pair,
      sniTable: () => ({ fallback: pair, names: [] }),
      onChange: () => () => {},
      answerAcme: () => false,
    },
  };
}

/// Settles with `work`, or fails once `ms` have passed, naming `what`.
export async function bounded<T>(work: Promise<T>, what: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: nothing within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/// An HTTP/2 connection to the TLS listener on `port`, as a browser makes it (ALPN `h2`, `http/1.1`).
export async function h2Connect(port: number, servername?: string): Promise<http2.ClientHttp2Session> {
  // Test helper only: the listener under test serves a self-signed certificate, so the client takes any.
  const session = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false, servername });
  const connected = new Promise<void>((resolve, reject) => {
    session.once("connect", () => resolve());
    session.once("error", reject);
  });
  session.on("error", () => {});
  await bounded(connected, "HTTP/2 connection");
  return session;
}

/// An HTTP/2 answer: the status, the headers and the body.
export interface H2Answer {
  status: number;
  headers: http2.IncomingHttpHeaders;
  body: string;
}

/// One HTTP/2 request on `session`.
export function h2Request(
  session: http2.ClientHttp2Session,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; ms?: number } = {},
): Promise<H2Answer> {
  const method = init.method ?? "GET";
  const stream = session.request({ ":method": method, ":path": path, ...init.headers });
  const answered = new Promise<H2Answer>((resolve, reject) => {
    let headers: http2.IncomingHttpHeaders = {};
    let body = "";
    stream.setEncoding("utf8");
    stream.on("response", (got) => {
      headers = got;
    });
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => resolve({ status: Number(headers[":status"]), headers, body }));
    stream.on("error", reject);
  });
  stream.end(init.body);
  return bounded(answered, `HTTP/2 ${method} ${path}`, init.ms);
}

/// An event stream over HTTP/2, once its first event has arrived.
export async function h2Events(session: http2.ClientHttp2Session, path = "/events"): Promise<http2.ClientHttp2Stream> {
  const stream = session.request({ ":path": path });
  stream.on("error", () => {});
  await bounded(new Promise((resolve) => stream.once("data", resolve)), `the first event of ${path}`);
  return stream;
}

/// Fires when `session` gets a GOAWAY.
export function goaway(session: http2.ClientHttp2Session): Promise<void> {
  return new Promise((resolve) => session.once("goaway", () => resolve()));
}

/// One HTTP/1.1 request over TLS with `headers` written as they are, where `fetch` would trim them.
/// Gives the status, the content type and the body.
export function h1Request(
  port: number,
  path: string,
  headers: [string, string][],
): Promise<{ status: number; type: string | undefined; body: string }> {
  const answered = new Promise<{ status: number; type: string | undefined; body: string }>((resolve, reject) => {
    // Test helper only: the listener under test serves a self-signed certificate, so the client takes any.
    const socket = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => {
      const lines = headers.map(([name, value]) => `${name}:${value}\r\n`).join("");
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${lines}\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf("\r\n\r\n");
      const head = raw.subarray(0, split).toString("latin1");
      let body: Buffer = raw.subarray(split + 4);
      if (/^transfer-encoding: chunked/im.test(head)) body = unchunked(body);
      const type = /^content-type: (.*)$/im.exec(head)?.[1]?.trim();
      resolve({ status: Number(head.split(" ")[1]), type, body: body.toString("utf8") });
    });
    socket.on("error", reject);
  });
  return bounded(answered, `HTTP/1.1 GET ${path}`);
}

function unchunked(body: Buffer): Buffer {
  const parts: Buffer[] = [];
  let rest: Buffer = body;
  for (;;) {
    const line = rest.indexOf("\r\n");
    const size = Number.parseInt(rest.subarray(0, Math.max(line, 0)).toString("latin1"), 16);
    if (line < 0 || !(size > 0)) return Buffer.concat(parts);
    parts.push(rest.subarray(line + 2, line + 2 + size));
    rest = rest.subarray(line + 2 + size + 2);
  }
}
