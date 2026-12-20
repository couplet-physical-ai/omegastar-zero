import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { type RawResponse, type Transport, webTransport } from "../api/transport";
import { KIND_LIMIT, hitPath, menuHits, searchMentionKinds } from "./mentionSearch";

const hit = (kind: string, id: string, label = `${kind} ${id}`) => ({ kind, id, label, detail: "", url: `/${kind}/${id}`, markup: `@[${label}](${kind}:${id})` });
const reply = (status: number, body: unknown): RawResponse => ({ status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(body)) });

/** Answers each `mentions.search` with the next of `pages`. */
function serve(pages: RawResponse[], asked: string[] = []): Transport {
  return {
    request: (_method, path) => {
      asked.push(path);
      return Promise.resolve(pages[asked.length - 1] ?? reply(500, {}));
    },
    stream: () => () => undefined,
    url: (path) => path,
    blobUrl: (path) => Promise.resolve(path),
  };
}

afterEach(() => useTransport(webTransport));

describe("menuHits", () => {
  it("leaves out people, pages, tasks and hits that are no mention, keeps each once, groups by kind", () => {
    const hits = [hit("person", "p1"), hit("note", "n1"), hit("doc", "d1"), hit("file", "f1"), hit("task", "t1"), hit("note", "n2"), hit("note", "n1"), hit("Bad", "x"), hit("note", "a$b"), hit("note", "n3", " ")];
    expect(menuHits(hits).map((one) => `${one.kind}:${one.id}`)).toEqual(["note:n1", "note:n2", "file:f1"]);
  });

  it("keeps at most KIND_LIMIT of a kind", () => {
    const many = Array.from({ length: KIND_LIMIT + 3 }, (_, index) => hit("file", `f${index}`));
    expect(menuHits([...many, hit("note", "n1")]).map((one) => one.id)).toEqual([...many.slice(0, KIND_LIMIT).map((one) => one.id), "n1"]);
  });
});

describe("searchMentionKinds", () => {
  it("asks nothing for a blank query", async () => {
    const asked: string[] = [];
    useTransport(serve([], asked));
    expect(await searchMentionKinds("   ")).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("asks every kind the caller may read, follows the cursor, and remembers the hits' paths", async () => {
    const asked: string[] = [];
    useTransport(serve([
      reply(200, { items: [hit("person", "p1"), hit("doc", "d1")], next_cursor: "c1" }),
      reply(200, { items: [hit("doc", "d2"), hit("note", "n1")], next_cursor: null }),
    ], asked));
    const found = await searchMentionKinds(" ada   love ");
    expect(found.map((one) => one.id)).toEqual(["n1"]);
    expect(asked).toEqual(["/api/v1/mentions/search?q=ada+love&limit=50", "/api/v1/mentions/search?q=ada+love&limit=50&cursor=c1"]);
    expect(hitPath({ kind: "note", id: "n1" })).toBe("/note/n1");
    expect(hitPath({ kind: "doc", id: "d1" })).toBeNull();
  });

  it("stops after three pages, or once a page ends in a kind that fills its rows", async () => {
    const asked: string[] = [];
    const people = Array.from({ length: 50 }, (_, index) => hit("person", `p${index}`));
    useTransport(serve([1, 2, 3, 4].map(() => reply(200, { items: people, next_cursor: "more" })), asked));
    expect(await searchMentionKinds("a")).toEqual([]);
    expect(asked).toHaveLength(3);
    const files = Array.from({ length: KIND_LIMIT }, (_, index) => hit("file", `f${index}`));
    asked.length = 0;
    useTransport(serve([reply(200, { items: files, next_cursor: "more" })], asked));
    expect((await searchMentionKinds("a")).length).toBe(KIND_LIMIT);
    expect(asked).toHaveLength(1);
  });

  it("fails when the first page fails, and keeps what came when a later page fails", async () => {
    useTransport(serve([reply(403, { error: { code: "forbidden", message: "no" } })]));
    await expect(searchMentionKinds("a")).rejects.toThrow();
    useTransport(serve([reply(200, { items: [hit("note", "n1")], next_cursor: "more" }), reply(500, {})]));
    expect((await searchMentionKinds("a")).map((one) => one.id)).toEqual(["n1"]);
  });

  it("never takes a path that leaves the app", async () => {
    useTransport(serve([reply(200, { items: [{ ...hit("note", "far"), url: "//elsewhere.example/x" }, { ...hit("note", "js"), url: "javascript:alert(1)" }], next_cursor: null })]));
    expect((await searchMentionKinds("a")).length).toBe(2);
    expect(hitPath({ kind: "note", id: "far" })).toBeNull();
    expect(hitPath({ kind: "note", id: "js" })).toBeNull();
  });
});
