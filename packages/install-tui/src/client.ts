/**
 * Reads the daemon's setup progress over HTTPS, trusting only the certificate whose SHA-256 is pinned.
 *
 * Bun's fetch skips `checkServerIdentity` when certificate checks are off, so the pin is enforced in two steps: a
 * bare TLS handshake (no request sent) reads the server's certificate and compares its fingerprint; only a match
 * becomes the sole trusted CA for the real requests, which check the fingerprint again.
 */
import { createHash } from "node:crypto";
import { connect, type PeerCertificate } from "node:tls";

import { asSetupState, type SetupState } from "./types";

export interface Server {
  /** `https://127.0.0.1:7443` */
  base: string;
  /** Lowercase hex SHA-256 of the server's leaf certificate (colons and case are ignored). */
  fingerprint: string;
  token: string | null;
}

export class PinError extends Error {
  constructor(readonly seen: string) {
    super(`the server's certificate (${seen.slice(0, 16)}…) is not the pinned one`);
    this.name = "PinError";
  }
}

export const normalize = (fingerprint: string): string => fingerprint.replace(/[^0-9a-f]/gi, "").toLowerCase();

const sha256 = (der: Buffer): string => createHash("sha256").update(der).digest("hex");

function pem(der: Buffer): string {
  const body = der.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

/** The server's certificate as PEM, after checking its fingerprint against the pin. Sends nothing but a handshake. */
export function pinnedCertificate(server: Server, timeoutMs = 5000): Promise<string> {
  const url = new URL(server.base);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, rejectUnauthorized: false, servername: /^[\d.:]+$/.test(host) ? undefined : host });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no TLS answer from ${host}:${port} within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = socket.getPeerCertificate(true) as PeerCertificate | undefined;
      socket.destroy();
      const raw = cert?.raw;
      if (!raw) return reject(new Error("the server sent no certificate"));
      const seen = sha256(raw);
      if (seen !== normalize(server.fingerprint)) return reject(new PinError(seen));
      resolve(pem(raw));
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Fetch options that trust only the pinned certificate. */
function tlsOptions(server: Server, ca: string) {
  const pin = normalize(server.fingerprint);
  return {
    ca,
    checkServerIdentity: (_host: string, cert: PeerCertificate) => (cert.raw && sha256(cert.raw) === pin ? undefined : new PinError(cert.raw ? sha256(cert.raw) : "")),
  };
}

function headers(server: Server, accept: string): Record<string, string> {
  return server.token ? { accept, authorization: `Setup ${server.token}` } : { accept };
}

async function request(server: Server, ca: string, path: string, accept: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`${server.base}${path}`, {
    headers: headers(server, accept),
    signal,
    tls: tlsOptions(server, ca),
  } as RequestInit);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const message = /"message"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    throw new Error(`${path} answered ${response.status}${message ? `: ${message}` : ""}`);
  }
  return response;
}

/** Splits a server-sent-event byte stream into the `data` of each event. */
export class SseParser {
  private buffer = "";
  private data: string[] = [];

  constructor(private readonly onEvent: (data: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.search(/\r\n|\r|\n/);
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      const width = this.buffer.startsWith("\r\n", newline) ? 2 : 1;
      this.buffer = this.buffer.slice(newline + width);
      this.line(line);
      newline = this.buffer.search(/\r\n|\r|\n/);
    }
  }

  private line(line: string): void {
    if (line === "") {
      if (this.data.length > 0) this.onEvent(this.data.join("\n"));
      this.data = [];
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") this.data.push(value);
  }
}

export interface Follower {
  onState: (state: SetupState) => void;
  onLink: (link: "live" | "lost", error: string) => void;
}

/** No bytes for this long (the server sends a keep-alive every 15 s) means the stream is dead. */
const SILENCE_MS = 45_000;
const RETRY_MS = [500, 1000, 2000, 3000];

/**
 * Follows the setup progress: reads `/api/setup/state` once, then streams `/api/setup/events`, reconnecting when the
 * daemon restarts. Returns a function that stops it.
 */
export function follow(server: Server, on: Follower): () => void {
  let stopped = false;
  let attempt = 0;
  let controller: AbortController | null = null;
  let wake: (() => void) | null = null;

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const once = async () => {
    controller = new AbortController();
    const signal = controller.signal;
    const ca = await pinnedCertificate(server);
    const first = await request(server, ca, "/api/setup/state", "application/json", AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    const state = asSetupState(await first.json());
    if (state) on.onState(state);
    on.onLink("live", "");
    attempt = 0;
    const response = await request(server, ca, "/api/setup/events", "text/event-stream", signal);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("the event stream has no body");
    const decoder = new TextDecoder();
    const parser = new SseParser((data) => {
      try {
        const next = asSetupState(JSON.parse(data));
        if (next) on.onState(next);
      } catch {
        // not a progress object
      }
    });
    let watchdog = setTimeout(() => controller?.abort(), SILENCE_MS);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => controller?.abort(), SILENCE_MS);
        parser.push(decoder.decode(value, { stream: true }));
      }
    } finally {
      clearTimeout(watchdog);
    }
    throw new Error("the server closed the event stream");
  };

  void (async () => {
    while (!stopped) {
      try {
        await once();
      } catch (error) {
        if (stopped) return;
        on.onLink("lost", describe(error));
      }
      await pause(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] ?? 3000);
      attempt += 1;
    }
  })();

  return () => {
    stopped = true;
    controller?.abort();
    wake?.();
  };
}

/** A short, human message for a connection failure. */
export function describe(error: unknown): string {
  if (error instanceof PinError) return error.message;
  const text = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code;
  if (code === "ECONNREFUSED" || /ConnectionRefused|ECONNREFUSED/.test(text)) return "connection refused; the server is starting";
  if (/abort/i.test(text)) return "the connection went quiet";
  return text;
}
