// Events for services that subscribe in their manifest: people and group changes, read from the audit log
// and posted to the service's webhook in order, each at least once.
//
// Failures throw `OmzError`, as the Rust `?` did. A module's delivery stops at its first failure, the other
// modules' go on, and the background loop logs it.
// The audit entry's `data` is read as text and parsed as `serde_json::Value` was.
// Keys are sorted and integers stay exact. Numbers with a fraction or exponent are `f64`.
// The webhook gets the JSON the Rust server sent.

import {
  type AppState,
  audit,
  type AuditPosition,
  type Executor,
  jsonText,
  logger,
  NIL_UUID,
  parseUuid,
  type Sql,
} from "../../core/index.ts";
import { wants } from "./manifest.ts";
import { ACTOR_HEADER } from "./proxy.ts";
import { address } from "./runtime.ts";
import { type Lean, lean, rowPort, rowStatus, setPosition, startPosition } from "./store.ts";
import { claims, signer, type Who } from "./token.ts";

const log = logger("omz_services::events");

/** Audit actions and the events they become. */
const ACTIONS: readonly (readonly [string, string])[] = [
  ["people.create", "person.created"],
  ["people.update", "person.updated"],
  ["people.email_primary", "person.updated"],
  ["people.deactivate", "person.deactivated"],
  ["people.delete", "person.deleted"],
  ["access.group.member_add", "group.member_added"],
  ["access.group.member_remove", "group.member_removed"],
];
const BATCH = 100;
/**
 * How long one event's post may take, answer included.
 * A webhook that hangs holds back its own module's next events only, and only this long each round.
 */
export const POST_LIMIT_MS = 10_000;

/** One row of `omz.audit_log`. */
export interface Entry {
  id: string;
  /** chrono text */
  at: string;
  action: string;
  target: string;
  data: unknown;
}

/** What a service's webhook receives; [`serializeEvent`] gives the JSON (keys as serde wrote them). */
export interface Event {
  id: string;
  /** The event type (`kind` in Rust, `type` on the wire). */
  type: string;
  /** chrono text */
  at: string;
  person_id: string | null;
  group_id: string | null;
  data: unknown;
}

/** The event as serde serialized it: declaration order, `group_id` left out when `None`. */
export function serializeEvent(made: Event): Record<string, unknown> {
  const out: Record<string, unknown> = { id: made.id, type: made.type, at: made.at, person_id: made.person_id };
  if (made.group_id !== null) out["group_id"] = made.group_id;
  out["data"] = made.data;
  return out;
}

/** `Uuid::parse_str(text).ok()`. */
function uuidOk(text: string): string | null {
  const parsed = parseUuid(text);
  return typeof parsed === "string" ? parsed : null;
}

/** The event an audit entry becomes, if it is one. */
export function event(entry: Entry): Event | null {
  const found = ACTIONS.find(([action]) => action === entry.action);
  if (found === undefined) return null;
  const kind = found[1];
  const colon = entry.target.indexOf(":");
  if (colon === -1) return null;
  const targetKind = entry.target.slice(0, colon);
  const targetId = uuidOk(entry.target.slice(colon + 1));
  let personId: string | null;
  let groupId: string | null;
  switch (targetKind) {
    case "person":
      personId = targetId;
      groupId = null;
      break;
    case "group": {
      const data = entry.data;
      const user =
        data !== null && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)["user"]
          : undefined;
      personId = typeof user === "string" ? uuidOk(user) : null;
      groupId = targetId;
      break;
    }
    default:
      return null;
  }
  return { id: entry.id, type: kind, at: entry.at, person_id: personId, group_id: groupId, data: entry.data };
}

/**
 * Sends every running subscriber the events after its position, in the order their changes committed.
 * A subscriber's position starts when it first runs (`setStatus`); one that has none yet starts from now.
 * A module from v0.2.5 goes on from the audit id it kept.
 * The modules get their events side by side, each in its own order, so a slow webhook holds back no other module.
 * The first failure is thrown once every module's delivery ended.
 */
