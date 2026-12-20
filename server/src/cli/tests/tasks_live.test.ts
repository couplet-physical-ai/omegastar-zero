// Tasks end to end against a real task engine, Kaneo, which the runtime starts on K3s.
// Two people work over the CLI and over `omzero mcp`.
// Each change must be recorded as the person who made it.
// The member is refused the admin operations.
// An @mention in a comment reaches the person it names through the engine's webhook, as a notification.
//
// It runs as root on a K3s node when `OMZ_TEST_DATABASE_URL` and `OMZ_TEST_TASKS_DAEMON_ADDRESS` are set,
// and skips otherwise. The database URL must name an address the engine's pod reaches.
// `OMZ_TEST_TASKS_DAEMON_ADDRESS` is this machine's address as the pods reach it,
// where the engine sends its webhooks. Settings, with their defaults:
//
// - `OMZ_TEST_TASKS_NAME`: the engine's service, `omz-test-tasks`, in the namespace `omz`.
// - `OMZ_TEST_TASKS_PORT`: its port, 17645.
// - `OMZ_TEST_TASKS_DB`: the prefix of the two databases it makes, `omz_t_tasks`.
//
// The engine connects to PostgreSQL over TLS.
// It uses the TLS mode that the server derives for node-postgres (`EngineTls`).
// A PostgreSQL server with TLS enabled confirms the setting.
//
// It removes the engine's Deployment, Service and Secret and both databases at the end.
// The engine and server setup live in `tasks_live_engine.ts`; `hold_web_app.ts` serves the web app beside them
// for a browser run, by hand.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import {
  Command,
  Listener,
  lossy,
  type Output,
  scalar,
  scalars,
  sleep,
  type Value,
} from "./support-modules/harness.ts";
import { ADMIN, ADMIN_KEY, type Live, MEMBER, MEMBER_KEY, serve, type Story, withEngine } from "./tasks_live_engine.ts";

/// The story starts a pod, waits up to six minutes for it, and polls a minute for notifications.
const STORY_TIMEOUT_MS = 30 * 60_000;

function command(live: Live, key: string, args: readonly string[]): Command {
  const home = live.home;
  return new Command()
    .args(args)
    .env("HOME", home)
    .env("XDG_CONFIG_HOME", join(home, "config"))
    .env("XDG_CACHE_HOME", join(home, "cache"))
    .env("OMZ_URL", live.url)
    .env("OMZ_API_KEY", key)
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT")
    .envRemove("OMZ_CONFIG");
}

function run(cmd: Command, input?: string): Promise<Output> {
  return cmd.output(input);
}

/// `Result<Value, String>`: what a CLI run gave, with Rust's `unwrap` and `unwrap_err`.
class Outcome {
  private constructor(
    private readonly ok: boolean,
    private readonly value: Value,
    private readonly error: string,
  ) {}

  static ok(value: Value): Outcome {
    return new Outcome(true, value, "");
  }

  static err(error: string): Outcome {
    return new Outcome(false, null, error);
  }

  unwrap(): Value {
    if (!this.ok) throw new Error(`called \`Result::unwrap()\` on an \`Err\` value: ${JSON.stringify(this.error)}`);
    return this.value;
  }

  unwrapErr(): string {
    if (this.ok) {
      throw new Error(`called \`Result::unwrap_err()\` on an \`Ok\` value: ${JSON.stringify(this.value)}`);
    }
    return this.error;
  }
}

/// `omzero --json <args>` as the person with `key`; its JSON, or its stderr when it failed.
async function cli(live: Live, key: string, args: readonly string[]): Promise<Outcome> {
  const full = ["--json", ...args];
  const output = await run(command(live, key, full));
  if (output.success) {
    return Outcome.ok(JSON.parse(lossy(output.stdout)));
  }
  return Outcome.err(lossy(output.stderr));
}

/// One `omzero mcp` session as the person with `key`: initialize, then each tool call in turn.
/// Returns each call's result.
async function mcp(live: Live, key: string, calls: ReadonlyArray<readonly [string, Value]>): Promise<Value[]> {
  const lines: Value[] = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "tasks-live", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];
  calls.forEach(([name, args], index) => {
    lines.push({ jsonrpc: "2.0", id: index + 1, method: "tools/call", params: { name, arguments: args } });
  });
  let input = lines.map((line) => JSON.stringify(line)).join("\n");
  input += "\n";
  const output = await run(command(live, key, ["mcp"]), input);
  const replies: Value[] = [];
  for (const line of lossy(output.stdout).split(/\r?\n/)) {
    try {
      replies.push(JSON.parse(line));
    } catch {
      // not a reply
    }
  }
  const results: Value[] = [];
  for (let id = 1; id <= calls.length; id += 1) {
    const reply = replies.find((candidate) => candidate?.id === id);
    if (reply === undefined) {
      throw new Error(`no reply ${id}: ${JSON.stringify(replies)} ${lossy(output.stderr)}`);
    }
    results.push(reply.result ?? null);
  }
  return results;
}

function structured(result: Value): Value {
  expect(result?.isError, JSON.stringify(result)).toEqual(false);
  return result.structuredContent ?? null;
}

