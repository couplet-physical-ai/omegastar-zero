import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  decodeCursor,
  OmzError,
  type OmzEnv,
  onError,
  parseJson,
  queryFromUri,
  SerdeError,
  uuidFromU128,
} from "../../core/index.ts";
import { type ChildNode, DepthQuerySchema, nest, Paged, personRefOf, StringUuidKey } from "./page_reads.ts";

function u(id: number): string {
  return uuidFromU128(BigInt(id));
}

function node(id: number): ChildNode {
  return { id: u(id), title: id.toString(), icon: null };
}

/** `Query<Paged>` of `query` through a real request, answered as JSON (or the rejection body). */
async function paged(query: string): Promise<unknown> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.get("/api/v1/x", (c) => {
    const p = Paged.extract(c);
    return c.json({ limit: p.limit, cursor: p.cursor });
  });
  const res = await app.request(`/api/v1/x${query}`);
  return { status: res.status, body: await res.json() };
}

/** The query read, or `err <kind>` when serde refuses it. */
const depth = (uri: string): unknown => {
  try {
    return queryFromUri(uri, DepthQuerySchema);
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
};

const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("page_reads", () => {
  test("rows in display order nest under their parents", () => {
    const root = u(1);
    const rows: [string, string | null, ChildNode][] = [
      [u(2), root, node(2)],
      [u(3), root, node(3)],
      [u(4), u(2), node(4)],
      [u(5), u(2), node(5)],
      [u(6), null, node(6)],
    ];
    const tree = nest(root, rows);
    expect(tree.map((c) => c.id)).toEqual([u(2), u(3), u(6)]);
    const first = tree[0] as ChildNode;
    expect((first.children ?? []).map((c) => c.id)).toEqual([u(4), u(5)]);
    expect(tree.slice(1).every((c) => c.children === undefined)).toBe(true);
    expect(JSON.stringify(tree[1])).toBe(`{"id":"${u(3)}","title":"3","icon":null}`);
    expect(nest(root, []).length).toBe(0);
  });

  // TS-only: a jsonb PersonRef arrives with sorted keys; the struct order goes back on the wire.
  test("a person read from jsonb keeps the struct's field order", () => {
    const stored = parseJson(`{"avatar_url":null,"email":"a@example.com","id":"${u(7)}","name":"A","extra":1}`);
    expect(JSON.stringify(personRefOf(stored))).toBe(
      `{"id":"${u(7)}","email":"a@example.com","name":"A","avatar_url":null}`,
    );
    const noAvatar = parseJson(`{"email":"a@example.com","id":"${u(7)}","name":"A"}`);
    expect(personRefOf(noAvatar)?.avatar_url).toBeNull();
    expect(personRefOf(null)).toBeNull();
  });

  test("paged queries read limit as u32 and cursor as Option", async () => {
    expect(await paged("")).toEqual({ status: 200, body: { limit: null, cursor: null } });
    expect(await paged("?limit=%2B5&cursor=abc")).toEqual({ status: 200, body: { limit: 5, cursor: "abc" } });
    // `+` in a query string is a space, which u32 parsing refuses.
    expect(((await paged("?limit=+5")) as { status: number }).status).toBe(400);
    const refused = { status: 400, body: { error: expect.objectContaining({ code: "bad_request" }) } };
    expect(await paged("?limit=-1")).toEqual(refused);
    expect(await paged("?limit=4294967296")).toEqual(refused);
    expect(await paged("?limit=1&limit=2")).toEqual(refused);
  });

  test("the depth query reads an Option<i32> as serde_urlencoded", () => {
    expect(depth("/d")).toEqual({ depth: null });
    expect(depth("/d?depth=-3&other=1")).toEqual({ depth: -3 });
    for (const bad of ["x", "", "2147483648", "-2147483649", "1&depth=2"]) {
      expect([bad, depth(`/d?depth=${bad}`)]).toEqual([bad, "err data"]);
    }
  });

  test("a children cursor is a (String, Uuid) tuple", () => {
    expect(decodeCursor(cursor(["a0", u(7).toUpperCase()]), StringUuidKey)).toEqual(["a0", u(7)]);
    for (const bad of [["a0"], [1, u(7)]]) {
      let code: string | null = null;
      try {
        decodeCursor(cursor(bad), StringUuidKey);
      } catch (error) {
        if (error instanceof OmzError) code = error.body().error.code;
      }
      expect([bad, code]).toEqual([bad, "invalid_cursor"]);
    }
  });
});
