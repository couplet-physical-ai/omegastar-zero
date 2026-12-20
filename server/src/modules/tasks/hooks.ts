// The module handles Kaneo task-engine events.
// Projects send events to `POST /api/v1/tasks/hooks/kaneo`, signed with the module's webhook secret.
// The module sends notifications for assignments, status changes, comments, and mentions.
// Assignees hear about their tasks. Mentioned people hear about their mentions.
//
// The engine knows a task's first assignee only. The others, which the server keeps (`assignees.ts`), hear
// about status changes and comments here too; the server tells them itself when they are assigned (`assignedAnew`).
// Users do not receive notifications for their own actions.

import { createHmac, timingSafeEqual } from "node:crypto";

import type { Context } from "hono";

import { type AppState, bodyBytes, logger, OmzError, type OmzEnv, readValue, settings, string } from "../../core/index.ts";
import { PUBLIC_URL_SETTING } from "../identity/index.ts";
import { markup } from "../mentions/index.ts";
import { Kind, nameOf, Notification, send } from "../notify/index.ts";
import { ensureSecret, podUrl, secret } from "../services/index.ts";
import { assigneesOf, stored as storedAssignees } from "./assignees.ts";
import * as bridge from "./bridge.ts";
import type { Bridge } from "./bridge.ts";
import { Call } from "./kaneo.ts";
import { asI64, type Directory, get, items, maybeText, type Task, taskRef, text } from "./model.ts";
import * as people from "./people.ts";
import * as spans from "./spans.ts";

const ID = "tasks";
const log = logger("omz_tasks::hooks");

/** Where the engine sends events, under the server's root. */
export const PATH = "/api/v1/tasks/hooks/kaneo";
/** Overrides the URL the engine sends events to, for engines that reach the server another way. */
export const URL_SETTING = "tasks.hook_url";
/** The module secret the engine signs events with. */
export const SECRET = "WEBHOOK_SECRET";
const SIGNATURE_HEADER = "x-kaneo-signature";

/** The URL the engine reaches the server's webhook at. */
export async function url(state: AppState): Promise<string> {
  const set = await settings.get(state.db().sql, URL_SETTING, string());
  if (set !== null && set !== undefined) {
    return set;
  }
  const pod = podUrl(state.config());
  const root = pod !== null && pod !== undefined ? pod : await publicUrl(state);
  return `${root}${PATH}`;
}

/** The server's public URL, which the engine's pod reaches the server at when the daemon's address is not known. */
async function publicUrl(state: AppState): Promise<string> {
  const stored = await settings.get(state.db().sql, PUBLIC_URL_SETTING, string());
  let found: string | null = stored ?? null;
  if (found === null) {
    const domain = state.config().domain;
    found = domain === null || domain === undefined ? null : `https://${domain}`;
  }
  if (found === null) {
    throw bridge.notSetUp("on K3s the task engine sends events to the public URL, and there is none yet");
  }
  return trimEnd(found, "/");
}

/** Points every project's events at the server. */
export async function reconcile(state: AppState, connected: Bridge): Promise<void> {
  const projects = await connected.admin(
    state,
    Call.get(["project"]).query("workspaceId", connected.workspace),
  );
  const target = await url(state);
  for (const project of items(projects)) {
    const id = text(project, "id");
    if (id !== "") {
      await register(state, connected, id, target);
    }
  }
}

/** Points project `id`'s events at `target`, unless they already go there. */
export async function register(state: AppState, connected: Bridge, id: string, target: string): Promise<void> {
  const pool = state.db().sql;
  const rows = await pool.unsafe("SELECT url FROM omz.tasks_hooks WHERE project_id = $1", [id]);
  const current = (rows[0] as { url?: string | null } | undefined)?.url ?? null;
  if (current === target) {
    return;
  }
  const key = await ensureSecret(state, ID, SECRET);
  await connected.admin(
    state,
    Call.post(["generic-webhook-integration", "project", id], {
      webhookUrl: target,
      secret: key,
      events: {
        taskCreated: true,
        taskStatusChanged: true,
        taskCommentCreated: true,
        taskAssigneeChanged: true,
      },
    }).what("project"),
  );
  await pool.unsafe(
    "INSERT INTO omz.tasks_hooks (project_id, url) VALUES ($1, $2) " +
      "ON CONFLICT (project_id) DO UPDATE SET url = excluded.url, registered_at = now()",
    [id, target],
  );
}

/** Whether `signature` is the hex HMAC-SHA256 of `body` under `key`. */
export function signed(key: string, body: Uint8Array, signature: string): boolean {
  const tag = hexDecode(signature.trim());
  if (tag === null) {
    return false;
  }
  const expected = createHmac("sha256", Buffer.from(key, "utf8")).update(body).digest();
  return tag.length === expected.length && timingSafeEqual(tag, expected);
}

