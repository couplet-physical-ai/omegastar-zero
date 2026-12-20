
import { createHmac } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { readValue } from "../../core/index.ts";
import { About, newlyMentioned, notices, quoted, signed } from "./hooks.ts";
import { Directory } from "./model.ts";
import { span } from "./spans.ts";

const ADA = "00000000-0000-0000-0000-000000000ada";
const BOB = "00000000-0000-0000-0000-000000000b0b";
const CY = "00000000-0000-0000-0000-0000000000c1";

function directory(): Directory {
  return new Directory([
    [ADA, "kAda"],
    [BOB, "kBob"],
    [CY, "kCy"],
  ]);
}

function event(name: string, actor: string, data: unknown): unknown {
  return {
    event: name,
    project: { id: "p1", name: "Launch" },
    task: { id: "t1", number: 4, title: "Ship it", statusName: "Done" },
    actor: { id: actor, name: "Ada Lovelace" },
    data,
  };
}

const read = (number: string) =>
  About.of(
    readValue(new TextEncoder().encode(`{"event": "task.created", "task": {"id": "t1", "number": ${number}}}`)),
    {},
    "LAU",
    directory(),
  ).reference;

describe("hooks", () => {
  test("signatures are the hex hmac of the body", () => {
    const body = new TextEncoder().encode('{"event":"task.created"}');
    const good = "2b6a16c5bc0e5d6b8cf5a8ab0d6b8cd8b0e8a3f0b9ad5d8cd1e5e1e7b1d4f3a1";
    expect(signed("s3cret", body, good), "a made-up tag").toBe(false);
    const tag = createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(signed("s3cret", body, tag)).toBe(true);
    expect(signed("s3cret", body, ` ${tag} `)).toBe(true);
    expect(signed("other", body, tag)).toBe(false);
    expect(signed("s3cret", new TextEncoder().encode("{}"), tag)).toBe(false);
    expect(signed("s3cret", body, "not hex")).toBe(false);
    expect(signed("s3cret", body, "")).toBe(false);
  });

  test("events are read with people as omz ids", () => {
    const comment = `**Ada Lovelace** commented:\n> hi ${span("Bob", "kBob")}\n> second`;
    const about = About.of(
      event("task.comment_created", "kAda", { comment }),
      { assigneeId: "kCy" },
      "LAU",
      directory(),
    );
    expect(about.reference).toBe("LAU-4");
    expect([about.actor, about.assignees]).toEqual([ADA, [CY]]);
    expect(about.mentioned).toEqual([BOB]);
    expect(about.text).toBe(`hi @[Bob](person:${BOB})\nsecond`);
    expect([about.taskId, about.projectId]).toEqual(["t1", "p1"]);
    expect([about.title, about.status]).toEqual(["Ship it", "Done"]);
    const moved = About.of(
      event("task.assignee_changed", "kSys", { newAssigneeId: "kBob" }),
      { assigneeId: "kCy" },
      "LAU",
      directory(),
    );
    expect([moved.actor, moved.assignees]).toEqual([null, [BOB]]);
    expect(moved.text).toBe("");
    const made = About.of(
      { event: "task.created", data: { description: span("Cy", "kCy"), newStatus: "to-do" } },
      {},
      "X",
      directory(),
    );
    expect([made.mentioned, made.actorName]).toEqual([[CY], "Someone"]);
    expect(made.status).toBe("to-do");
    expect(quoted("plain\n> text")).toBe("plain\ntext");
  });

  test("only people the old text left out are newly mentioned", () => {
    const old = `@[Bob](person:${BOB})`;
    const now = `@[Cy](person:${CY}) and @[Bob](person:${BOB}) @[Ada](person:${ADA})`;
    expect(newlyMentioned(old, now)).toEqual([CY, ADA]);
    expect(newlyMentioned(now, old).length).toBe(0);
  });

  test("notices skip the actor and tell each person once", () => {
    const dir = directory();
    const about = About.of(
      event("task.comment_created", "kAda", {
        comment: `**A** commented:\n> ${span("Bob", "kBob")} ${span("Ada", "kAda")}`,
      }),
      { assigneeId: "kBob" },
      "LAU",
      dir,
    );
    let told = notices(about);
    expect(told.length, JSON.stringify(told)).toBe(1);
    const [person, notice] = told[0] ?? [];
    expect(person).toBe(BOB);
    expect(notice?.title).toBe("Ada Lovelace mentioned you on LAU-4");
    expect(notice?.body).toBe("@Bob @Ada");
    expect(notice?.subtitle).toBe("Ship it");
    expect(notice?.url).toBe("/tasks/t1");
    expect(notice?.thread).toBe("tasks:t1");
    expect(notice?.actor).toBe(ADA);
    const data = (notice === undefined ? {} : notice.data) as Record<string, unknown>;
    expect(data["task_ref"]).toBe("LAU-4");
    expect(data["module"]).toBe("tasks");
    about.assignees = [CY];
    const titles = notices(about).map(([who, n]) => [who, n.title]);
    expect(titles).toEqual([
      [BOB, "Ada Lovelace mentioned you on LAU-4"],
      [CY, "Ada Lovelace commented on LAU-4"],
    ]);
    for (const [name, title] of [
      ["task.assignee_changed", "Ada Lovelace assigned you LAU-4"],
      ["task.created", "Ada Lovelace assigned you LAU-4"],
      ["task.status_changed", "Ada Lovelace moved LAU-4 to Done"],
    ] as const) {
      about.event = name;
      about.mentioned = [];
      told = notices(about);
      const [who, n] = told[0] ?? [];
      expect([who, n?.title]).toEqual([CY, title]);
      expect(n?.body).toBe("Ship it");
    }
    about.event = "task.deleted";
    expect(notices(about).length).toBe(0);
    about.event = "task.status_changed";
    about.assignees = [ADA];
    expect(notices(about).length, "no notice for your own change").toBe(0);
    about.title = "";
    about.assignees = [BOB];
    told = notices(about);
    expect(told[0]?.[1].subtitle).toBeNull();
  });

  // The event uses `from_slice::<Value>` and reads its task number with `as_i64`.
  // Floats become 0. Integers above 2^53 retain every digit.
  test("task numbers read as Value::as_i64", () => {
    expect(read("4")).toBe("LAU-4");
    expect(read("4.0")).toBe("LAU-0");
    expect(read("9007199254740993")).toBe("LAU-9007199254740993");
    expect(read("9223372036854775808")).toBe("LAU-0");
    expect(read("null")).toBe("LAU-0");
  });

  // Several assignees: the engine keeps the first, the server the whole list.
  test("every assignee hears about status changes and comments", () => {
    const status = About.of(event("task.status_changed", "kAda", {}), { assigneeId: "kBob" }, "LAU", directory(), [
      BOB,
      CY,
    ]);
    expect(status.assignees).toEqual([BOB, CY]);
    expect(notices(status).map(([who, n]) => [who, n.title])).toEqual([
      [BOB, "Ada Lovelace moved LAU-4 to Done"],
      [CY, "Ada Lovelace moved LAU-4 to Done"],
    ]);
    const comment = `**A** commented:\n> ${span("Cy", "kCy")}`;
    const said = About.of(event("task.comment_created", "kAda", { comment }), { assigneeId: "kBob" }, "LAU", directory(), [
      BOB,
      CY,
      ADA,
    ]);
    // Cy hears once, about the mention; the actor not at all.
    expect(notices(said).map(([who, n]) => [who, n.title])).toEqual([
      [CY, "Ada Lovelace mentioned you on LAU-4"],
      [BOB, "Ada Lovelace commented on LAU-4"],
    ]);
  });

  test("the engine's assignment events tell only the person the server did not", () => {
    // A new task: the engine tells its one assignee; the server tells the others as it saves them.
    const made = About.of(event("task.created", "kAda", {}), { assigneeId: "kBob" }, "LAU", directory(), [BOB, CY]);
    expect(made.assignees).toEqual([BOB]);
    // A new first assignee the server already keeps was told by the server.
    const kept = About.of(event("task.assignee_changed", "kAda", { newAssigneeId: "kCy" }), {}, "LAU", directory(), [
      CY,
      BOB,
    ]);
    expect(notices(kept)).toEqual([]);
    // One the server never saw, such as a change made in the engine itself, is told as before.
    const outside = About.of(event("task.assignee_changed", "kAda", { newAssigneeId: "kCy" }), {}, "LAU", directory(), [
      BOB,
    ]);
    expect(notices(outside).map(([who, n]) => [who, n.title])).toEqual([[CY, "Ada Lovelace assigned you LAU-4"]]);
    // With no list kept, as for a task made before v0.3.0, every event reads as it did.
    const old = About.of(event("task.status_changed", "kAda", {}), { assigneeId: "kCy" }, "LAU", directory());
    expect(old.assignees).toEqual([CY]);
  });
});
