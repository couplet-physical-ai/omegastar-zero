// What axum 0.8.9, serde_json 1.0.157 and serde_derive 1.0.230 accepted, and the values.
// The cases are catch-all path parameters, `Value` fields through `jsonBody`, byte order marks and exact integers.
// Field and container defaults and recursive schemas follow.
// Texts are zod's, or the glue's own.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";

import { pathParam, pathTuple, jsonBody, type OmzEnv, onError } from "../hono.ts";
import { jsonText } from "../json.ts";
import {
  deserializeJson,
  deserializeQuery,
  deserializeValue,
  fromStr,
  i64Exact,
  isizeExact,
  pathBuf,
  SerdeError,
  serde,
  string,
  u32,
  u64Exact,
  usizeExact,
  value,
} from "./index.ts";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function failure(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return e.message;
    throw e;
  }
  throw new Error("no error");
}

/// `[kind, path]` of a refusal.
function refusal(run: () => unknown): [string, string] {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return [e.kind, e.path];
    throw e;
  }
  throw new Error("no error");
}

describe("catch-all path parameters", () => {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.get("/files/:path{.+}", (c) => c.text(pathParam(c, "path")));
  app.get("/repo/:id/tree/:path{.+}", (c) => c.text(pathTuple(c, [["id", "string"], ["path", "string"]] as const).join("|")));

  const get = async (path: string): Promise<[number, string]> => {
    const res = await app.request(path);
    return [res.status, await res.text()];
  };
  test("the rest of the path, percent-decoded as one value", async () => {
    expect(await get("/files/a")).toEqual([200, "a"]);
    expect(await get("/files/a/b%20c/d")).toEqual([200, "a/b c/d"]);
    expect(await get("/files/a%2Fb")).toEqual([200, "a/b"]);
    expect(await get("/files/a/%ff")).toEqual([400, "Invalid URL: Invalid UTF-8 in `path`"]);
    expect(await get("/repo/x%20y/tree/src/m%C3%A9.rs")).toEqual([200, "x y|src/mé.rs"]);
    expect(await get("/repo/%ff/tree/src")).toEqual([400, "Invalid URL: Invalid UTF-8 in `id`"]);
  });
});

describe("Value fields through jsonBody", () => {
  test("keep 7.0, big integers and sorted keys without a second parse", async () => {
    const app = new Hono<OmzEnv>();
    app.onError(onError);
    const Body = z.object({ name: z.string(), data: value(), more: z.unknown().nullish() });
    app.post("/", async (c) => c.text(jsonText(await jsonBody(c, Body))));
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"name":"n","data":{"z":7.0,"a":[18446744073709551615,1e2,-0.0]},"more":{"b":1,"a":2.50}}',
    });
    expect(await res.text()).toBe('{"name":"n","data":{"a":[18446744073709551615,100.0,-0.0],"z":7.0},"more":{"a":2.5,"b":1}}');
  });
});

describe("byte order marks", () => {
  test("kept in query values, refused at the start of JSON", () => {
    expect(deserializeQuery("q=%EF%BB%BFx", z.object({ q: string() }))).toEqual({ q: "\u{feff}x" });
    let kind = "";
    try {
      deserializeJson(Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), z.object({}));
    } catch (e) {
      kind = (e as SerdeError).kind;
    }
    expect(kind).toBe("syntax");
  });
});

describe("exact integers", () => {
  test("bigints from JSON, query and Value, in range", () => {
    const S = z.object({ i: i64Exact(), u: u64Exact(), n: usizeExact().nullish(), m: isizeExact().nullish() });
    expect(deserializeJson(enc('{"i":-9007199254740993,"u":18446744073709551615}'), S)).toEqual({
      i: -9_007_199_254_740_993n,
      u: 18_446_744_073_709_551_615n,
    });
    expect(deserializeJson(enc('{"i":1,"u":2,"n":3,"m":-4}'), S)).toEqual({ i: 1n, u: 2n, n: 3n, m: -4n });
    expect(deserializeQuery("i=9223372036854775807&u=9007199254740993", S)).toEqual({
      i: 9_223_372_036_854_775_807n,
      u: 9_007_199_254_740_993n,
    });
    expect(deserializeValue({ i: JSON.rawJSON("9007199254740993"), u: 0 }, S)).toEqual({ i: 9_007_199_254_740_993n, u: 0n });
    expect(failure(() => deserializeJson(enc('{"i":9223372036854775808,"u":0}'), S))).toStartWith("i: ");
    expect(failure(() => deserializeJson(enc('{"i":0,"u":-1}'), S))).toStartWith("u: ");
    expect(refusal(() => deserializeQuery("i=9223372036854775808&u=0", S))).toEqual(["data", "i"]);
    expect(jsonText({ u: 18_446_744_073_709_551_615n })).toBe('{"u":18446744073709551615}');
  });
});

