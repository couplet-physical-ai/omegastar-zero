import { describe, expect, test } from "bun:test";

import { Actor, OmzError } from "../../core/index.ts";
import { type Change, changes, events, frame, publish } from "./live.ts";

const ADA = "00000000-0000-0000-0000-000000000ada";

function change(kind: string): Change {
  return { kind, project_id: "p1", task_id: "t1", ref: "LAU-2", actor_id: ADA };
}

describe("live", () => {
  test("open streams hear each change in order", async () => {
    const stream = changes();
    publish(change("task.created"));
    publish(change("task.updated"));
    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(frame(first.value)).toContain("task.created");
    const second = await stream.next();
    expect(frame(second.value)).toContain("task.updated");
    stream.close();
  });

  test("changes read with contract field names", () => {
    const json = JSON.parse(JSON.stringify(change("comment.created")));
    expect(json.ref).toBe("LAU-2");
    expect(json.project_id).toBe("p1");
    expect(json.task_id).toBe("t1");
    expect(json.kind).toBe("comment.created");
    expect(json.actor_id).toBe(ADA);
  });

  test("the stream needs tasks read", async () => {
    const refused = await events(Actor.anonymous()).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(OmzError);
    expect((refused as OmzError).status()).toBe(401);
    const reader = Actor.user({ id: "00000000-0000-0000-0000-000000000001", email: "ada@example.com", roles: ["tasks:read"] });
    const answer = await events(reader);
    expect(answer.status).toBe(200);
    await answer.body?.cancel();
  });

  // Not a Rust case: the frames axum writes.
  test("events go on the wire as axum writes them", async () => {
    const stream = changes();
    publish({ kind: "task.deleted", project_id: null, task_id: "t1", ref: null, actor_id: ADA });
    const sent = await stream.next();
    expect(frame(sent.value)).toBe(
      `event: task.deleted\ndata: {"kind":"task.deleted","project_id":null,"task_id":"t1","ref":null,"actor_id":"${ADA}"}\n\n`,
    );
    expect(frame({ event: "x", data: "a\r\nb" })).toBe("event: x\ndata: a\rdata: \ndata: b\n\n");
    stream.close();
  });

  // Not a Rust case: a stream that falls behind hears how many it missed, then the newest 256.
  test("a stream that falls behind is told how many it missed", async () => {
    const stream = changes();
    for (let n = 0; n < 300; n += 1) publish(change(`task.${n}`));
    const lagged = await stream.next();
    expect(lagged.value).toEqual({ event: "lagged", data: "44" });
    const next = await stream.next();
    expect(next.value.event).toBe("task.44");
    stream.close();
  });

  // Not a Rust case: what the response says.
  test("the response is an event stream", async () => {
    const reader = Actor.user({ id: ADA, email: "ada@example.com", roles: ["tasks:read"] });
    const answer = await events(reader);
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    expect(answer.headers.get("cache-control")).toBe("no-cache");
    const reading = answer.body?.getReader();
    publish(change("project.created"));
    const chunk = await reading?.read();
    expect(new TextDecoder().decode(chunk?.value)).toStartWith("event: project.created\ndata: ");
    await reading?.cancel();
  });

  // Not a Rust case: axum dropped the stream, and its receiver, when the client went away.
  test("a stream ends and stops listening when its client goes away", async () => {
    const reader = Actor.user({ id: ADA, email: "ada@example.com", roles: ["tasks:read"] });
    const client = new AbortController();
    const answer = await events(reader, client.signal);
    const reading = answer.body?.getReader();
    if (reading === undefined) throw new Error("no body");
    client.abort();
    // Closed without being read or cancelled: the receiver was dropped with it.
    publish(change("task.created"));
    expect((await reading.read()).done).toBe(true);
  });
});
