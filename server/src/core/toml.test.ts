import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { Config } from "./config.ts";
import { parseIpAddr } from "./net.ts";
import { camel, decodeToml, fromString, isTable, parseToml, struct, TomlDataError, TomlStruct, toTomlString, u16, unitEnum } from "./toml.ts";

// `testdata/toml/cases.json` contains rows printed by toml 1.2.3, toml_parser 1.1.7, and serde 1.0.230.
// Each row stores `[input, table, config, req, profiles]`.
// Tests compare acceptance and parsed values, not the crate's error messages.
//
// - `table`: `toml::from_str::<toml::Table>` returns a typed value or an error.
//   Values use forms such as `i:1`, `f:1.5`, `s:x`, `b:true`, and `d:1979-05-27`.
// - `config`: `toml::from_str::<Config>` uses omz-core's `Config`; `OK` means it loads.
// - `req`: a struct with required fields `a: u16`, `b: String`, and `c: Option<Inner>`.
//   `Inner` uses `#[serde(deny_unknown_fields)]` and contains `x: bool` plus `y: Option<IpAddr>`.
//   `#[serde(default)]` applies to `y`. Successful values use `Debug` formatting.
// - `profiles`: the profile file uses `current: Option<String>` and `profiles: BTreeMap<String, Profile>`.
//   `Profile` has `url: String` and `fingerprint: Option<String>`.
//   Blank strings become `None`; `OK` marks the default.
//
// `=table` uses the same text as the `table` column.
type Case = [input: string, table: unknown, config: string, req: string, profiles: string];

const cases = JSON.parse(readFileSync(join(import.meta.dir, "testdata/toml/cases.json"), "utf8")) as Case[];

/// Release-note differences: leap seconds parse as `:59`; fractions over nine digits are rejected instead of truncated;
/// dotted keys with 81 parts are accepted instead of rejected.
const KNOWN = new Set([
  "a = 1979-05-27T07:32:60",
  "a = 1979-05-27T07:32:00.123456789123",
  "a = 07:32:00.1234567891",
  `${"k.".repeat(80)}k = 1`,
]);

/// A value as the case table writes it, with numbers and datetimes kept comparable: floats as numbers, datetimes as
/// the text smol-toml gives for them.
function typed(value: unknown): unknown {
  if (typeof value === "string") return `s:${value}`;
  if (typeof value === "bigint") return `i:${value}`;
  if (typeof value === "boolean") return `b:${value}`;
  if (typeof value === "number") return Number.isNaN(value) ? "f:nan" : Object.is(value, -0) ? "f:-0" : value;
  if (Array.isArray(value)) return value.map(typed);
  if (isTable(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typed(v)]));
  }
  return `d:${(value as Temporal.PlainDate).toString({ timeZoneName: "never" } as object)}`;
}

/// The case table's values in the same form: Rust's float text as a number, its datetime text read back.
function expected(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.startsWith("f:")) {
      const text = value.slice(2);
      if (text === "nan" || text === "-0") return value;
      return text === "inf" ? Infinity : text === "-inf" ? -Infinity : Number(text);
    }
    if (value.startsWith("d:")) return typed(parseToml(`x = ${value.slice(2)}`).x);
    return value;
  }
  if (Array.isArray(value)) return value.map(expected);
  return Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, expected(v)]));
}

const run = (decode: () => string): string => {
  try {
    return decode();
  } catch {
    return "ERR";
  }
};
const debug = (text: string): string => JSON.stringify(text);
const option = (value: string | undefined): string => (value === undefined ? "None" : `Some(${value})`);

const REQ = struct({
  a: u16,
  b: z.string(),
  c: struct({ x: z.boolean(), y: fromString(parseIpAddr, "IP address").optional() }, true).optional(),
});
const blank = z.string().transform((text) => (text === "" ? undefined : text));
const PROFILES = struct({
  current: z.string().optional(),
  profiles: z.record(z.string(), struct({ url: z.string().default(""), fingerprint: blank.optional() })).optional(),
});

function req(input: string): string {
  const r = decodeToml(input, REQ);
  const c = r.c && `Inner { x: ${r.c.x}, y: ${option(r.c.y)} }`;
  return `OK Req { a: ${r.a}, b: ${debug(r.b)}, c: ${option(c)} }`;
}