describe("defaults", () => {
  const Inner = serde(z.object({ a: z.string() }), { name: "Inner", default: true });
  test("a struct's container default does not make a field of its type optional", () => {
    const Outer = serde(z.object({ m: Inner }), { name: "Outer" });
    expect(failure(() => fromStr(Outer, "{}"))).toBe("`m` is required");
    expect(fromStr(Outer, '{"m":{}}')).toEqual({ m: { a: "" } });
    const Contained = serde(z.object({ a: z.string() }), { name: "C", containerDefault: true });
    expect(fromStr(Contained, "{}")).toEqual({ a: "" });
  });

  test("a field's default on a wrapper is not the struct's container default", () => {
    const Seq = serde(z.object({ a: u32(), b: z.string() }), { name: "Seq" });
    const Outer = serde(z.object({ s: serde(Seq.nullish(), { default: true }) }), { name: "Outer" });
    expect(fromStr(Outer, "{}")).toEqual({});
    expect(failure(() => fromStr(Outer, '{"s":{}}'))).toBe("`a` is required");
    const Field = serde(z.object({ m: serde(Inner, { fieldDefault: true }) }), { name: "F" });
    expect(fromStr(Field, "{}")).toEqual({ m: { a: "" } });
  });

  test("a defaulted missing field does not run the field's transforms (no deserialize_with on Default)", () => {
    let runs = 0;
    const S = z.object({
      t: serde(
        z.string().transform((s) => {
          runs += 1;
          return s.toUpperCase();
        }),
        { default: true },
      ),
    });
    expect(fromStr(S, "{}")).toEqual({ t: "" });
    expect(runs).toBe(0);
    expect(fromStr(S, '{"t":"x"}')).toEqual({ t: "X" });
  });
});

describe("recursive schemas", () => {
  type Node = { name: string; kind: "dir" | "file"; kids: Node[] };
  const NodeSchema: z.ZodType<Node> = z.lazy(() =>
    serde(z.object({ name: z.string(), kind: z.enum(["dir", "file"]), kids: z.array(NodeSchema) }), { name: "Node" }),
  );
  test("keep their shape at every depth", () => {
    const text = '{"name":"a","kind":"dir","kids":[{"name":"b","kind":"dir","kids":[{"name":"c","kind":"file","kids":[]}]}]}';
    expect(fromStr(NodeSchema, text)).toEqual(JSON.parse(text));
    expect(
      failure(() => fromStr(NodeSchema, '{"name":"a","kind":"dir","kids":[{"name":"b","kind":"dir","kids":[{"name":"c","kind":"x","kids":[]}]}]}')),
    ).toStartWith("`x` is not a known variant");
    expect(
      failure(() => deserializeJson(enc('{"name":"a","kind":"dir","kids":[{"name":"b","kind":"dir","kids":[{"name":"c","kind":"file","kids":5}]}]}'), NodeSchema)),
    ).toStartWith("kids[0].kids[0].kids: ");
  });
});

describe("PathBuf", () => {
  test("is a string", () => {
    expect(fromStr(z.object({ p: pathBuf() }), '{"p":"/a"}')).toEqual({ p: "/a" });
    expect(failure(() => fromStr(z.object({ p: pathBuf() }), '{"p":1}'))).toBeString();
  });
});

const body = (c: string) => `{"status":"valid","identifier":{"type":"dns","value":"a"},"challenges":[${c}]}`;

