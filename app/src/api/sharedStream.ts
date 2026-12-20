// One server-sent event stream per path for all of a person's tabs on this origin.
//
// On HTTP/1.1 (a plain-HTTP or HTTP/1.1-only front), a browser opens at most six connections per host. Every open
// tab holds one per event stream (notifications, plus the module's own events while a module is open). Two or three
// tabs held all six, and every later request queued.
//
// Here one tab, elected with the Web Locks API, holds the stream. It relays whole events over a BroadcastChannel
// to the others. When it stops or closes, the next waiting tab takes the lock and opens the stream again (a reconnect,
// as after a network drop). Over HTTP/2 the tabs' streams share one connection anyway; sharing only lowers
// the number of streams the server holds. Without Web Locks or BroadcastChannel each tab keeps its own stream.
//
// KEEP: the relay protocol below is ours, a few dozen lines on top of the two Web built-ins. No maintained library
// relays a fetch stream between tabs without replacing the app's transport.

import type { Transport } from "./transport";

type StreamFn = Transport["stream"];

/** What a tab needs to share streams: the Web Locks API and BroadcastChannel (or test doubles). */
export interface ShareEnv {
  locks: Pick<LockManager, "request">;
  channel: (name: string) => Pick<BroadcastChannel, "postMessage" | "close" | "addEventListener" | "removeEventListener">;
}

/** Messages on a stream's channel: the leader's whole events, a new tab asking for the greeting, the answer. */
type Message = { kind: "text"; text: string } | { kind: "join"; from: string } | { kind: "greet"; to: string; text: string };

/** The browser's Web Locks and BroadcastChannel, when this is a browser window that has both. */
export function browserShareEnv(): ShareEnv | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks || typeof locks.request !== "function") return null;
  return { locks, channel: (name) => new BroadcastChannel(name) };
}

/** Wraps a stream function so that streams without extra headers are shared by every tab of the origin. */
export function sharedStreams(inner: StreamFn, env: () => ShareEnv | null = browserShareEnv): StreamFn {
  return (path, headers, onText, onEnd) => {
    const share = Object.keys(headers).length === 0 ? env() : null;
    if (!share) return inner(path, headers, onText, onEnd);
    return follow(share, inner, path, onText, onEnd);
  };
}

/** The lock and channel name of a path's shared stream. */
export const streamName = (path: string): string => `omz-stream:${path}`;

let nextId = 0;

function follow(env: ShareEnv, inner: StreamFn, path: string, onText: (text: string) => void, onEnd: (error?: unknown) => void): () => void {
  const name = streamName(path);
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${nextId++}`;
  const channel = env.channel(name);
  const abort = new AbortController();
  const relay = new Relay();
  let done = false;
  let heard = false;
  let lead: { stop: () => void; release: () => void } | null = null;

  const post = (message: Message) => {
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage has no target origin
      channel.postMessage(message);
    } catch {
      // A closed channel (the tab is going away) drops the message.
    }
  };

  const listen = (event: MessageEvent) => {
    const message = event.data as Message;
    if (done || !message || typeof message !== "object") return;
    if (lead) {
      if (message.kind === "join") {
        const greeting = relay.greeting();
        if (greeting) post({ kind: "greet", to: message.from, text: greeting });
      }
      return;
    }
    if (message.kind === "text") {
      heard = true;
      onText(message.text);
    } else if (message.kind === "greet" && message.to === id && !heard) {
      heard = true;
      onText(message.text);
    }
  };
  channel.addEventListener("message", listen);
  post({ kind: "join", from: id });

  const finish = () => {
    done = true;
    abort.abort();
    channel.removeEventListener("message", listen);
    channel.close();
    const held = lead;
    lead = null;
    held?.release();
    return held;
  };

  env.locks
    .request(name, { signal: abort.signal }, () => {
      if (done) return undefined;
      return new Promise<void>((release) => {
        lead = { stop: () => undefined, release };
        const stop = inner(
          path,
          {},
          (text) => {
            if (done) return;
            onText(text);
            const whole = relay.take(text);
            if (whole) post({ kind: "text", text: whole });
          },
          (error) => {
            if (done) return;
            finish();
            onEnd(error);
          },
        );
        if (lead) lead.stop = stop;
        else stop();
      });
    })
    .catch(() => undefined);

  return () => {
    if (done) return;
    finish()?.stop();
  };
}

/** Cuts the leader's text into whole events for the other tabs, and keeps the greeting a new tab needs. */
export class Relay {
  private buffer = "";
  private cr = false;
  private first = true;
  /** Event kinds the server sends first on a connection (notifications' unread count, Docs' `ready`). */
  private greetingKinds = new Set<string>();
  /** The latest event of each greeting kind: what a tab that joins later would have heard on its own connection. */
  private latest = new Map<string, string>();

  /** Feeds text; returns the whole events it completes, comments included, or "". */
  take(text: string): string {
    let chunk = this.cr && text.startsWith("\n") ? text.slice(1) : text;
    this.cr = chunk.endsWith("\r");
    chunk = chunk.replace(/\r\n?/g, "\n");
    this.buffer += chunk;
    const end = this.buffer.lastIndexOf("\n\n");
    if (end < 0) return "";
    const whole = this.buffer.slice(0, end + 2);
    this.buffer = this.buffer.slice(end + 2);
    for (const block of whole.split("\n\n")) {
      const kind = kindOf(block);
      if (kind === null) continue;
      if (this.first) this.greetingKinds.add(kind);
      if (this.greetingKinds.has(kind)) this.latest.set(kind, `${block}\n\n`);
    }
    this.first = false;
    return whole;
  }

  /** The greeting to replay to a tab that joins an open stream, or "". */
  greeting(): string {
    return [...this.latest.values()].join("");
  }
}

/** An event's kind: its `event:` name and its JSON data's `type`; null for a comment or an empty block. */
export function kindOf(block: string): string | null {
  let name = "";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).startsWith(" ") ? line.slice(6) : line.slice(5));
  }
  if (!name && data.length === 0) return null;
  let type = "";
  try {
    const parsed: unknown = JSON.parse(data.join("\n"));
    if (parsed && typeof parsed === "object" && typeof (parsed as { type?: unknown }).type === "string") type = (parsed as { type: string }).type;
  } catch {
    // Not JSON: the event name alone is the kind.
  }
  return `${name || "message"}|${type}`;
}
