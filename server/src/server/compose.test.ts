import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import type { OmzEnv } from "../core/index.ts";
import { compose, EmptySegments, fillEmptySegments, Node, type Route, routeTree, type Segment } from "./compose.ts";

function erp(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("/api/v1/erp/*", async (c, next) => {
    await next();
    c.res.headers.set("x-erp-layer", "1");
  });
  app.get("/api/v1/erp/items", (c) => c.text("items"));
  return app;
}

function notFound(): Response {
  return new Response("fallback", { status: 404 });
}

function proxy(): Hono<OmzEnv> {
  return new Hono<OmzEnv>().all("/api/*", (c) => c.text("proxy", 404));
}

describe("compose", () => {
  test("a layer over a subtree (use(\"/prefix/*\")) is no route: other paths fall through as in axum", async () => {
    const app = compose(
      routeTree([
        { app: erp(), gate: undefined },
        { app: proxy(), gate: undefined },
      ]),
      () => new Response("fallback", { status: 404 }),
      [],
    );
    const items = await app.request("/api/v1/erp/items");
    expect([items.status, await items.text(), items.headers.get("x-erp-layer")]).toEqual([200, "items", "1"]);
    const unknown = await app.request("/api/v1/erp/unknown");
    expect([unknown.status, await unknown.text()]).toEqual([404, "proxy"]);
    const wrong = await app.request("/api/v1/erp/items", { method: "POST" });
    expect([wrong.status, wrong.headers.get("allow")]).toEqual([405, "GET,HEAD"]);
  });

  test("an empty last segment is no parameter, and a catch-all needs a non-empty rest, as in matchit", async () => {
    const keys = new Hono<OmzEnv>()
      .get("/api/keys/:id", (c) => c.text(`key ${c.req.param("id")}`))
      .get("/api/v1/chat/*", (c) => c.text("chat"));
    const app = compose(
      routeTree([
        { app: keys, gate: undefined },
        { app: proxy(), gate: undefined },
      ]),
      notFound,
      [],
    );
    const answers = async (path: string): Promise<string> => (await app.request(path)).text();
    expect(await answers("/api/keys/7")).toBe("key 7");
    expect(await answers("/api/keys/")).toBe("proxy");
    expect(await answers("/api/v1/chat/x")).toBe("chat");
    expect(await answers("/api/v1/chat/")).toBe("proxy");
    expect(await answers("/api/")).toBe("fallback");
  });

  test("an empty segment before the last is a parameter in the owner's router too, as in matchit", async () => {
    const pages = new Hono<OmzEnv>();
    pages.use("/api/pages/:id/*", async (c, next) => {
      await next();
      c.res.headers.set("x-pages-layer", `[${c.req.param("id") ?? ""}]`);
    });
    pages.get("/api/pages/:id/comments", (c) => c.text(`comments [${c.req.param("id")}]`));
    pages.post("/api/pages/:id/comments", (c) => c.text(`posted [${c.req.param("id")}]`));
    pages.get("/api/pages/:id/files/:name", (c) => c.text(`file [${c.req.param("id")}] [${c.req.param("name")}]`));
    pages.get("/api/raw/:path{.+}", (c) => c.text(`raw [${c.req.param("path")}]`));
    const app = compose(
      routeTree([
        { app: pages, gate: undefined },
        { app: proxy(), gate: undefined },
      ]),
      notFound,
      [],
    );
    const answers = async (path: string, method = "GET"): Promise<[string, string | null]> => {
      const response = await app.request(path, { method });
      return [await response.text(), response.headers.get("x-pages-layer")];
    };
    expect(await answers("/api/pages//comments")).toEqual(["comments []", "[]"]);
    expect(await answers("/api/pages//comments", "POST")).toEqual(["posted []", "[]"]);
    expect(await answers("/api/pages/7/comments")).toEqual(["comments [7]", "[7]"]);
    expect(await answers("/api/pages//files/a")).toEqual(["file [] [a]", "[]"]);
    expect(await answers("/api/raw/a//b")).toEqual(["raw [a//b]", null]);
    // The last segment still never matches a parameter when it is empty.
    expect(await answers("/api/pages//files/")).toEqual(["proxy", null]);
    expect(await answers("/api/pages//")).toEqual(["proxy", null]);
  });

  test("the owner's router puts the empty segments back in both of Hono's match shapes", () => {
    // RegExpRouter answers with an index map and a stash.
    const stash = new EmptySegments<string>();
    stash.add("GET", "/a/:id/b", "plain");
    const [found, values] = stash.match("GET", "/a//b") as [[string, Record<string, number>][], string[]];
    expect(found.map(([handler, map]) => [handler, values[map["id"] as number]])).toEqual([["plain", ""]]);
    // A pattern RegExpRouter refuses makes Hono fall back to TrieRouter, which answers with the parameters.
    const trie = new EmptySegments<string>();
    trie.add("GET", "/a/:id/b", "plain");
    trie.add("GET", "/a/:n{[0-9]+}/b", "number");
    trie.add("GET", "/c/:rest{.+}", "rest");
    const [all] = trie.match("GET", "/a//b") as [[string, Record<string, string>][]];
    expect(all).toEqual([["plain", { id: "" }]]);
    expect(trie.match("GET", "/c/x//y")).toEqual([[["rest", { rest: "x//y" }]]]);
    expect(trie.match("GET", "/a/7/b")).toEqual([
      [
        ["plain", { id: "7" }],
        ["number", { n: "7" }],
      ],
    ]);
  });

  test("only empty segments before the last get a stand-in", () => {
    expect(fillEmptySegments("/a/b")).toBe("/a/b");
    expect(fillEmptySegments("/a//b")).toBe("/a/\uD800/b");
    expect(fillEmptySegments("/a///b/")).toBe("/a/\uD800/\uD800/b/");
    expect(fillEmptySegments("/a//")).toBe("/a/\uD800/");
    expect(fillEmptySegments("//")).toBe("/\uD800/");
    expect(fillEmptySegments("/")).toBe("/");
  });

  test("paths match on their raw bytes: an escaped static name is a parameter, a bad escape matches", async () => {
    const items = new Hono<OmzEnv>()
      .get("/api/v1/erp/items", (c) => c.text("items"))
      .get("/api/v1/erp/:id", () => new Response("one"));
    const app = compose(routeTree([{ app: items, gate: undefined }]), notFound, []);
    const answers = async (path: string): Promise<string> => (await app.request(path)).text();
    expect(await answers("/api/v1/erp/items")).toBe("items");
    expect(await answers("/api/v1/erp/it%65ms")).toBe("one");
    expect(await answers("/api/v1/erp/%zz")).toBe("one");
    expect(await answers("/api/v1/%65rp/items")).toBe("fallback");
  });
});