test(
  "two_people_work_over_the_cli_and_mcp_against_a_real_engine",
  async () => {
    await withEngine(0, story);
  },
  STORY_TIMEOUT_MS,
);

/// Workspace labels are renamed, recoloured and deleted, and a link comes off a task, over the CLI and MCP.
/// The task that carries the label changes with it, and deleting the label takes it off the task.
async function labelsAndLinks(live: Live, workspace: string, reference: string): Promise<void> {
  const made = await mcp(live, MEMBER_KEY, [
    ["tasks_label_create", { workspace, body: { name: "bug", color: "#b83a32" } }],
    ["tasks_label_create", { workspace, body: { name: "ui", color: "#2f807d" } }],
    ["tasks_link_add", { task: reference, body: { url: "https://example.org/pour", title: "Pour plan" } }],
  ]);
  const bug: string = structured(made[0]).id;
  const link: string = structured(made[2]).id;
  expect(typeof bug).toBe("string");
  expect(typeof link).toBe("string");
  (await cli(live, MEMBER_KEY, ["tasks", "label-attach", reference, bug])).unwrap();
  const labels = (await cli(live, MEMBER_KEY, ["tasks", "labels", workspace])).unwrap();
  const counts = (labels.items as Value[]).map((label) => [label.name, label.task_count]);
  expect(counts, JSON.stringify(labels)).toEqual([
    ["bug", 1],
    ["ui", 0],
  ]);
  const update = (data: Value): Promise<Outcome> =>
    cli(live, MEMBER_KEY, ["tasks", "label-update", workspace, bug, "--data", JSON.stringify(data)]);
  const taken = (await update({ name: "ui" })).unwrapErr();
  expect(taken.includes("label_exists"), taken).toBe(true);
  const renamed = (await update({ name: "defect", color: "#3f6fb5" })).unwrap();
  expect([renamed.id, renamed.name, renamed.color], JSON.stringify(renamed)).toEqual([bug, "defect", "#3f6fb5"]);
  await removals(live, workspace, reference, bug, link);
}

/// The renamed label and the link are on the task.
/// Then the link comes off over the CLI, and the label is deleted over MCP, which takes it off the task too.
async function removals(live: Live, workspace: string, reference: string, bug: string, link: string): Promise<void> {
  const carried = (await cli(live, MEMBER_KEY, ["tasks", "get", reference])).unwrap();
  expect(carried.labels, JSON.stringify(carried)).toEqual([{ id: bug, name: "defect", color: "#3f6fb5" }]);
  expect(carried.links[0].id, JSON.stringify(carried)).toEqual(link);
  (await cli(live, MEMBER_KEY, ["tasks", "link-remove", reference, link])).unwrap();
  const gone = await mcp(live, MEMBER_KEY, [
    ["tasks_label_delete", { workspace, label: bug }],
    ["tasks_get", { task: reference }],
    ["tasks_labels", { workspace }],
  ]);
  expect(gone[0]?.isError, JSON.stringify(gone)).toEqual(false);
  const task = structured(gone[1]);
  expect([task.labels, task.links], JSON.stringify(task)).toEqual([[], []]);
  const left = (structured(gone[2]).items as Value[]).map((label) => label.name);
  expect(left).toEqual(["ui"]);
  const actions = await scalars(
    live.pool,
    "SELECT action FROM omz.audit_log WHERE action LIKE 'tasks.l%' ORDER BY id",
  );
  expect(actions).toEqual(["tasks.label.update", "tasks.link.remove", "tasks.label.delete"]);
}

/// Everything between starting the engine and removing it.
async function story(engine: Story): Promise<void> {
  const listener = Listener.bind("0.0.0.0", 0);
  const [_state, live] = await serve(engine, listener, undefined);
  try {
    await plot(live);
  } finally {
    await listener.stop();
    rmSync(live.home, { recursive: true, force: true });
  }
}

