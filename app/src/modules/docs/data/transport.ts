// How Docs reaches the server, one way per window. REST and uploads go through the app's own transport
// (api/client.ts: same-origin fetch with the session cookie on the web, the pinned Rust client in the Tauri app).
// The page socket (GET /pages/{id}/live, y-websocket) is the browser's WebSocket on the web and the app's Rust relay
// (docs_ws_open/send/close, frames as base64 over a Tauri Channel) in the Tauri app. The event stream (GET /events,
// server-sent events) rides the app transport's stream on both.

import { activeTransport } from "../../../api/client";
import { isDesktop } from "../host/platform";
import { asConnectError, ConnectError, failure, request, type Method } from "../host/connect";
import type { Attachment } from "./types";

export const API = "/api/v1/docs";

export interface SocketHandlers {
  open(): void;
  message(frame: Uint8Array): void;
  closed(code: number, reason: string): void;
}

export interface RoomSocket {
  send(frame: Uint8Array): void;
  close(): void;
}

/** Opens the live socket of one page (GET /pages/{id}/live, the y-websocket protocol). */
export type SocketFactory = (pageId: string, h: SocketHandlers) => RoomSocket;

export interface StreamHandlers {
  open(): void;
  event(type: string, data: string, id: string | null): void;
  closed(code: number, reason: string): void;
}

/** Opens GET /events (SSE); returns close. */
export type StreamFactory = (h: StreamHandlers, lastId: string | null) => () => void;

export interface UploadMeta {
  name: string;
  type: string;
}

export interface DocsTransport {
  /** `path` is under /api/v1/docs ("/spaces"); resolves the JSON answer, rejects with a ConnectError. */
  request<T>(method: Method, path: string, body?: unknown): Promise<T>;
  /** Attaches the bytes to the page (POST /pages/{id}/attachments, a multipart `file` part). */
  upload(page: string, bytes: Uint8Array, meta: UploadMeta): Promise<Attachment>;
  socket: SocketFactory;
  stream: StreamFactory;
  /** Which way this window talks (for status and tests). */
  kind: "desktop" | "web" | "fake";
}

// The page socket: the browser's own WebSocket

