// What the `tasks.*` operations answer, made from the engine's JSON.
// People are OMZ person ids, and text carries OMZ mention markup.
// The engine's own user ids never leave this module.

import { F64, f64, num, parseYmd } from "../../core/index.ts";
import * as spans from "./spans.ts";

/** Who is who: OMZ people and the engine users made for them. Person ids are uuids. */
export class Directory {
  private readonly people = new Map<string, string>();
  private readonly users = new Map<string, string>();

  constructor(pairs: Iterable<readonly [string, string]> = []) {
    for (const [person, user] of pairs) {
      const id = person.toLowerCase();
      this.people.set(user, id);
      this.users.set(id, user);
    }
  }

  static default(): Directory {
    return new Directory();
  }

  /** The person an engine user stands for. */
  person(user: string): string | null {
    return this.people.get(user) ?? null;
  }

  /** The engine user of a person. */
  user(person: string): string | null {
    return this.users.get(person.toLowerCase()) ?? null;
  }

  /** Engine text as OMZ text. */
  toOmz(written: string): string {
    return spans.toOmz(written, (user) => this.person(user));
  }

  /** OMZ text as engine text. */
  toEngine(written: string): string {
    return spans.toEngine(written, (person) => this.user(person));
  }

  /** Whether both hold the same pairs. */
  equals(other: Directory): boolean {
    if (other.users.size !== this.users.size || other.people.size !== this.people.size) return false;
    for (const [person, user] of this.users) if (other.users.get(person) !== user) return false;
    for (const [user, person] of this.people) if (other.people.get(user) !== person) return false;
    return true;
  }

  /** @internal */
  personAt(value: unknown, field: string): string | null {
    const user = get(value, field);
    return typeof user === "string" ? this.person(user) : null;
  }
}

/** How urgent a task is. */
export type Priority = "no-priority" | "low" | "medium" | "high" | "urgent";

export const PRIORITIES: readonly Priority[] = ["no-priority", "low", "medium", "high", "urgent"];

export function priorityDefault(): Priority {
  return "no-priority";
}

export function priorityAsStr(priority: Priority): string {
  return priority;
}

/** The priority the engine word `text` names; no priority for anything else. */
export function priorityOf(word: string): Priority {
  return (["low", "medium", "high", "urgent"] as const).find((priority) => priority === word) ?? priorityDefault();
}

/** A project: a board of tasks with its own key and statuses. */
export interface Project {
  id: string;
  /** Short upper-case key that prefixes its task refs, such as `LAU` in `LAU-2`. */
  key: string;
  name: string;
  /** An icon name, such as `Layout`. */
  icon: string;
  description: string;
  archived: boolean;
  created_at: string;
}

/** A status a task can be in: a column of its project's board. */
export interface Status {
  /** What `status` fields hold, such as `in-progress`. */
  id: string;
  name: string;
  /** An `i64`: a `bigint` only past 2^53. */
  position: number | bigint;
  /** Tasks here are done. */
  is_final: boolean;
}

/** A label on a task, or one of the labels people pick from. */
export interface Label {
  id: string;
  name: string;
  /** A `#rrggbb` colour. */
  color: string;
  /** How many tasks carry it; only in `tasks.labels` and on label writes. */
  task_count?: number;
}

/** A link from a task to something outside it. */
export interface Link {
  id: string;
  url: string;
  title: string;
}

/** A task. */
export interface Task {
  id: string;
  /** The project key and number, such as `LAU-2`; every `{task}` path parameter takes it in place of the id. */
  ref: string;
  /** An `i64`: a `bigint` only past 2^53. */
  number: number | bigint;
  project_id: string;
  title: string;
  /** Text with mentions written `@[Name](person:<uuid>)`. */
  description: string;
  /** A status id of the project, such as `to-do`. */
  status: string;
  priority: Priority;
  /** The person the task is assigned to: the first of `assignee_ids`. */
  assignee_id: string | null;
  /** Everyone the task is assigned to, in order (see `assignees.ts`). */
  assignee_ids: string[];
  /** The person who created it. */
  creator_id: string | null;
  /** `YYYY-MM-DD`. */
  start_date: string | null;
  /** `YYYY-MM-DD`. */
  due_date: string | null;
  labels: Label[];
  links: Link[];
  /** Order within its status; an `f64`, written as serde_json writes one (`2.0`, not `2`). */
  position: F64;
  created_at: string;
  /** When it last changed, as far as the engine tells: `created_at` when it does not. */
  updated_at: string;
}

/** A comment on a task. */
export interface Comment {
  id: string;
  task_id: string;
  author_id: string | null;
  /** Text with mentions written `@[Name](person:<uuid>)`. */
  body: string;
  created_at: string;
  updated_at: string;
}

