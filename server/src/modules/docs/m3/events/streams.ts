/**
 * The live streams of one server and the dispatcher that feeds them.
 * Each event costs one visibility query over every stream's reader.
 * Its frame then goes into the queue of each stream that may hear it.
 */

import { type AppState, jsonText, logger, OmzError } from "../../../../core/index.ts";
import { Level } from "../../caller.ts";
import { type DocsEvent, events } from "../../events.ts";
import { hub, type Stopping } from "../../hub.ts";
import { type MpscReceiver, type MpscSender, mpsc, Notify } from "../../sync.ts";
import { hidden, Item, type Levels, levels, type Reader, rechecks, Seen, Target, Wire, wire } from "./filter.ts";

const log = logger("omz_docs::m3::events::streams");

/** Live streams one person may hold. */
export const MAX_STREAMS_PER_PERSON = 5;
/** Live streams one server holds. */
export const MAX_STREAMS = 10_000;
/** Frames queued per stream; a stream further behind is told to `resync`. */
export const QUEUE = 256;

/** Pages and spaces a stream remembers being told about (oldest out): `access` frames go only to those. */
export const TOLD_CAP = 1024;

const I32_MAX = 2147483647;

/** What a stream was told about, with the level it had then (bounded, oldest out). */
export class Told {
  readonly level = new Map<string, [number, number]>();
  /** seq → id; seqs only grow, so insertion order is the BTreeMap's order. */
  readonly order = new Map<number, string>();
  seq = 0;

  get(id: string): number | null {
    const found = this.level.get(id);
    return found === undefined ? null : found[0];
  }

  remember(id: string, level: number): void {
    this.forget(id);
    this.seq += 1;
    this.level.set(id, [level, this.seq]);
    this.order.set(this.seq, id);
    while (this.level.size > TOLD_CAP) {
      const first = this.order.entries().next();
      if (first.done === true) {
        break;
      }
      const [seq, old] = first.value;
      this.order.delete(seq);
      this.level.delete(old);
    }
  }

  /** Every id the stream was told about. */
  ids(): string[] {
    return [...this.level.keys()];
  }

  forget(id: string): void {
    const found = this.level.get(id);
    if (found !== undefined) {
      this.level.delete(id);
      this.order.delete(found[1]);
    }
  }

  /** Forgets everything: after a failed re-check nothing told may be trusted by a later purge or access frame. */
  clear(): void {
    this.level.clear();
    this.order.clear();
  }
}

/** One live stream as the dispatcher sees it. */
export class Sub {
  readonly person: string;
  #keys: readonly string[];
  readonly tx: MpscSender<string>;
  #lagged = false;
  readonly #woken = new Notify();
  readonly #told = new Told();

  constructor(person: string, keys: readonly string[], tx: MpscSender<string>) {
    this.person = person;
    this.#keys = [...keys];
    this.tx = tx;
  }

  reader(): Reader {
    return { person: this.person, keys: this.#keys };
  }

  /** New principal keys (the stream re-resolved its credential); the next event is decided with them. */
  setKeys(keys: readonly string[]): void {
    this.#keys = [...keys];
  }

  told(): Told {
    return this.#told;
  }

  /** Queues one frame; never waits. A full queue marks the stream lagged, and nothing queues until it resyncs. */
  push(data: string): void {
    if (this.#lagged) {
      return;
    }
    if (this.tx.trySend(data) === "full") {
      this.lag();
    }
  }

  /** True once: the stream fell behind and its next frame is `resync`. */
  takeLag(): boolean {
    const was = this.#lagged;
    this.#lagged = false;
    return was;
  }

  /** Resolves when the stream is marked lagged. */
  async woken(): Promise<void> {
    await this.#woken.notified();
  }

  /** Marks the stream lagged and wakes it (crate-private in Rust: the dispatcher's `lag_all` calls it). */
  lag(): void {
    this.#lagged = true;
    this.#woken.notifyOne();
  }
}

/** Every live stream of a server. */
export class Streams {
  readonly subs = new Map<number, Sub>();
  next = 0;
  dispatching = false;
}

/** A joined stream: its queue, and its place in the registry until dropped. */
export class Joined {
  readonly sub: Sub;
  readonly rx: MpscReceiver<string>;
  readonly id: number;
  readonly #streams: Streams;
  #dropped = false;