export function sameOriginWs(path: string, loc: Pick<Location, "protocol" | "host"> = location): string {
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${path}`;
}

type WsCtor = new (url: string) => WebSocket;

export const livePath = (base: string, pageId: string) => `${base}/pages/${encodeURIComponent(pageId)}/live?ack=1`;

export function browserSocket(base: string, Ctor: WsCtor = WebSocket): SocketFactory {
  return (pageId, h) => {
    let done = false;
    const end = (code: number, reason: string) => {
      if (done) return;
      done = true;
      h.closed(code, reason);
    };
    let ws: WebSocket;
    try {
      ws = new Ctor(sameOriginWs(livePath(base, pageId)));
      ws.binaryType = "arraybuffer";
    } catch (e) {
      queueMicrotask(() => end(1006, e instanceof Error ? e.message : String(e)));
      return { send() {}, close() {} };
    }
    ws.addEventListener("open", () => !done && h.open());
    ws.addEventListener("message", (ev) => !done && ev.data instanceof ArrayBuffer && h.message(new Uint8Array(ev.data)));
    ws.addEventListener("close", (ev) => end(ev.code || 1006, ev.reason || "the connection dropped"));
    ws.addEventListener("error", () => {
      // A close event follows with the code.
    });
    return {
      send: (f) => ws.readyState === 1 && ws.send(f as Uint8Array<ArrayBuffer>),
      close: () => {
        if (done) return;
        done = true;
        try {
          ws.close(1000, "closed");
        } catch {
          // Already closing.
        }
      },
    };
  };
}

// The page socket in the Tauri app: the Rust relay

export type Invoke = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
/** A Tauri Channel: Rust calls `onmessage` with each event. */
export interface EventChannel<T> {
  onmessage: (event: T) => void;
}
export type ChannelCtor = new <T>() => EventChannel<T>;

const tauriInvoke: Invoke = (cmd, args) => import("@tauri-apps/api/core").then(({ invoke }) => invoke(cmd, args));
const tauriChannel = (): Promise<ChannelCtor> => import("@tauri-apps/api/core").then(({ Channel }) => Channel as unknown as ChannelCtor);

export const toB64 = (u: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
export const fromB64 = (b: string): Uint8Array => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));

/** One relay event: `open`, then any number of `message`, then one `closed` (a refused upgrade: 4000 + status). */
export interface WsEvent {
  socket: string;
  kind: "open" | "message" | "closed";
  b64?: string;
  code?: number;
  reason?: string;
}

let seq = 0;
const newId = (p: string) => `${p}${Date.now().toString(36)}${(++seq).toString(36)}`;

/** Frames queue while a send is in flight and go together next, so they reach Rust in order; `drained` waits for them. */
function sender(socket: string, invoke: Invoke, ready: Promise<unknown>) {
  let queue: string[] = [];
  let busy = ready;
  let waiting = false;
  const send = (b64: string) => {
    queue.push(b64);
    if (waiting) return;
    waiting = true;
    busy = busy.then(() => {
      const frames = queue;
      queue = [];
      waiting = false;
      return invoke("docs_ws_send", { socket, frames }).catch(() => {});
    });
  };
  return { send, drained: () => busy };
}

export function tauriSocket(invoke: Invoke = tauriInvoke, channel: () => Promise<ChannelCtor> = tauriChannel): SocketFactory {
  return (pageId, h) => {
    const socket = newId("ds");
    let ended = false;
    let closed = false;
    const end = (code: number, reason: string) => {
      if (ended) return;
      ended = true;
      if (!closed) h.closed(code, reason);
    };
    const on = (ev: WsEvent) => {
      if (ended || closed || ev.socket !== socket) return;
      if (ev.kind === "open") h.open();
      else if (ev.kind === "message") {
        if (ev.b64) h.message(fromB64(ev.b64));
      }
      else end(ev.code ?? 1006, ev.reason ?? "");
    };
    const opened = channel().then((Channel) => {
      const ch = new Channel<WsEvent>();
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- a Tauri Channel has no addEventListener
      ch.onmessage = on;
      return invoke("docs_ws_open", { socket, page: pageId, channel: ch });
    });
    opened.catch((e) => end(1006, asConnectError(e).message));
    const out = sender(socket, invoke, opened.catch(() => {}));
    return {
      send: (f) => !closed && !ended && out.send(toB64(f)),
      close: () => {
        if (closed) return;
        closed = true;
        // Frames already handed over go out before the close.
        void opened.then(() => out.drained()).then(() => invoke("docs_ws_close", { socket })).catch(() => {});
      },
    };
  };
}

// The event stream: the app transport's stream

/** The event types the server sends (named events, plus "message"). */
export const EVENT_TYPES = ["message", "ready", "docs", "resync"] as const;

/** Incremental `text/event-stream` parser that keeps each event's type and id (api/sse.ts keeps only the data). */
export function eventParser(on: (type: string, data: string, id: string | null) => void): (chunk: string) => void {
  let buffer = "";
  let type = "";
  let data: string[] = [];
  let lastId: string | null = null;
  return (chunk) => {
    buffer += chunk;
    for (let nl = buffer.search(/\r\n|\r|\n/); nl >= 0; nl = buffer.search(/\r\n|\r|\n/)) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + (buffer.startsWith("\r\n", nl) ? 2 : 1));
      if (line === "") {
        if (data.length) on(type || "message", data.join("\n"), lastId);
        type = "";
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const raw = colon < 0 ? "" : line.slice(colon + 1);
      const value = raw.startsWith(" ") ? raw.slice(1) : raw;
      if (field === "data") data.push(value);
      else if (field === "event") type = value;
      else if (field === "id" && !value.includes("\0")) lastId = value;
    }
  };
}

/** GET /events through the app transport (no replay, API.md §3: after a reconnect the server says `ready`). */
export function transportStream(base: string, stream = () => activeTransport().stream): StreamFactory {
  return (h, lastId) => {
    let done = false;
    let opened = false;
    const parse = eventParser((type, data, id) => {
      if (done) return;
      if (!opened) {
        opened = true;
        h.open();
      }
      h.event(type, data, id);
    });
    const headers: Record<string, string> = lastId ? { "Last-Event-ID": lastId } : {};
    const stop = stream()(
      `${base}/events`,
      headers,
      (text) => {
        if (done) return;
        // The first bytes (a comment or `ready`) mean the stream is up.
        if (!opened) {
          opened = true;
          h.open();
        }
        parse(text);
      },
      (error) => {
        if (done) return;
        done = true;
        h.closed(1006, error ? asConnectError(error).message : "the event stream ended");
      },
    );
    return () => {
      done = true;
      stop();
    };
  };
}

// REST and uploads

/** Paths starting `__root__` are server routes outside /docs (people by id). */
export const ROOT = "__root__";

function restRequest<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const full = path.startsWith(ROOT) ? path.slice(ROOT.length) : `${API}${path}`;
  return request("docs", method, full, body).then((r) => r.body as T);
}

/** 64 MiB over a slow link takes a while; JSON calls keep their 20 s. */
const UPLOAD_MS = 180_000;
/** A form field's filename as browsers write it: UTF-8, with `"`, CR and LF percent-encoded. */
const fileName = (name: string) => (name.slice(0, 255) || "file").replaceAll('"', "%22").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const headerType = (type: string) => (/^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream");

/** `multipart/form-data` with one `file` part, the body docs.attachment_upload reads. */
export function uploadForm(bytes: Uint8Array, meta: UploadMeta, boundary = `----omz${crypto.randomUUID().replaceAll("-", "")}`): { type: string; body: Uint8Array } {
  const utf8 = new TextEncoder();
  const head = utf8.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName(meta.name)}"\r\nContent-Type: ${headerType(meta.type)}\r\n\r\n`);
  const tail = utf8.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return { type: `multipart/form-data; boundary=${boundary}`, body };
}

/** The file as a multipart form through the app transport (the session cookie on the web, the profile's Bearer in the app). */
export function transportUpload(base: string, send = () => activeTransport().request): DocsTransport["upload"] {
  return async (page, bytes, meta) => {
    const t0 = Date.now();
    const form = uploadForm(bytes, meta);
    const headers = { Accept: "application/json", "Content-Type": form.type };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConnectError({ code: "timeout", message: "The file didn't upload", hint: "Check your connection, then try again.", ms: Date.now() - t0 })), UPLOAD_MS);
    });
    try {
      const res = await Promise.race([send()("POST", `${base}/pages/${encodeURIComponent(page)}/attachments`, headers, form.body), late]);
      const text = new TextDecoder().decode(res.body);
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON.
      }
      if (res.status < 200 || res.status >= 300) throw failure(res.status, body, Date.now() - t0, "POST");
      return body as Attachment;
    } catch (e) {
      if (e instanceof ConnectError) throw e;
      throw new ConnectError({ code: "network", message: "The file didn't upload", hint: "Check your connection, then try again.", ms: Date.now() - t0 });
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The transport for this window. */
export function liveTransport(): DocsTransport {
  return {
    kind: isDesktop ? "desktop" : "web",
    request: restRequest,
    upload: transportUpload(API),
    socket: isDesktop ? tauriSocket() : browserSocket(API),
    stream: transportStream(API),
  };
}