/** Something that happened to a task, newest first. */
export interface Activity {
  id: string;
  task_id: string;
  /** `created`, `comment`, `status_changed`, `title_changed`, `assignee_changed`, ... */
  kind: string;
  actor_id: string | null;
  /** A comment's text, for `comment`. */
  body: string | null;
  /** What changed, such as `{"oldStatus": "to-do", "newStatus": "done"}`. */
  data: unknown;
  created_at: string;
}

/** A task found by `tasks.search`. */
export interface Hit {
  id: string;
  ref: string;
  title: string;
  project_id: string;
  status: string;
  priority: Priority;
}

/** `value[field]` as serde_json's `Value::get` reads it: only objects have fields. */
/** Whether `value` is a JSON object (`Value::Object`), not an array, number marker or raw number. */
export function isMap(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

/** `Value::get(field)`: the field of an object, nothing for anything else. */
export function get(value: unknown, field: string): unknown {
  if (!isMap(value)) return undefined;
  return Object.hasOwn(value, field) ? value[field] : undefined;
}

/** `Value::as_f64`: any number, as engine JSON read by `parseJson` holds it. */
export function asF64(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (value instanceof F64) return value.value;
  if (JSON.isRawJSON(value)) return Number(value.rawJSON);
  return null;
}

export function text(value: unknown, field: string): string {
  const found = get(value, field);
  return typeof found === "string" ? found : "";
}

export function maybeText(value: unknown, field: string): string | null {
  const found = get(value, field);
  return typeof found === "string" && found !== "" ? found : null;
}

const I64_MIN = -9_223_372_036_854_775_808n;
const I64_MAX = 9_223_372_036_854_775_807n;

/**
 * serde_json's `as_i64`: integers only, so a float such as `1.0` (an `F64` from `parseJson`) is none. An integer
 * past 2^53 that still fits an `i64` (`parseJson` keeps it as raw JSON) comes back as an exact `bigint`.
 */
export function asI64(value: unknown): number | bigint | null {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (JSON.isRawJSON(value) && /^-?\d+$/.test(value.rawJSON)) {
    const big = BigInt(value.rawJSON);
    if (big < I64_MIN || big > I64_MAX) return null;
    return Number.isSafeInteger(Number(big)) && BigInt(Number(big)) === big ? Number(big) : big;
  }
  return null;
}

/**
 * serde_json's `as_u64`: non-negative integers only, so a float such as `1.0` is none. One past 2^53 (raw JSON
 * from `parseJson`, at most `u64::MAX`) comes back as the nearest number, which is all a page count needs.
 */
export function asU64(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  if (JSON.isRawJSON(value) && /^\d+$/.test(value.rawJSON)) return num(value);
  return null;
}

/** `value.get(field).and_then(Value::as_i64).unwrap_or_default()`. */
function int(value: unknown, field: string): number | bigint {
  return asI64(get(value, field)) ?? 0;
}

/** The items of a JSON array, or none. */
export function items(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** `<KEY>-<number>`. */
export function taskRef(projectKey: string, number: number | bigint): string {
  return `${projectKey}-${number}`;
}

/** The first `n` UTF-8 bytes of `text`, when that ends on a character boundary. */
function firstBytes(whole: string, n: number): string | null {
  const bytes = Buffer.from(whole, "utf8");
  if (bytes.length < n) return null;
  const next = bytes[n];
  if (next !== undefined && (next & 0xc0) === 0x80) return null;
  return bytes.subarray(0, n).toString("utf8");
}

/** The `YYYY-MM-DD` of an engine timestamp such as `2027-01-05T00:00:00.000Z`. */
export function day(value: unknown, field: string): string | null {
  const at = maybeText(value, field);
  return at === null ? null : firstBytes(at, 10);
}

/** The engine timestamp of a `YYYY-MM-DD` day (chrono's `%Y-%m-%d`, 10 bytes), which must be a real date. */
export function timestamp(date: string): string | null {
  if (Buffer.byteLength(date, "utf8") !== 10) return null;
  const d = parseYmd(date);
  return d === undefined ? null : `${d}T00:00:00.000Z`;
}

const ALPHANUMERIC = /^[A-Za-z0-9]+$/;
const DIGITS = /^[0-9]+$/;

/** Whether `text` looks like a task ref, such as `LAU-2`, rather than a task id. */
export function isTaskRef(written: string): boolean {
  const at = written.lastIndexOf("-");
  if (at < 0) return false;
  return ALPHANUMERIC.test(written.slice(0, at)) && DIGITS.test(written.slice(at + 1));
}

export function project(value: unknown): Project {
  const archivedAt = get(value, "archivedAt");
  return {
    id: text(value, "id"),
    key: text(value, "slug"),
    name: text(value, "name"),
    icon: text(value, "icon"),
    description: text(value, "description"),
    archived: archivedAt !== undefined && archivedAt !== null,
    created_at: text(value, "createdAt"),
  };
}

export function status(value: unknown): Status {
  const isFinal = get(value, "isFinal");
  return {
    id: text(value, "slug"),
    name: text(value, "name"),
    position: int(value, "position"),
    is_final: typeof isFinal === "boolean" ? isFinal : false,
  };
}

export function label(value: unknown): Label {
  return {
    id: text(value, "id"),
    name: text(value, "name"),
    color: text(value, "color"),
  };
}

/** The engine keeps a copy of a label on each task that carries it. */
function isCopy(raw: unknown): boolean {
  const owner = get(raw, "taskId");
  return owner !== undefined && owner !== null;
}

/** The labels people pick from in an engine workspace list, each with how many tasks carry it. */
export function workspaceLabels(all: readonly unknown[]): Label[] {
  return all
    .filter((raw) => !isCopy(raw))
    .map((raw) => {
      const found = label(raw);
      const tasks = new Set(
        all.filter((copy) => isCopy(copy) && text(copy, "name") === found.name).map((copy) => text(copy, "taskId")),
      );
      found.task_count = tasks.size;
      return found;
    });
}

function asciiLower(written: string): string {
  return written.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The ids of the task copies of label `name` that are not yet `wanted` (a name and colour). */
export function staleCopies(all: readonly unknown[], name: string, wanted: readonly [string, string] | null): string[] {
  return all
    .filter((copy) => isCopy(copy) && text(copy, "name") === name)
    .filter(
      (copy) =>
        wanted === null || text(copy, "name") !== wanted[0] || asciiLower(text(copy, "color")) !== asciiLower(wanted[1]),
    )
    .map((copy) => text(copy, "id"));
}

export function link(value: unknown): Link {
  return {
    id: text(value, "id"),
    url: text(value, "url"),
    title: text(value, "title"),
  };
}

/** A task from the engine; `projectKey` makes its ref. */
export function task(value: unknown, projectKey: string, directory: Directory): Task {
  const number = int(value, "number");
  const createdAt = text(value, "createdAt");
  const labels = get(value, "labels");
  const links = get(value, "externalLinks");
  const position = get(value, "position");
  // Reads and lists name the assignee `assigneeId`; the answer to a create has only the task row's `userId`.
  const assignee = directory.personAt(value, get(value, "assigneeId") === undefined ? "userId" : "assigneeId");
  return {
    id: text(value, "id"),
    ref: taskRef(projectKey, number),
    number,
    project_id: text(value, "projectId"),
    title: text(value, "title"),
    description: directory.toOmz(text(value, "description")),
    status: text(value, "status"),
    priority: priorityOf(text(value, "priority")),
    assignee_id: assignee,
    // The engine's one assignee; `assignees.withAssignees` adds the others the server keeps.
    assignee_ids: assignee === null ? [] : [assignee],
    // The engine's `userId` is the assignee; it keeps no creator (see `creator`).
    creator_id: null,
    start_date: day(value, "startDate"),
    due_date: day(value, "dueDate"),
    labels: items(labels).map(label),
    links: items(links).map(link),
    position: f64(asF64(position) ?? 0),
    created_at: createdAt,
    updated_at: maybeText(value, "updatedAt") ?? createdAt,
  };
}

export function comment(value: unknown, directory: Directory): Comment {
  return {
    id: text(value, "id"),
    task_id: text(value, "taskId"),
    author_id: directory.personAt(value, "userId"),
    body: directory.toOmz(text(value, "content")),
    created_at: text(value, "createdAt"),
    updated_at: text(value, "updatedAt"),
  };
}

export function activity(value: unknown, directory: Directory): Activity {
  const body = maybeText(value, "content");
  const data = get(value, "eventData");
  return {
    id: text(value, "id"),
    task_id: text(value, "taskId"),
    kind: text(value, "type"),
    actor_id: directory.personAt(value, "userId"),
    body: body === null ? null : directory.toOmz(body),
    data: data === undefined || data === null ? {} : data,
    created_at: text(value, "createdAt"),
  };
}

/** Who made a task: the engine keeps no creator, so the person of the first entry in its history. */
export function creator(history: unknown, directory: Directory): string | null {
  let first: Activity | null = null;
  for (const raw of items(history)) {
    const entry = activity(raw, directory);
    if (first === null || Buffer.compare(Buffer.from(entry.created_at), Buffer.from(first.created_at)) < 0) {
      first = entry;
    }
  }
  return first?.actor_id ?? null;
}

export function hit(value: unknown): Hit {
  return {
    id: text(value, "id"),
    ref: taskRef(text(value, "projectSlug"), int(value, "taskNumber")),
    title: text(value, "title"),
    project_id: text(value, "projectId"),
    status: text(value, "status"),
    priority: priorityOf(text(value, "priority")),
  };
}