/// The v0.2.5 main-listener paths come from `tests/parity/golden/routes.json`.
/// The legacy matchit tree in `compose.ts` picked one probe path per case.
/// An index identifies the selected path; -1 means no match.
/// `evidence` contains the library-scan probes. Route parameters are filled with numbers, sibling static names,
/// empty strings, `a%2Fb` and `x.y`. Some probes add a trailing slash or extra segment.
/// `extra` adds one change to each probe: an escaped byte, a bad escape, a doubled slash, a slash added or removed,
/// or `//` appended.
const dir = new URL("testdata/compose/", import.meta.url);
const paths = (await Bun.file(new URL("routes.json", dir)).json()) as string[];
type Probes = Record<"evidence" | "extra", [string, number][]>;
const probes = (await Bun.file(new URL("probes.json", dir)).json()) as Probes;

function name(index: number): string {
  return paths[index] ?? "none";
}

function segments(path: string): Segment[] {
  return path
    .slice(1)
    .split("/")
    .map((part): Segment => {
      if (part.startsWith("{*")) return { kind: "catch_all", re: null };
      if (part.startsWith("{")) return { kind: "param", re: null };
      return { kind: "static", text: part };
    });
}

describe("matching the v0.2.5 routes as matchit", () => {
  const tree = new Node();
  const routes = new Map<Route, number>();
  for (const [index, path] of paths.entries()) {
    const route: Route = { methods: [], any: true, allow: "", gate: undefined, forward: () => Promise.resolve(null) };
    routes.set(route, index);
    tree.insert(segments(path), route);
  }
  const picked = (probe: string): number => {
    const route = tree.match(probe);
    return route === undefined ? -1 : (routes.get(route) as number);
  };

  for (const set of ["evidence", "extra"] as const) {
    test(`every ${set} probe picks matchit's route`, () => {
      const wrong = probes[set].filter(([probe, want]) => picked(probe) !== want);
      expect(wrong.map(([probe, want]) => `${probe} wants ${name(want)}, got ${name(picked(probe))}`)).toEqual([]);
      expect(probes[set].length).toBe(set === "evidence" ? 2308 : 2162);
    });
  }
  test("the paths are the 349 main-listener paths", () => {
    expect(paths.length).toBe(349);
  });
});
