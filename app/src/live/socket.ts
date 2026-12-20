// A live room's socket, one way per window. On the web it is the browser's WebSocket. In the Tauri app (desktop
// and phone) it is the app's Rust relay (docs_ws_open/send/close, frames as base64 over a Tauri Channel),
// which holds the pinned connection and the profile's credential. Each module names its room's path; the frames
// are the same.

/** What a failed relay call says: the Rust error's message, a thrown Error's, or the value itself. */
function failureText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "code" in e && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

export interface SocketHandlers {
  open(): void;
  message(frame: Uint8Array): void;
  closed(code: number, reason: string): void;
}

export interface RoomSocket {
  send(frame: Uint8Array): void;
  close(): void;
}

/** Opens the live socket of one room (the y-websocket protocol). */
export type SocketFactory = (roomId: string, h: SocketHandlers) => RoomSocket;

export function sameOriginWs(path: string, loc: Pick<Location, "protocol" | "host"> = location): string {
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${path}`;
}

type WsCtor = new (url: string) => WebSocket;

/** The browser's WebSocket to the server's own origin, at `path(roomId)` (with its query). */
export function browserSocketAt(path: (roomId: string) => string, Ctor: WsCtor = WebSocket): SocketFactory {
  return (roomId, h) => {
    let done = false;
    const end = (code: number, reason: string) => {
      if (done) return;
      done = true;
      h.closed(code, reason);
    };
    let ws: WebSocket;
    try {
      ws = new Ctor(sameOriginWs(path(roomId)));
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

// The room socket in the Tauri app: the Rust relay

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
/**
 * A relay frame's bytes, read with a plain loop over the decoded text.
 * Uint8Array.from with a map function calls the function once for each byte.
 * For a 3.7 MB room state that took about 300 ms on V8 and 40 ms on JavaScriptCore.
 */
export const fromB64 = (b: string): Uint8Array => {
  const text = atob(b);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
};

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

/** What `docs_ws_open` gets for a room besides the socket id and channel. Docs pages send `{ page }`. Other rooms
 *  also send `path`, the room's server path with its query, which the relay connects to instead of the page's. */
export type RelayRoom = (roomId: string) => Record<string, unknown>;

export function tauriRelay(room: RelayRoom, invoke: Invoke = tauriInvoke, channel: () => Promise<ChannelCtor> = tauriChannel): SocketFactory {
  return (roomId, h) => {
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
      return invoke("docs_ws_open", { socket, ...room(roomId), channel: ch });
    });
    opened.catch((e) => end(1006, failureText(e)));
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