/// The story itself, on the live server.
async function plot(live: Live): Promise<void> {
  const pool = live.pool;

  // The member makes a project and a task over the CLI.
  const workspaces = (await cli(live, MEMBER_KEY, ["tasks", "workspaces"])).unwrap();
  const workspace: string = workspaces.items[0].id;
  expect(typeof workspace).toBe("string");
  const project = (
    await cli(live, MEMBER_KEY, [
      "tasks",
      "project-create",
      "--data",
      JSON.stringify({ workspace_id: workspace, name: "Site rollout", key: "OPS" }),
    ])
  ).unwrap();
  const projectId: string = project.id;
  expect(typeof projectId).toBe("string");
  const task = (
    await cli(live, MEMBER_KEY, [
      "tasks",
      "create",
      projectId,
      "--data",
      JSON.stringify({ title: "Pour the slab", priority: "high" }),
    ])
  ).unwrap();
  const reference: string = task.ref;
  expect(reference, JSON.stringify(task)).toEqual("OPS-1");
  expect(task.creator_id, JSON.stringify(task)).toEqual(MEMBER);
  expect(task.priority, JSON.stringify(task)).toEqual("high");
  const again = (await cli(live, MEMBER_KEY, ["tasks", "get", reference])).unwrap();
  expect(again.title).toEqual("Pour the slab");
  const moved = (
    await cli(live, MEMBER_KEY, [
      "tasks",
      "update",
      reference,
      "--data",
      JSON.stringify({ status: "in-progress", start_date: "2026-12-20" }),
    ])
  ).unwrap();
  expect([moved.status, moved.start_date], JSON.stringify(moved)).toEqual(["in-progress", "2026-12-20"]);

  // The admin reads and updates it over MCP: assigns it to the member and mentions them twice.
  let mention = `@[Sam Member](person:${MEMBER}) can you take this?`;
  const described = `Check the forms with @[Sam Member](person:${MEMBER}) first.`;
  const results = await mcp(live, ADMIN_KEY, [
    ["tasks_get", { task: reference }],
    [
      "tasks_update",
      {
        task: reference,
        body: { assignee_id: MEMBER, title: "Pour the east slab", description: described },
      },
    ],
    ["tasks_comment", { task: reference, body: { body: mention } }],
    ["tasks_admin_status", {}],
  ]);
  expect(structured(results[0]).ref).toEqual(reference);
  const updated = structured(results[1]);
  expect(updated.assignee_id, JSON.stringify(updated)).toEqual(MEMBER);
  expect(updated.title).toEqual("Pour the east slab");
  expect(updated.description, JSON.stringify(updated)).toEqual(described);

  // The member finds the task to mention through mentions.search, which asks the engine as them.
  const taskId: string = task.id;
  expect(typeof taskId).toBe("string");
  const mentionable = [
    {
      kind: "task",
      id: taskId,
      label: "Pour the east slab",
      detail: reference,
      url: `/tasks/${taskId}`,
      markup: `@[Pour the east slab](task:${taskId})`,
    },
  ];
  const searched = await mcp(live, MEMBER_KEY, [["mentions_search", { q: "east slab", kinds: "task" }]]);
  expect(structured(searched[0]).items, JSON.stringify(searched)).toEqual(mentionable);
  const found = (
    await cli(live, MEMBER_KEY, ["mentions", "search", "--q", "east", "--kinds", "task,person"])
  ).unwrap();
  expect(found.items, JSON.stringify(found)).toEqual(mentionable);
  const comment = structured(results[2]);
  expect(comment.author_id, JSON.stringify(comment)).toEqual(ADMIN);
  expect(comment.body, JSON.stringify(comment)).toEqual(mention);
  const adminStatus = structured(results[3]);
  expect(adminStatus !== null && typeof adminStatus === "object" && !Array.isArray(adminStatus)).toBe(true);

  // Each change is the person who made it, in the engine's own history too.
  const activity = (await cli(live, MEMBER_KEY, ["tasks", "activity", reference])).unwrap();
  const actors = (activity.items as Value[]).map((entry) => entry.actor_id);
  expect(actors.includes(MEMBER), JSON.stringify(activity)).toBe(true);
  expect(actors.includes(ADMIN), JSON.stringify(activity)).toBe(true);
  const mine = (await cli(live, MEMBER_KEY, ["tasks", "mine"])).unwrap();
  expect(mine.items[0].ref, JSON.stringify(mine)).toEqual(reference);
  await labelsAndLinks(live, workspace, reference);

  // A member may not run the admin operations, over either path; the admin may.
  let refused = (await cli(live, MEMBER_KEY, ["tasks", "admin-status"])).unwrapErr();
  expect(refused.includes("tasks:admin"), refused).toBe(true);
  refused = (await cli(live, MEMBER_KEY, ["tasks", "project-delete", projectId])).unwrapErr();
  expect(refused.includes("tasks:admin"), refused).toBe(true);
  const refusedMcp = await mcp(live, MEMBER_KEY, [["tasks_admin_sync", {}]]);
  expect(refusedMcp[0]?.isError, JSON.stringify(refusedMcp)).toEqual(true);
  const status = (await cli(live, ADMIN_KEY, ["tasks", "admin-status"])).unwrap();
  expect(status.healthy, JSON.stringify(status)).toEqual(true);

  // The member heard about both mentions and, through the engine's webhook, the assignment.
  mention = `Ada Admin mentioned you on ${reference}`;
  const assigned = `Ada Admin assigned you ${reference}`;
  const inDescription = `Ada Admin mentioned you in ${reference}`;
  const expected = [mention, assigned, inDescription];
  let titles: unknown[] = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    titles = await scalars(live.pool, "SELECT title FROM omz.notify_inbox WHERE person_id = $1 ORDER BY id", [
      MEMBER,
    ]);
    if (expected.every((title) => titles.includes(title))) {
      break;
    }
    await sleep(1_000);
  }
  for (const title of expected) {
    expect(titles.includes(title), `${title}: ${JSON.stringify(titles)}`).toBe(true);
  }
  const adminTold = await scalar(live.pool, "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1", [ADMIN]);
  expect(Number(adminTold), "nobody hears about their own change").toEqual(0);
  await pool.end();
}
