/**
 * `drive.events`: a server-sent event stream per person. A change made through OMZ reaches the people it names
 * and everyone whose open screen shows its drive, so open folders reload. A person "watches" a drive while they
 * have it open. Nothing is sent when nothing changes, apart from a comment line every 25 seconds.
 */

import type { Context } from "hono";

import { OmzError, type OmzEnv, actorOf } from "../../core/index.ts";
import { type DriveChange, READ } from "./model.ts";

export const PATH = "/api/v1/drive/events";
const KEEP_ALIVE_MS = 25_000;
const KEEP_ALIVE = ": keep-alive\n\n";
/** Changes a slow stream may fall behind by before the oldest go. */
const BUFFER = 64;

interface Stream {
  person: string;
  queue: DriveChange[];
  wake: (() => void) | null;
  closed: boolean;
}

const STREAMS = new Set<Stream>();
/** Drives each person has open, by person. */
const WATCHING = new Map<string, Set<string>>();

/** Notes that `person` has `driveId` open, so its changes reach them. */
export function watch(person: string, driveId: string): void {
  let drives = WATCHING.get(person);
  if (drives === undefined) {
    drives = new Set();
    WATCHING.set(person, drives);
  }
  if (drives.size > 100) drives.clear();
  drives.add(driveId);
}

/** Sends `change` to the people named and to everyone watching its drive. */
export function publish(change: DriveChange, people: readonly string[] = []): void {
  for (const stream of STREAMS) {
    const watching = change.drive_id !== null && (WATCHING.get(stream.person)?.has(change.drive_id) ?? false);
    if (!watching && !people.includes(stream.person)) continue;
    if (stream.queue.length >= BUFFER) stream.queue.shift();
    stream.queue.push(change);
    const wake = stream.wake;
    stream.wake = null;
    wake?.();
  }
}

/** One SSE frame. */
export function frame(change: DriveChange): string {
  return `event: change\ndata: ${JSON.stringify(change)}\n\n`;
}

function next(stream: Stream, waitMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (value: string | null): void => {
      clearTimeout(timer);
      stream.wake = null;
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), Math.max(0, waitMs));
    const look = (): void => {
      if (stream.closed) return finish(null);
      const change = stream.queue.shift();
      if (change !== undefined) return finish(frame(change));
      stream.wake = look;
    };
    look();
  });
}

/** The open stream of `person`'s changes. */
export function changes(person: string): ReadableStream<Uint8Array> {
  const stream: Stream = { person, queue: [], wake: null, closed: false };
  STREAMS.add(stream);
  const encoder = new TextEncoder();
  let last = Date.now();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const text = await next(stream, KEEP_ALIVE_MS - (Date.now() - last));
        if (stream.closed) return;
        last = Date.now();
        controller.enqueue(encoder.encode(text ?? KEEP_ALIVE));
      },
      cancel() {
        STREAMS.delete(stream);
        stream.closed = true;
        const wake = stream.wake;
        stream.wake = null;
        wake?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/** How many streams are open; for tests. */
export function openStreams(): number {
  return STREAMS.size;
}

/** `GET /api/v1/drive/events`, with `drive:read`. */
export function events(c: Context<OmzEnv>): Response {
  const actor = actorOf(c);
  actor.require(READ);
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  return new Response(changes(person), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}