describe("#[serde(other)]", () => {
  // rustls-acme 0.15.4's `ChallengeType` through serde_json 1.0.157 (texts from setup's Rust probe).
  const ChallengeType = serde(z.enum(["http-01", "dns-01", "tls-alpn-01", "unknown"]), { name: "ChallengeType", other: "unknown" });
  const Challenge = serde(
    z.object({ type: ChallengeType, url: z.string(), token: serde(z.string(), { default: true }) }),
    { name: "Challenge" },
  );
  const Auth = serde(
    z.object({
      status: z.enum(["pending", "valid", "invalid", "revoked", "expired", "deactivated"]),
      identifier: z.object({ type: z.string(), value: z.string() }),
      challenges: z.array(Challenge),
    }),
    { name: "Auth" },
  );
  test("unknown names read as the other variant; other shapes are refused as serde refused them", () => {
    // `syntax`: serde_json's peek error (axum 400); `data`: 422.
    const cases: [string, string][] = [
      ['{"type":true,"url":"u"}', "ERR syntax"],
      ['{"type":null,"url":"u"}', "ERR syntax"],
      ['{"type":[1],"url":"u"}', "ERR syntax"],
      ['{"type":12345,"url":"u"}', "ERR syntax"],
      ['{"type":-1.5,"url":"u"}', "ERR syntax"],
      ['{"type" :  true ,"url":"u"}', "ERR syntax"],
      ['{"type":{"http-01":1},"url":"u"}', "ERR data"],
      ['{"type":{"http-01":null,"x":1},"url":"u"}', "ERR syntax"],
      ['{"type":{"http-01":null},"url":"u"}', "OK http-01"],
      ['{"type":{"zzz":null},"url":"u"}', "OK unknown"],
      ['{"type":"zzz","url":"u"}', "OK unknown"],
      ['{"type":"Http01","url":"u"}', "OK unknown"],
    ];
    for (const [c, want] of cases) {
      let got: string;
      try {
        got = `OK ${(fromStr(Auth, body(c)) as { challenges: { type: string }[] }).challenges[0]?.type}`;
      } catch (e) {
        got = `ERR ${(e as SerdeError).kind}`;
      }
      expect(`${c} ${got}`).toBe(`${c} ${want}`);
    }
  });
});

describe("deserialize_with on an Option", () => {
  test("the hook gets null for null, is not run for a defaulted missing field, and missing is an error without one", () => {
    const seen: unknown[] = [];
    const hook = (v: string | null | undefined): string => {
      seen.push(v);
      return `hook:${v}`;
    };
    const With = serde(z.object({ x: serde(z.string().nullish().transform(hook), { default: true }), n: u32() }), { name: "W2" });
    const Without = serde(z.object({ x: z.string().nullish().transform(hook), n: u32() }), { name: "W3" });
    expect(fromStr(With, '{"n":1}') as unknown).toEqual({ n: 1 });
    expect(fromStr(With, '{"x":null,"n":1}')).toEqual({ x: "hook:null", n: 1 });
    expect(fromStr(Without, '{"x":"a","n":1}')).toEqual({ x: "hook:a", n: 1 });
    expect(deserializeValue({ x: null, n: 1 }, Without)).toEqual({ x: "hook:null", n: 1 });
    expect(failure(() => fromStr(Without, '{"n":1}'))).toBe("`x` is required");
    expect(failure(() => deserializeQuery("n=1", Without))).toBe("`x` is required");
    expect(seen).toEqual([null, "a", null]);
  });
});

describe("recursive schemas through getters", () => {
  test("an Option, a transform and a tagged union keep their shape at depth 3", () => {
    const T = serde(
      z.object({
        n: u32(),
        get next() {
          return T.nullish();
        },
        get up(): z.ZodType {
          return T.transform((t) => ({ ...t, up: true })).nullish();
        },
        get kids() {
          return z.array(U);
        },
      }),
      { name: "T" },
    );
    const U = serde(
      z.discriminatedUnion("k", [
        z.object({ k: z.literal("leaf") }),
        z.object({
          k: z.literal("node"),
          get t() {
            return T;
          },
        }),
      ]),
      { name: "U" },
    );
    const text = '{"n":1,"kids":[{"k":"node","t":{"n":2,"next":{"n":3,"kids":[]},"up":{"n":4,"kids":[]},"kids":[{"k":"leaf"}]}}]}';
    expect(fromStr(T, text) as unknown).toEqual({
      n: 1,
      kids: [{ k: "node", t: { n: 2, next: { n: 3, kids: [] }, up: { n: 4, kids: [], up: true }, kids: [{ k: "leaf" }] } }],
    });
    expect(refusal(() => deserializeJson(enc('{"n":1,"kids":[{"k":"node","t":{"n":2,"kids":[{"k":"x"}]}}]}'), T))).toEqual(["data", "kids[0]"]);
    expect(failure(() => deserializeJson(enc('{"n":1,"next":{"n":2,"next":{"next":null}}}'), T))).toBe("next.next: `n` is required");
  });
});
