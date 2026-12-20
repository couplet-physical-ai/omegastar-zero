import { describe, expect, test } from "bun:test";

import { Hono } from "hono";

import { json, type OmzEnv, onError, queryParams, uuidFromU128 } from "../../core/index.ts";
import { arrange, type Row, rev, TreeQuery, type TreeSpace } from "./tree.ts";

function uuid(n: number): string {
  return uuidFromU128(BigInt(n));
}

function asNumber(id: string): number {
  return Number.parseInt(id.replaceAll("-", ""), 16);
}

function row(id: number, parent: number | null, position: string, visible: boolean): Row {
  return {
    id: uuid(id),
    parent_id: parent === null ? null : uuid(parent),
    position,
    title: visible ? `p${id}` : null,
    icon: null,
    restricted: !visible,
    status: "current",
    visible,
  };
}

describe("tree", () => {
  test("hidden pages drop out and their children reattach", () => {
    const nodes = arrange([
      row(1, null, "a0", true),
      row(2, 1, "a0", false),
      row(3, 2, "a0", true),
      row(4, 1, "a1", true),
      row(5, null, "a1", false),
      row(6, 5, "a0", true),
    ]);
    expect(nodes.map((n) => asNumber(n.id))).toEqual([1, 6, 3, 4]);
    const by = (id: number) => {
      const n = nodes.find((x) => asNumber(x.id) === id);
      if (n === undefined) throw new Error(`no node ${id}`);
      return n;
    };
    expect(by(3).parent_id).toBe(uuid(1));
    expect(by(3).detached).toBe(true);
    expect(by(4).detached).toBe(false);
    expect(by(6).parent_id).toBeNull();
    expect(by(6).detached).toBe(true);
    expect(by(1).child_count).toBe(2);
    expect(by(4).child_count).toBe(0);
    const space: TreeSpace = {
      id: uuid(0),
      key: "ENG",
      name: "Eng",
      icon: null,
      home_page_id: null,
      my_level: null,
    };
    const r = rev(space, nodes);
    expect(r >= 0 && r < 2 ** 53).toBe(true);
    expect(Number.isSafeInteger(r)).toBe(true);
    const first = nodes.slice(0, 1);
    expect(r).not.toBe(rev(space, first));
    expect(r).toBe(rev(space, nodes));
  });
});

describe("tree request shape", () => {
  test("include is an Option<String> query field", async () => {
    const app = new Hono<OmzEnv>();
    app.onError(onError);
    app.get("/tree", (c) => json(c, queryParams(c, TreeQuery)));
    const read = async (path: string) => (await app.request(path)).json();
    expect(await read("/tree")).toEqual({ include: null });
    expect(await read("/tree?include=archived&x=1")).toEqual({ include: "archived" });
    expect(await read("/tree?include=")).toEqual({ include: "" });
    const twice = await app.request("/tree?include=a&include=b");
    expect(twice.status).toBe(400);
  });
});