/**
 * Takes one signed event from the engine. Not in the API document: only the engine calls it.
 * Mount as `app.post(PATH, (c) => receive(state, c))`; the body is read as axum's `Bytes` (2 MiB at most).
 */
export async function receive(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const body = await bodyBytes(c);
  await take(state, c.req.raw.headers, body);
  return c.body(null, 204);
}

async function take(state: AppState, headers: Headers, body: Uint8Array): Promise<void> {
  const key = await secret(state, ID, SECRET);
  if (key === null || key === undefined) {
    throw OmzError.unauthorized();
  }
  const signature = headerText(headers.get(SIGNATURE_HEADER)) ?? "";
  if (!signed(key, body, signature)) {
    throw OmzError.unauthorized();
  }
  // Any signed event may follow a change in the engine, so the kept project lists go.
  bridge.forgetProjects(state);
  let event: unknown;
  try {
    // `serde_json::from_slice::<Value>`.
    event = readValue(body);
  } catch (error) {
    throw OmzError.json(error);
  }
  const connected = await bridge.connect(state);
  const directory = await people.directory(state);
  const taskId = text(get(event, "task"), "id");
  const projectId = text(get(event, "project"), "id");
  const task = await connected.admin(state, Call.get(["task", taskId]).what("task")).catch(() => null);
  const project = await connected
    .admin(state, Call.get(["project", projectId]).what("project"))
    .catch(() => null);
  const stored = taskId === "" ? [] : await storedAssignees(state.db().sql, taskId);
  const about = About.of(event, task, text(project, "slug"), directory, stored);
  for (const [person, notice] of notices(about)) {
    await send(state, person, notice);
  }
}

/** The people `new` mentions that `old` did not, both OMZ text. */
export function newlyMentioned(old: string, now: string): string[] {
  const before = markup.people(old);
  return markup.people(now).filter((person: string) => !before.includes(person));
}

/**
 * Tells the people a task's description newly mentions, now that `actor` saved it.
 * `old` is the description before, as OMZ text; the engine's events do not carry it.
 */
export async function mentionedAnew(state: AppState, actor: string, task: Task, old: string): Promise<void> {
  const mentioned = newlyMentioned(old, task.description);
  if (mentioned.length === 0) {
    return;
  }
  const about = new About({
    event: "task.description_changed",
    taskId: task.id,
    projectId: task.project_id,
    reference: task.ref,
    title: task.title,
    status: task.status,
    actor,
    actorName: await nameOf(state, actor),
    assignees: [],
    text: task.description,
    mentioned,
  });
  for (const [person, notice] of notices(about)) {
    await send(state, person, notice);
  }
}

/**
 * Tells `newly`, now on `task`'s assignees, that `actor` assigned them, as the engine's `event` tells its one
 * assignee: `task.created` or `task.assignee_changed`. The actor is not told.
 */
export async function assignedAnew(
  state: AppState,
  actor: string,
  task: Task,
  newly: readonly string[],
  event: "task.created" | "task.assignee_changed",
): Promise<void> {
  if (newly.length === 0) {
    return;
  }
  const about = new About({
    event,
    taskId: task.id,
    projectId: task.project_id,
    reference: task.ref,
    title: task.title,
    status: task.status,
    actor,
    actorName: await nameOf(state, actor),
    assignees: [...newly],
    text: "",
    mentioned: [],
  });
  for (const [person, notice] of notices(about)) {
    await send(state, person, notice);
  }
}

/** What an event is about, read from it and the task it names. */
export class About {
  event: string;
  taskId: string;
  projectId: string;
  reference: string;
  title: string;
  status: string;
  actor: string | null;
  actorName: string;
  /** The assignees the event tells about it (see `About.of`). */
  assignees: string[];
  /** The comment or description text, as OMZ text. */
  text: string;
  mentioned: string[];

  constructor(fields: {
    event: string;
    taskId: string;
    projectId: string;
    reference: string;
    title: string;
    status: string;
    actor: string | null;
    actorName: string;
    assignees: string[];
    text: string;
    mentioned: string[];
  }) {
    this.event = fields.event;
    this.taskId = fields.taskId;
    this.projectId = fields.projectId;
    this.reference = fields.reference;
    this.title = fields.title;
    this.status = fields.status;
    this.actor = fields.actor;
    this.actorName = fields.actorName;
    this.assignees = fields.assignees;
    this.text = fields.text;
    this.mentioned = fields.mentioned;
  }