  constructor(sub: Sub, rx: MpscReceiver<string>, id: number, registry: Streams) {
    this.sub = sub;
    this.rx = rx;
    this.id = id;
    this.#streams = registry;
  }

  /** Rust `Drop`: leaves the registry and closes the queue. Safe to call more than once. */
  drop(): void {
    if (this.#dropped) {
      return;
    }
    this.#dropped = true;
    this.#streams.subs.delete(this.id);
    this.rx.close();
  }
}

function streams(state: AppState): Streams {
  return state.extension(Streams, () => new Streams());
}

function tooMany(message: string): OmzError {
  return OmzError.domain(429, "docs_too_many_streams", message, "Close another Docs tab or event stream, then retry.");
}

/** Live streams on the server of `state`. */
export function live(state: AppState): number {
  return streams(state).subs.size;
}

/** Registers a stream of `person` reading with `keys`; starts the dispatcher on first use. */
export function join(state: AppState, person: string, keys: readonly string[]): Joined {
  const all = streams(state);
  if (!all.dispatching) {
    all.dispatching = true;
    dispatch(state, all);
  }
  const [tx, rx] = mpsc<string>(QUEUE);
  const sub = new Sub(person, keys, tx);
  const id = all.next;
  all.next += 1;
  if (all.subs.size >= MAX_STREAMS) {
    throw tooMany("the server holds as many event streams as it can");
  }
  let own = 0;
  for (const s of all.subs.values()) {
    if (s.person === person) {
      own += 1;
    }
  }
  if (own >= MAX_STREAMS_PER_PERSON) {
    throw tooMany(`a person holds at most ${MAX_STREAMS_PER_PERSON} event streams`);
  }
  all.subs.set(id, sub);
  return new Joined(sub, rx, id, all);
}

function dispatch(state: AppState, all: Streams): void {
  const rx = events(state).subscribe();
  hub(state).spawn(async (stopping: Stopping) => {
    // One reaction on the stop signal for the task's whole life; each wait below hands it its own resolver.
    let stopped = false;
    let wake: (() => void) | null = null;
    void stopping.wait().then(() => {
      stopped = true;
      wake?.();
    });
    for (;;) {
      if (stopped) {
        return;
      }
      const received = await new Promise<Awaited<ReturnType<typeof rx.recv>> | null>((resolve, reject) => {
        wake = () => resolve(null);
        rx.recv().then(resolve, reject);
      });
      wake = null;
      if (received === null) {
        return;
      }
      if (received.ok) {
        try {
          await send(state, all, received.value);
        } catch (error) {
          log.warn("docs: event dispatch failed; streams resync", { error: OmzError.from(error) });
          lagAll(all);
        }
      } else if (received.error === "lagged") {
        lagAll(all);
      } else {
        return;
      }
    }
  });
}

function lagAll(all: Streams): void {
  for (const sub of all.subs.values()) {
    sub.lag();
  }
}

/**
 * Sends one event to every stream whose reader may see it now.
 * Each stream gets `access` frames first for the levels that changed.
 * An access change or a move then re-checks what each stream was told about in that space.
 */
export async function send(state: AppState, all: Streams, event: DocsEvent): Promise<void> {
  const subs = [...all.subs.values()];
  if (subs.length === 0) {
    return;
  }
  const recheck = rechecks(event);
  const [target, sentWire] = wire(event);
  let sentError: { error: unknown } | null = null;
  try {
    const [seen, at] = await decide(state, subs, target);
    const resolved = Target.resolved(target, at);
    const data = frame(Wire.at(sentWire, at));
    subs.forEach((sub, i) => {
      deliver(sub, resolved, seen.get(i) ?? null, data);
    });
  } catch (error) {
    sentError = { error };
  }
  if (recheck !== null) {
    try {
      await recheckTold(state, subs, recheck);
    } catch (error) {
      for (const sub of subs) {
        sub.told().clear();
      }
      throw error;
    }
  }
  if (sentError !== null) {
    throw sentError.error;
  }
}

/** The frame's JSON text (serde_json::to_string, compact, keys in field order), written by core's serde writer. */
export function frame(w: Wire): string {
  return jsonText(w);
}

function readers(subs: readonly Sub[]): Reader[] {
  return subs.map((sub) => sub.reader());
}

// A person's own event: present = it hears it.
// A purge: the space it names now; its `viewers` decided the page inside the purge.
async function decide(state: AppState, subs: readonly Sub[], target: Target): Promise<Levels> {
  let page: string | null;
  let space: string | null;
  switch (target.kind) {
    case "Person": {
      const own = new Map<number, Seen>();
      subs.forEach((sub, i) => {
        if (sub.person === target.person) {
          own.set(i, Seen.default());
        }
      });
      return [own, null];
    }
    case "Gone":
      page = null;
      space = target.space;
      break;
    case "PageNow":
      page = target.page;
      space = null;
      break;
    case "Names":
      page = target.page;
      space = target.space;
      break;
  }
  const conn = state.db().sql;
  return levels(conn, readers(subs), page, space);
}

// Every told page in `space`, or the space itself, its stream cannot see now: one null each, then forgotten.
async function recheckTold(state: AppState, subs: readonly Sub[], space: string): Promise<void> {
  const told: [number, string][] = [];
  subs.forEach((sub, i) => {
    const r = Math.min(i, I32_MAX);
    for (const id of sub.told().ids()) {
      told.push([r, id]);
    }
  });
  if (told.length === 0) {
    return;
  }
  const conn = state.db().sql;
  const unseen = await hidden(conn, readers(subs), told, space);
  for (const [i, item] of unseen) {
    const sub = subs[i];
    if (sub !== undefined) {
      lose(sub, item);
    }
  }
}

/** Queues `data` (or the `access` frames it causes) for `sub` according to `target` and what it sees now. */
export function deliver(sub: Sub, target: Target, seen: Seen | null, data: string): void {
  switch (target.kind) {
    case "Person":
      if (seen !== null) {
        sub.push(data);
      }
      return;
    case "PageNow":
      return;
    case "Names":
      names(sub, target.page, target.space, seen ?? Seen.default(), data);
      return;
    case "Gone":
      gone(sub, [target.page, target.space], target.viewers, (seen ?? Seen.default()).space, data);
      return;
  }
}

// `access` frames for what the stream was told about first; then the frame, only if it can see all it names.
function names(sub: Sub, page: string | null, space: string | null, seen: Seen, data: string): void {
  const told = sub.told();
  const pageOk = levelChange(sub, told, page === null ? null : Item.page(page), seen.page);
  const spaceOk = levelChange(sub, told, space === null ? null : Item.space(space), seen.space);
  if (!(pageOk && spaceOk)) {
    return;
  }
  for (const [id, level] of [
    [page, seen.page],
    [space, seen.space],
  ] as const) {
    if (id !== null && level !== null) {
      told.remember(id, level);
    }
  }
  sub.push(data);
}

// One named item: lost (one null, then forgotten) or a new level, if the stream was told about it; true = it sees it.
function levelChange(sub: Sub, told: Told, item: Item | null, now: number | null): boolean {
  if (item === null) {
    return true;
  }
  const before = told.get(item.id);
  if (before !== null && now === null) {
    told.forget(item.id);
    sub.push(frame(Item.access(item, null)));
  } else if (before !== null && now !== null && before !== now && now > 0) {
    told.remember(item.id, now);
    sub.push(frame(Item.access(item, now)));
  }
  return now !== null;
}

// A purge reaches only streams told about the page.
// They hear `deleted` when they could view it inside the purge or admin its space now, and still see the space.
// Any other told stream gets one bare null.
function gone(
  sub: Sub,
  [page, space]: [string, string],
  viewers: readonly string[],
  now: number | null,
  data: string,
): void {
  const told = sub.told();
  if (told.get(page) === null) {
    return;
  }
  told.forget(page);
  const seesSpace = levelChange(sub, told, Item.space(space), now);
  const couldView = sub.reader().keys.some((key) => viewers.includes(key));
  if (seesSpace && (couldView || now === Level.rank(Level.Admin))) {
    sub.push(data);
  } else {
    sub.push(frame(Item.access(Item.page(page), null)));
  }
}

function lose(sub: Sub, item: Item): void {
  const told = sub.told();
  if (told.get(item.id) !== null) {
    told.forget(item.id);
    sub.push(frame(Item.access(item, null)));
  }
}