export async function dispatch(state: AppState): Promise<void> {
  const pool = state.db().pool();
  const subscribers = (await lean(pool)).filter(
    (row) => row.enabled && rowStatus(row) === "running" && row.manifest.events !== null,
  );
  forgetOthers(state, subscribers);
  const delivered = await Promise.allSettled(subscribers.map((row) => deliver(state, row)));
  if (subscribers.length > 0) await reportWaiting(state);
  const failed = delivered.find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

/** The modules whose webhook did not take the last event, with what it answered; per server state. */
const FAILING = new WeakMap<AppState, Map<string, string>>();

function failing(state: AppState): Map<string, string> {
  let known = FAILING.get(state);
  if (known === undefined) {
    known = new Map();
    FAILING.set(state, known);
  }
  return known;
}

/** Forgets modules that get no events now (off, stopped, removed), so their next failure is logged again. */
function forgetOthers(state: AppState, subscribers: readonly Lean[]): void {
  const known = failing(state);
  for (const id of known.keys()) {
    if (!subscribers.some((row) => row.id === id)) known.delete(id);
  }
}

/**
 * Logs a webhook that stops taking events at warn, once, and once more when it takes them again.
 * Its events wait at their position and are tried again each round, so nothing more is logged in between.
 */
function noteAnswer(state: AppState, row: Lean, answer: string | null): void {
  const known = failing(state);
  const was = known.get(row.id);
  if (answer === null) {
    if (was === undefined) return;
    known.delete(row.id);
    log.info("the module's webhook takes events again", { module: row.id });
    return;
  }
  if (was !== undefined) return;
  known.set(row.id, answer);
  log.warn("the module's webhook does not take events; they wait and are tried again each round", {
    module: row.id,
    answer,
  });
}

/// How long events may wait for an open transaction before the server says so, and how often it repeats it.
const WAIT_REPORT_MS = 60_000;

/** The transaction events last waited for: since when, and when that was last logged. */
let waiting: { xact: string; since: number; told: number } | null = null;

/**
 * Logs a warning naming the transaction that has held events back for a minute or more, then once a minute.
 * It only reports: the events go out as soon as that transaction ends.
 */
export async function reportWaiting(state: AppState, now: number = performance.now()): Promise<void> {
  const holder = await audit.heldBack(state.db().pool());
  if (holder === null) {
    waiting = null;
    return;
  }
  if (waiting?.xact !== holder.xact) waiting = { xact: holder.xact, since: now, told: Number.NEGATIVE_INFINITY };
  if (now - waiting.since < WAIT_REPORT_MS || now - waiting.told < WAIT_REPORT_MS) return;
  waiting.told = now;
  log.warn("service events wait for an open database transaction", {
    xact: holder.xact,
    pid: holder.pid ?? undefined,
    open_seconds: holder.seconds === null ? undefined : Math.round(holder.seconds),
    waiting_seconds: Math.round((now - waiting.since) / 1000),
  });
}

/**
 * Where the module's events go on. v0.2.5 keeps its place only in `events_cursor`, and this release writes both.
 * A cursor other than the entry of `events_position` was moved by v0.2.5: a rollback ran since this release last
 * delivered, or this release has not delivered yet. The events then go on right after the cursor's entry.
 */
async function resumeAt(pool: Executor, row: Lean): Promise<AuditPosition | null> {
  const cursor = row.events_cursor;
  const position = row.events_position;
  if (cursor !== null && (position === null || audit.positionEntry(position) !== cursor)) {
    return audit.positionAfter(pool, cursor);
  }
  return position;
}

async function deliver(state: AppState, row: Lean): Promise<void> {
  const pool = state.db().pool();
  const position = await resumeAt(pool, row);
  if (position === null) return startPosition(pool, row.id);
  for (const read of await readBatch(pool, position)) {
    const entry: Entry = { id: read.id, at: read.at, action: read.action, target: read.target, data: read.data };
    const found = event(entry);
    const wanted = found !== null && wants(row.manifest, found.type) ? found : null;
    if (wanted !== null && !(await post(state, row, wanted))) return;
    await setPosition(pool, row.id, read.position, read.id);
  }
}

/**
 * The next entries after `position`.
 * The horizon of [`audit.readAfter`] leaves out transactions that `pg_stat_activity` places in another database.
 * PostgreSQL takes that view once per transaction, at its first read, and a statement's snapshot at its start.
 * Read in one statement, a transaction elsewhere that ended in between went unplaced.
 * Then it held back entries committed before it, for a round.
 * So the view is read first, in a statement of its own.
 */
async function readBatch(pool: Sql, position: AuditPosition): ReturnType<typeof audit.readAfter> {
  const actions = ACTIONS.map(([action]) => action);
  return pool.begin("isolation level read committed", async (tx) => {
    await tx.unsafe("SELECT 1 FROM pg_stat_activity LIMIT 1");
    return audit.readAfter(tx, position, actions, BATCH);
  });
}

/** Posts `made` to the module's webhook with a system actor token; `false` when it was not taken. */
async function post(state: AppState, row: Lean, made: Event): Promise<boolean> {
  const webhook = row.manifest.events?.webhook;
  if (webhook === undefined) return true;
  const system: Who = {
    id: NIL_UUID,
    email: "",
    name: "Omegastar Zero",
    kind: "system",
    key_id: null,
  };
  const token = await (await signer(state)).signToken(claims(row.id, system, []));
  const addr = await address(state, row.manifest, rowPort(row));
  let sent: { ok: number } | { err: unknown };
  try {
    const response = await state.http().fetch(`http://${addr.toString()}${webhook}`, {
      method: "POST",
      headers: { [ACTOR_HEADER]: token, "content-type": "application/json" },
      body: jsonText(serializeEvent(made)),
      timeoutMs: POST_LIMIT_MS,
    });
    await response.body?.cancel();
    sent = { ok: response.status };
  } catch (error) {
    sent = { err: error };
  }
  const answer =
    "ok" in sent ? `Ok(${sent.ok})` : `Err(${sent.err instanceof Error ? sent.err.message : String(sent.err)})`;
  log.debug("event posted", { module: row.id, answer });
  const taken = "ok" in sent && sent.ok >= 200 && sent.ok < 300;
  noteAnswer(state, row, taken ? null : answer);
  return taken;
}
