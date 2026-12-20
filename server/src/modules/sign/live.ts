// Live updates for the app's open Sign screens.
// `GET /api/v1/sign/events` streams server-sent events naming the document that changed, so a screen loads it again.
// It is not an operation, since MCP and the CLI do not stream.
// Each person hears only about their own documents.

import type { Context } from "hono";

import { actorOf, jsonText, logger, OmzError, type OmzEnv } from "../../core/index.ts";
import { READ } from "./perms.ts";
import type { Caller } from "./api.ts";
import { forgetWaiting } from "./waiting.ts";

export const PATH = "/api/v1/sign/events";
const BUFFER = 256;
const LAGGED = "lagged";
/** axum's default keep-alive: an empty comment after 15 s without an event. */
const KEEP_ALIVE_MS = 15_000;
const KEEP_ALIVE_FRAME = ":\n\n";

const log = logger("omz_sign::live");

/** One change to a document. On the wire only `document_id`, `recipient_id` and `actor_name`. */
export interface Change {
  /** `document.created|updated|sent|viewed|signed|completed|declined|voided|deleted`; not serialized. */
  kind: string;
  document_id: string;
  recipient_id: string | null;
  actor_name: string | null;
  /** Whose document it is; not serialized. */
  owner: string;
}

/** `Change::new`: a change the caller made to their own document. */
export function changeNew(kind: string, document: number | bigint, caller: Caller): Change {
  return {
    kind,
    document_id: document.toString(),
    recipient_id: null,
    actor_name: caller.me().name,
    owner: caller.person,
  };
}

/** The change as serde writes it: the skipped fields left out, in field order. */
export function changeData(change: Change): string {
  return jsonText({
    document_id: change.document_id,
    recipient_id: change.recipient_id,
    actor_name: change.actor_name,
  });
}

/** One open stream's place in the channel, as a tokio broadcast receiver with room for `BUFFER` changes. */
class Receiver {
  readonly queue: Change[] = [];
  missed = 0;
  closed = false;
  wake: (() => void) | null = null;

  push(change: Change): void {
    if (this.queue.length >= BUFFER) {
      this.queue.shift();
      this.missed += 1;
    }
    this.queue.push(change);
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

const RECEIVERS = new Set<Receiver>();

/** Tells every open stream of the document's owner. */
export function publish(change: Change): void {
  // A changed document may join or leave someone's list of documents to sign.
  forgetWaiting();
  if (RECEIVERS.size === 0) {
    log.debug("no Sign screen is open");
    return;
  }
  for (const receiver of RECEIVERS) receiver.push(change);
}

/** One SSE frame as axum writes it: `event: <name>\ndata: <data>\n\n`. */
export function frame(name: string, data: string): string {
  return `event: ${name}\ndata: ${data.replace(/[\r\n]/gu, "$&data: ")}\n\n`;
}

function event(change: Change): string {
  return frame(change.kind, changeData(change));
}

/** The next frame for `person`, or `null` once `KEEP_ALIVE_MS` passed without one. */
function next(receiver: Receiver, person: string, waitMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const look = (): void => {
      if (receiver.closed) {
        finish(null);
        return;
      }
      if (receiver.missed > 0) {
        const missed = receiver.missed;
        receiver.missed = 0;
        finish(frame(LAGGED, missed.toString()));
        return;
      }
      for (;;) {
        const change = receiver.queue.shift();
        if (change === undefined) break;
        if (change.owner === person) {
          finish(event(change));
          return;
        }
      }
      receiver.wake = look;
    };
    const finish = (value: string | null): void => {
      if (timer !== null) clearTimeout(timer);
      receiver.wake = null;
      resolve(value);
    };
    timer = setTimeout(() => finish(null), Math.max(0, waitMs));
    look();
  });
}

/** The stream of `person`'s changes, with axum's default keep-alive. */
export function changes(person: string): ReadableStream<Uint8Array> {
  const receiver = new Receiver();
  RECEIVERS.add(receiver);
  const encoder = new TextEncoder();
  let last = Date.now();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const text = await next(receiver, person, KEEP_ALIVE_MS - (Date.now() - last));
        if (receiver.closed) return;
        last = Date.now();
        controller.enqueue(encoder.encode(text ?? KEEP_ALIVE_FRAME));
      },
      cancel() {
        RECEIVERS.delete(receiver);
        receiver.closed = true;
        const wake = receiver.wake;
        receiver.wake = null;
        wake?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/** What [`eventsFor`] needs of the caller. */
export interface StreamActor {
  require(permission: string): void;
  person(): string | null | undefined;
}

/** `GET /api/v1/sign/events` for `actor`, with `sign:read`. */
export function eventsFor(actor: StreamActor): Response {
  actor.require(READ);
  const person = actor.person();
  if (person === null || person === undefined) throw OmzError.unauthorized();
  return new Response(changes(person), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

/** `GET /api/v1/sign/events`, with `sign:read`. */
export function events(c: Context<OmzEnv>): Response {
  return eventsFor(actorOf(c));
}
