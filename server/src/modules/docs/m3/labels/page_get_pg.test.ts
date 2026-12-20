import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { ANA, BO, person, RW, TestDb, user } from "../search/fixture.ts";

// oxlint-disable-next-line typescript/no-explicit-any
type Any = any;

function jsonRequest(method: string, path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// 0.3.0: docs.page_get answers the page's labels, as the label writes answer them.
describe("page labels on the page", () => {
  // The database is made and dropped outside the test: CREATE and DROP DATABASE wait on a cluster-wide checkpoint,
  // which costs seconds when other test processes write.
  let made: TestDb | null = null;
  beforeAll(async () => {
    made = await TestDb.create();
  });
  afterAll(async () => {
    await made?.close();
  });

  test("labels set on a page come back from GET page", async () => {
    const db = made;
    if (db === null) return;
    const eng = await db.space("ENG", [
      [person(ANA), 3],
      [person(BO), 1],
    ]);
    const page = await db.page(eng, "Plan", "");
    const other = await db.page(eng, "Notes", "");
    const read = `/api/v1/docs/pages/${page}?format=none&visit=false`;

    let [status, body]: [number, Any] = await db.get(user(ANA, RW), read);
    expect(status).toBe(200);
    expect(body.labels).toEqual([]);

    const [, set]: [number, Any] = await db.call(
      user(ANA, RW),
      jsonRequest("PUT", `/api/v1/docs/pages/${page}/labels`, { labels: ["Road", "q4", "alpha"] }),
    );
    expect(set.labels).toEqual(["alpha", "q4", "road"]);
    await db.call(user(ANA, RW), jsonRequest("PUT", `/api/v1/docs/pages/${other}/labels`, { labels: ["other"] }));

    [status, body] = await db.get(user(ANA, RW), read);
    expect(status).toBe(200);
    expect(body.labels).toEqual(set.labels);
    // A viewer sees them too.
    [status, body] = await db.get(user(BO, RW), read);
    expect([status, body.labels]).toEqual([200, ["alpha", "q4", "road"]]);

    const [, added]: [number, Any] = await db.call(
      user(ANA, RW),
      jsonRequest("POST", `/api/v1/docs/pages/${page}/labels`, { name: "beta" }),
    );
    [, body] = await db.get(user(ANA, RW), read);
    expect(body.labels).toEqual(added.labels);
    expect(body.labels).toEqual(["alpha", "beta", "q4", "road"]);

    // docs.page_update answers the page through the same read.
    const patch = jsonRequest("PATCH", `/api/v1/docs/pages/${page}`, { title: "Plan 2" });
    [status, body] = await db.call(user(ANA, RW), patch);
    expect([status, body.labels]).toEqual([200, ["alpha", "beta", "q4", "road"]]);

    const [, removed]: [number, Any] = await db.call(
      user(ANA, RW),
      new Request(`http://localhost/api/v1/docs/pages/${page}/labels/Q4`, { method: "DELETE" }),
    );
    [, body] = await db.get(user(ANA, RW), read);
    expect(body.labels).toEqual(removed.labels);
    expect(body.labels).toEqual(["alpha", "beta", "road"]);

    await db.call(user(ANA, RW), jsonRequest("PUT", `/api/v1/docs/pages/${page}/labels`, { labels: [] }));
    [, body] = await db.get(user(ANA, RW), read);
    expect(body.labels).toEqual([]);
    [, body] = await db.get(user(ANA, RW), `/api/v1/docs/pages/${other}?format=none&visit=false`);
    expect(body.labels).toEqual(["other"]);
  });
});