  /**
   * `stored` is the assignee list the server keeps for the task. A new task tells only the engine's assignee:
   * the server tells the others as it saves them. A new engine assignee the list already holds was assigned
   * through the server, which told them. Every other event tells every assignee.
   */
  static of(
    event: unknown,
    task: unknown,
    projectKey: string,
    directory: Directory,
    stored: readonly string[] = [],
  ): About {
    const field = (name: string): unknown => get(event, name);
    const data = field("data");
    const engineText = maybeText(data, "comment") ?? maybeText(data, "description") ?? "";
    const mentioned: string[] = [];
    for (const user of spans.engineUsers(engineText)) {
      const person = directory.person(user);
      if (person !== null && person !== undefined) mentioned.push(person);
    }
    const assigneeUser = maybeText(data, "newAssigneeId") ?? maybeText(task, "assigneeId");
    const assignee = assigneeUser === null || assigneeUser === undefined ? null : (directory.person(assigneeUser) ?? null);
    const number = asI64(get(field("task"), "number")) ?? 0;
    const name = text(event, "event");
    let assignees: string[];
    switch (name) {
      case "task.created":
        assignees = assignee === null ? [] : [assignee];
        break;
      case "task.assignee_changed":
        assignees = assignee === null || stored.includes(assignee) ? [] : [assignee];
        break;
      default:
        assignees = assigneesOf(assignee, stored);
    }
    return new About({
      event: name,
      taskId: text(field("task"), "id"),
      projectId: text(field("project"), "id"),
      reference: taskRef(projectKey, number),
      title: text(field("task"), "title"),
      status: maybeText(field("task"), "statusName") ?? maybeText(data, "newStatus") ?? "",
      actor: directory.person(text(field("actor"), "id")) ?? null,
      actorName: maybeText(field("actor"), "name") ?? "Someone",
      assignees,
      text: quoted(directory.toOmz(engineText)),
      mentioned,
    });
  }
}

/** The comment of a `**Name** commented:\n> text` event body. */
export function quoted(body: string): string {
  const at = body.indexOf(":\n> ");
  const said = at >= 0 && body.slice(0, at).startsWith("**") ? body.slice(at + ":\n> ".length) : body;
  return said.split("\n> ").join("\n");
}

/** Who hears about the event, and what they read. */
export function notices(about: About): [string, Notification][] {
  const who = about.actorName;
  const reference = about.reference;
  const told: string[] = about.actor === null ? [] : [about.actor];
  const out: [string, Notification][] = [];
  const tell = (person: string, title: string, body: string): void => {
    if (told.includes(person)) {
      return;
    }
    told.push(person);
    out.push([person, notification(about, title, body)]);
  };
  let mentioning: string | null = null;
  switch (about.event) {
    case "task.comment_created":
      mentioning = `${who} mentioned you on ${reference}`;
      break;
    case "task.created":
    case "task.description_changed":
      mentioning = `${who} mentioned you in ${reference}`;
      break;
  }
  if (mentioning !== null) {
    for (const person of about.mentioned) {
      tell(person, mentioning, markup.plain(about.text));
    }
  }
  let assigned: [string, string] | null = null;
  switch (about.event) {
    case "task.created":
    case "task.assignee_changed":
      assigned = [`${who} assigned you ${reference}`, about.title];
      break;
    case "task.status_changed":
      assigned = [`${who} moved ${reference} to ${about.status}`, about.title];
      break;
    case "task.comment_created":
      assigned = [`${who} commented on ${reference}`, markup.plain(about.text)];
      break;
  }
  if (assigned !== null) {
    for (const person of about.assignees) {
      tell(person, assigned[0], assigned[1]);
    }
  }
  return out;
}

function notification(about: About, title: string, body: string): Notification {
  const made = Notification.new(Kind.Module, title, body, `/tasks/${about.taskId}`);
  made.subtitle = about.title === "" ? null : about.title;
  made.actor = about.actor;
  made.thread = `tasks:${about.taskId}`;
  // Keys in serde_json's order.
  made.data = {
    event: about.event,
    module: ID,
    project_id: about.projectId,
    task_id: about.taskId,
    task_ref: about.reference,
  };
  log.debug("a task notice", { event: about.event });
  return made;
}

/** `hex::decode`: an even number of hex digits of either case. */
function hexDecode(digits: string): Buffer | null {
  if (digits.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits)) {
    return null;
  }
  return Buffer.from(digits, "hex");
}

/** `HeaderValue::to_str`: visible ASCII and tabs only, otherwise nothing. */
function headerText(value: string | null): string | null {
  if (value === null) return null;
  return /^[\t\x20-\x7e]*$/.test(value) ? value : null;
}

function trimEnd(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) end -= 1;
  return value.slice(0, end);
}