function profiles(input: string): string {
  const r = decodeToml(input, PROFILES);
  const entries = Object.entries(r.profiles ?? {}).toSorted(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (r.current === undefined && entries.length === 0) return "OK";
  const shown = entries
    .map(([k, p]) => `${debug(k)}: Profile { url: ${debug(p.url)}, fingerprint: ${option(p.fingerprint && debug(p.fingerprint))} }`)
    .join(", ");
  return `OK Profiles { current: ${option(r.current === undefined ? undefined : debug(r.current))}, profiles: {${shown}} }`;
}

const short = (input: string, column: string, want: unknown, got: unknown): string =>
  [input.slice(0, 60), column, JSON.stringify(want).slice(0, 80), JSON.stringify(got).slice(0, 80)].join(" | ");

/// `OK…` must match exactly; any error text only needs an error.
const same = (want: string, got: string): boolean => (want.startsWith("OK") ? want === got : got === "ERR");

describe("the toml crate's texts", () => {
  const dir = mkdtempSync(join(tmpdir(), "omz-toml-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function config(input: string, index: number): string {
    const path = join(dir, `server-${index}.toml`);
    writeFileSync(path, input);
    return run(() => (Config.loadWith(path, () => undefined), "OK"));
  }

  test(`${cases.length} inputs read as toml::Table, Config and two structs as Rust read them`, () => {
    expect(cases.length).toBeGreaterThan(700);
    const wrong: unknown[] = [];
    for (const [index, [input, table, wantConfig, wantReq, wantProfiles]] of cases.entries()) {
      const tableError = typeof table === "string";
      const expand = (text: string): string => (text === "=table" ? (tableError ? table : "OK") : text);
      let got: unknown;
      try {
        got = typed(parseToml(input));
      } catch {
        got = "ERR";
      }
      const want = tableError ? "ERR" : expected(table);
      if (KNOWN.has(input)) continue;
      if (!Bun.deepEquals(got, want)) wrong.push(short(input, "table", want, got));
      const checks: [string, string, string][] = [
        ["config", expand(wantConfig), config(input, index)],
        ["req", expand(wantReq), run(() => req(input))],
        ["profiles", expand(wantProfiles), run(() => profiles(input))],
      ];
      for (const [column, w, g] of checks) if (!same(w, g)) wrong.push(short(input, column, w, g));
    }
    expect(wrong).toEqual([]);
  });
});

describe("values", () => {
  test("integers are bigint, floats number, datetimes Temporal", () => {
    const value = parseToml('b = 1\na = 2.5\nc = "x"\nd = 1979-05-27T07:32:00.5+01:30\ne = [true]\n"é" = 0x10\n["1"]\n');
    expect(value).toMatchObject({ a: 2.5, b: 1n, c: "x", e: [true], "é": 16n, "1": {} });
    expect(value.d).toBeInstanceOf(Temporal.ZonedDateTime);
    expect((value.d as Temporal.ZonedDateTime).toString({ timeZoneName: "never" })).toBe("1979-05-27T07:32:00.5+01:30");
    expect(parseToml("a = 9007199254740993").a).toBe(9007199254740993n);
    expect(Object.hasOwn(parseToml('"__proto__" = 1'), "__proto__")).toBe(true);
  });

  test("the crate's limits stay: i64 for a table, u128 for a struct, depth 80, overflowing floats, whole offsets", () => {
    expect(() => parseToml("a = 9223372036854775808")).toThrow();
    expect(parseToml("a = -9223372036854775808").a).toBe(-(2n ** 63n));
    expect(decodeToml("a = 9223372036854775808", z.object({ a: z.bigint() })).a).toBe(2n ** 63n);
    expect(() => decodeToml(`a = ${2n ** 128n}`, z.object({ a: z.bigint() }))).toThrow();
    expect(() => parseToml(`a = ${"[".repeat(81)}${"]".repeat(81)}`)).toThrow();
    expect(() => parseToml(`a = ${"[".repeat(80)}${"]".repeat(80)}`)).not.toThrow();
    expect(() => parseToml("a = 1e400")).toThrow();
    expect(parseToml("a = inf\nb = -inf").b).toBe(-Infinity);
    expect(() => parseToml("a = 1979-05-27T07:32:00+05")).toThrow();
  });

  test("serde helpers: structs from arrays, unit enums from tables, u16, FromStr, camelCase", () => {
    const s = struct({ an_a: u16, b: z.string().optional() }, true).transform(camel);
    expect(s.parse({ an_a: 1n })).toEqual({ anA: 1 });
    expect(s.parse([2n, "x", "extra"])).toEqual({ anA: 2, b: "x" });
    expect(() => s.parse({ an_a: 1n, c: 1 })).toThrow();
    expect(() => s.parse({ an_a: 1.0 })).toThrow();
    expect(() => s.parse({ an_a: 65536n })).toThrow();
    expect(() => s.parse([])).toThrow();
    expect(struct({ a: z.string() }).parse({ a: "x", other: 1 })).toEqual({ a: "x" });
    const e = unitEnum(["one", "two"]);
    expect([e.parse("one"), e.parse({ two: {} }), e.parse({ two: [] })]).toEqual(["one", "two", "two"]);
    for (const bad of ["three", { two: 1 }, { one: {}, two: {} }, ["one"], {}]) expect(() => e.parse(bad)).toThrow();
    const ip = fromString(parseIpAddr, "IP address");
    expect(ip.parse("0:0:0:0:0:ffff:102:304")).toBe("::ffff:1.2.3.4");
    expect(() => ip.parse("host")).toThrow("invalid IP address syntax");
  });
});

// Writing.
//
// Rust output fixtures use toml 1.2.3, toml_writer 1.2.0, and serde 1.0.230.
// `testdata/toml/writer.json` contains `[case, expected]` rows printed by those crates.
// `expected` stores `[to_string, to_string_pretty]`; errors use `ERR:<Display>`.
//
// A `{ w: W }` case stores a serde value with tagged forms:
// - `["s", text]` stores text; `["i", decimal]` stores an integer.
// - `["f", hex]` stores f64 bits; `["b", bool]` stores a boolean.
// - `["d", datetime]` stores a datetime; `["a", [W…]]` stores an array.
// - `["m", [[key, W]…]]` stores a `BTreeMap` of key-value pairs.
// - `["o", [[key, W]…]]` stores a struct in field order.
// - `["n"]` stores `None`; `["u", name]` stores a unit enum variant.
// - `{ t: W }` converts the same value to `toml::Value` first.
// - `{ profiles: … }` stores omz-profile's `Profiles` struct with `current` and `profiles` rows.
//
// Release notes document differences in quoting and number layout.
// The test parses both outputs and checks that they produce the same values or both reject the input.

type W = [string, unknown?];
type WriterCase = [{ w?: W; t?: W; profiles?: { current?: string; profiles: [string, Record<string, string>][] } }, (string | null)[]];

const writerCases = JSON.parse(readFileSync(join(import.meta.dir, "testdata/toml/writer.json"), "utf8")) as WriterCase[];

function f64(hex: string): number {
  return new DataView(new BigUint64Array([BigInt(`0x${hex}`)]).buffer).getFloat64(0, true);
}

/// The JS value for `w`.
function jsValue([tag, v]: W): unknown {
  switch (tag) {
    case "s":
    case "u":
    case "b":
      return v;
    case "i":
      return BigInt(v as string);
    case "f":
      return f64(v as string);
    case "d":
      return parseToml(`x = ${v as string}`).x;
    case "a":
      return (v as W[]).map(jsValue);
    case "m": {
      const out: Record<string, unknown> = {};
      for (const [key, item] of (v as [string, W][]).toReversed()) {
        Object.defineProperty(out, key, { value: jsValue(item), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    case "o":
      return new TomlStruct((v as [string, W][]).map(([key, item]) => [key, jsValue(item)] as const));
    case "n":
      return undefined;
  }
  throw new Error(`unknown tag ${tag}`);
}

function profilesValue(file: NonNullable<WriterCase[0]["profiles"]>): TomlStruct {
  const byName = new Map(file.profiles.map(([name, p]) => [name, new TomlStruct({ url: p.url, fingerprint: p.fingerprint, api_key: p.api_key, setup_token: p.setup_token, session: p.session })]));
  return new TomlStruct([
    ["current", file.current],
    ["profiles", byName],
  ]);
}

/// Release-note differences: a bare datetime document in case 5 and an i128 in an array of tables in case 7.
/// The crate refused or wrapped those two cases.
const KNOWN_WRITER = new Set([5, 7]);

/// What a written text reads back as; Rust wrote integers past i64 inside its values, so the struct range applies.
const readBack = (text: string): unknown => typed(decodeToml(text, z.unknown()));

describe("writing", () => {
  test(`${writerCases.length} values read back as what toml::to_string wrote reads`, () => {
    const wrong: unknown[] = [];
    for (const [index, [c, want]] of writerCases.entries()) {
      const value = c.profiles !== undefined ? profilesValue(c.profiles) : jsValue((c.w ?? c.t)!);
      const rust = want[0] ?? "";
      let got: unknown;
      try {
        got = readBack(toTomlString(value));
      } catch {
        got = "ERR";
      }
      const expectedBack = rust.startsWith("ERR:") ? "ERR" : readBack(rust);
      if (!Bun.deepEquals(got, expectedBack) && !KNOWN_WRITER.has(index)) wrong.push(short(String(index), JSON.stringify(c), rust, got));
    }
    expect(wrong).toEqual([]);
  });

  test("setup's server.toml files: same values, same bytes where the strings are plain", () => {
    for (const input of [
      'listen = "0.0.0.0:7443"\n[runtime]\nnamespace = "omz"\ndaemon_address = "192.0.2.5"\n[keycloak]\nadmin_password = "p\\"w\'d\\\\x"\n',
      'zz = 1\na = { b = 1, c = "x" }\nb = [1, 2]\nf = 1.0\nh = -inf\nl = "multi\\nline"\n[x.y.z]\nw = 1\n[[arr]]\na = 1\n[[arr]]\n[arr.sub]\nb = 2\n[empty]\n',
    ]) {
      expect(readBack(toTomlString(parseToml(input)))).toEqual(readBack(input));
    }
    expect(toTomlString(parseToml('listen = "0.0.0.0:7443"\n[runtime]\nnamespace = "omz"\n'))).toBe(
      'listen = "0.0.0.0:7443"\n\n[runtime]\nnamespace = "omz"\n',
    );
    expect(
      toTomlString(parseToml('domain = "work.example.com"\ndatabase_url = "postgres://u:p@db/omz"\n[keycloak]\nurl = "http://kc"\n[empty]\n[parent.child]\n')),
    ).toBe('database_url = "postgres://u:p@db/omz"\ndomain = "work.example.com"\n\n[empty]\n\n[keycloak]\nurl = "http://kc"\n\n[parent.child]\n');
    const built: Record<string, unknown> = { runtime: { namespace: "omz" }, listen: "0.0.0.0:7443" };
    (built.runtime as Record<string, unknown>).daemon_address = "192.0.2.5";
    built.vault = { url: "http://10.43.0.7:8280/vault" };
    expect(toTomlString(built)).toBe(
      'listen = "0.0.0.0:7443"\n\n[runtime]\ndaemon_address = "192.0.2.5"\nnamespace = "omz"\n\n[vault]\nurl = "http://10.43.0.7:8280/vault"\n',
    );
    expect(toTomlString({})).toBe("");
    expect(toTomlString({ empty: {} })).toBe("[empty]\n");
  });

  test("structs keep their field order, maps and objects sort by bytes, None is left out", () => {
    expect(toTomlString(new TomlStruct({ z: 1n, a: { y: 2n, b: 3n }, m: undefined, b: null, c: "x" }))).toBe('z = 1\nc = "x"\n\n[a]\nb = 3\ny = 2\n');
    expect(toTomlString(new TomlStruct([["2", 1n], ["1", 2n]]))).toBe("2 = 1\n1 = 2\n");
    expect(toTomlString({ p: { "2": 1n, "10": 2n, a: 3n } })).toBe("[p]\n10 = 2\n2 = 1\na = 3\n");
    expect(toTomlString(new Map<string, unknown>([["b", 1n], ["a", new Map([["é", true], ["z", false]])]]))).toBe('b = 1\n\n[a]\nz = false\n"é" = true\n');
    expect(toTomlString({ a: 7480n, b: 7480, c: 2.5 })).toBe("a = 7480\nb = 7480.0\nc = 2.5\n");
    expect(toTomlString({ h: -0 })).toBe("h = -0.0\n");
    expect(toTomlString({ a: [-0, 0, -0], t: { i: { z: -0 } }, u: [{ z: -0 }] })).toBe(
      "a = [ -0.0, 0.0, -0.0 ]\n\n[t.i]\nz = -0.0\n\n[[u]]\nz = -0.0\n",
    );
    expect(toTomlString({ a: [[-0], { z: -0 }] })).toBe("a = [ [ -0.0 ], { z = -0.0 } ]\n");
    expect(parseToml(toTomlString({ h: -0 })).h).toBe(-0);
    expect(() => toTomlString(7n)).toThrow();
    expect(() => toTomlString({ t: [1n, undefined] })).toThrow();
  });
});

describe("decode errors", () => {
  test("read as zod's prettified issues, not its raw issue array", () => {
    const schema = struct({ listen: fromString((text) => (text.includes(":") ? text : null), "socket address") }, true);
    let caught: unknown;
    try {
      decodeToml('listen = "nope"', schema);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TomlDataError);
    expect((caught as Error).message).toBe("✖ invalid socket address syntax\n  → at listen");
    expect(() => decodeToml('listen = "a:1"\nother = 1', schema)).toThrow(/other/);
  });

  test("a nested key and an array index make the path", () => {
    const schema = z.object({ a: z.object({ b: z.array(z.string()) }) });
    expect(() => decodeToml("a = { b = ['x', 1] }", schema)).toThrow(/→ at a\.b\[1\]/);
  });
});

test("a decode error has no cause, so a printed cause chain ends at the readable text", () => {
  let caught: unknown;
  try {
    decodeToml("a = 1", z.object({ a: z.string() }));
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TomlDataError);
  expect((caught as Error).cause).toBeUndefined();
  expect((caught as TomlDataError).issues[0]?.path).toEqual(["a"]);
});
