import { describe, expect, test } from "bun:test";

import { decodeCursor, OmzError, queryFromUri, SerdeError, usize } from "../../core/index.ts";
import type { KcGroup } from "../identity/index.ts";

import {
  DEFAULT_KINDS,
  Directory,
  DirectoryCache,
  kinds,
  likeEscape,
  normalize,
  normalizeKeys,
  page,
  personKey,
  personOf,
  Principal,
  PrincipalQuery,
  PrincipalQuerySchema,
  type UnitKind,
  UnitKind as Units,
  unitKey,
  unitOf,
  wellFormed,
} from "./principals.ts";
// After principals.ts, which loads hub.ts before caller.ts (they import each other).
import { PRINCIPALS_TTL } from "./caller.ts";

const ID = "018f0000-0000-7000-8000-0000000000aa";
const ID_UPPER = "018F0000-0000-7000-8000-0000000000AA";
const ID_SIMPLE = "018f00000000700080000000000000aa";

/** `Uuid::from_u128(n)`. */
function u128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function group(id: number, name: string, path: string): KcGroup {
  return { id: u128(id), name, path, parent_id: null } as KcGroup;
}

function principal(n: number): Principal {
  return new Principal(`role:r${n}`, "role", null, `r${n}`, null, null, null, 5);
}

/** `err <kind>` when `Query<PrincipalQuery>` refuses the uri's query (400), else "ok". */
const queryText = (uri: string): string => {
  try {
    queryFromUri(uri, PrincipalQuerySchema);
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
  return "ok";
};

describe("principals", () => {
  test("keys normalize to one stored form", () => {
    const longRole = `role:${"r".repeat(255)}`;
    const tooLong = `role:${"r".repeat(256)}`;
    const cases: [string, string | null][] = [
      ["everyone", "everyone"],
      [" Everyone ", "everyone"],
      [`person:${ID_UPPER}`, `person:${ID}`],
      [`Person:${ID_SIMPLE}`, `person:${ID}`],
      [`DEPARTMENT:${ID}`, `department:${ID}`],
      [`team:${ID}`, `team:${ID}`],
      [`group:${ID}`, `group:${ID}`],
      ["role:Docs:Write", "role:docs:write"],
      [longRole, longRole],
      [tooLong, null],
      ["role:", null],
      ["role:a b", null],
      [`agent:${ID}`, null],
      [`everyone:${ID}`, null],
      ["person:not-an-id", null],
      ["ada@example.org", null],
      ["", null],
    ];
    for (const [raw, want] of cases) {
      expect([raw, normalize(raw)]).toEqual([raw, want]);
    }
  });

  test("only stored forms are well formed", () => {
    const cases: [string, boolean][] = [
      ["everyone", true],
      ["Everyone", false],
      [`person:${ID}`, true],
      [`person:${ID_UPPER}`, false],
      ["role:docs", true],
      ["role:Docs", false],
      ["garbage", false],
    ];
    for (const [key, want] of cases) {
      expect([key, wellFormed(key)]).toEqual([key, want]);
    }
  });

  test("person and unit keys round trip", () => {
    const id = ID;
    expect(personKey(id)).toBe(`person:${ID}`);
    expect(personOf(personKey(id))).toBe(id);
    for (const kind of [Units.Department, Units.Team, Units.Group]) {
      expect(Units.parse(Units.name(kind))).toBe(kind);
      expect(unitOf(unitKey(kind, id))).toEqual([kind, id]);
      expect(personOf(unitKey(kind, id))).toBeNull();
    }
    expect([Units.Department, Units.Team, Units.Group].map((kind) => [Units.name(kind), Units.rank(kind)])).toEqual([
      ["department", 2],
      ["team", 3],
      ["group", 4],
    ]);
    for (const key of [`person:${ID}`, "team:bad", "nocolon"]) {
      expect([key, unitOf(key)]).toEqual([key, null]);
    }
    expect(personOf("person:bad")).toBeNull();
    expect(Units.parse("person")).toBeNull();
  });

  test("normalize keys names every bad key once", () => {
    expect(normalizeKeys([`person:${ID_UPPER}`, "everyone"])).toEqual([`person:${ID}`, "everyone"]);
    let error: unknown;
    try {
      normalizeKeys(["x", "everyone", "a@b", "x"]);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OmzError);
    const err = error as OmzError;
    expect(err.body().error.code).toBe("docs_principal_form");
    expect(err.message.endsWith(": a@b, x")).toBe(true);
  });

  test("the cached directory is reused until it is thirty seconds old", () => {
    const cache = new DirectoryCache();
    // A fixed instant: `performance.now()` late in a long test process leaves too few fraction bits for the 1e-6 step.
    const at = 1_000_000;
    const directory = Directory.fromGroups([]);
    expect(cache.fresh(at)).toBeNull();
    cache.put(directory, at);
    const justBefore = at + PRINCIPALS_TTL - 1e-6;
    const seen = [cache.fresh(justBefore) !== null, cache.fresh(at + PRINCIPALS_TTL) !== null];
    expect(seen).toEqual([true, false]);
    cache.clear();
    expect(cache.fresh(at)).toBeNull();
  });

  test("the directory holds teams and other groups but no departments", () => {
    const directory = Directory.fromGroups([
      group(1, "teams", "/teams"),
      group(2, "Platform", "/teams/platform"),
      group(3, "departments", "/departments"),
      group(4, "Engineering", "/departments/engineering"),
      group(5, "On call", "/oncall"),
      group(6, "Night", "/oncall/night"),
      group(7, "Teamsters", "/teamsters"),
    ]);
    const units: [string, UnitKind, string][] = directory.units.map((unit) => [unit.id, unit.kind, unit.name]);
    expect(units).toEqual([
      [u128(2), Units.Team, "Platform"],
      [u128(5), Units.Group, "On call"],
      [u128(6), Units.Group, "Night"],
      [u128(7), Units.Group, "Teamsters"],
    ]);
    expect(directory.unit(u128(6))?.path ?? null).toBe("/oncall/night");
    expect(directory.unit(u128(4))).toBeNull();
    const cases: [string, boolean][] = [
      [unitKey(Units.Team, u128(2)), false],
      [unitKey(Units.Group, u128(5)), false],
      [unitKey(Units.Group, u128(2)), true],
      [unitKey(Units.Team, u128(5)), true],
      [unitKey(Units.Team, u128(9)), true],
      [unitKey(Units.Department, u128(9)), false],
      [personKey(u128(9)), false],
      ["everyone", false],
    ];
    for (const [key, missing] of cases) {
      expect([key, directory.missing(key)]).toEqual([key, missing]);
    }
  });

  test("like patterns match wildcards literally", () => {
    expect(likeEscape("50%_a\\b")).toBe("50\\%\\_a\\\\b");
    expect(likeEscape("plain")).toBe("plain");
  });

  test("kinds default to all but roles and refuse unknown ones", () => {
    const defaults = [...DEFAULT_KINDS];
    for (const raw of [null, "", " , "]) {
      expect(kinds(raw)).toEqual(defaults);
    }
    expect(kinds(" Person , ROLE ")).toEqual(["person", "role"]);
    let error: unknown;
    try {
      kinds("person,agent");
    } catch (e) {
      error = e;
    }
    if (!(error instanceof OmzError) || error.kind !== "bad_request") {
      throw new Error("an unknown kind must be refused");
    }
    expect(error.body().error.code).toBe("docs_unknown_kind");
    expect(error.message.startsWith("unknown kind `agent`")).toBe(true);
  });

  test("pages follow the cursor to the end", () => {
    const all = [0, 1, 2, 3, 4].map(principal);
    const query: PrincipalQuery = { ...PrincipalQuery.default(), limit: 2 };
    const seen: string[] = [];
    let pages = 0;
    while (pages < 10) {
      const found = page([...all], query);
      pages += 1;
      expect(found.items.length).toBeLessThanOrEqual(2);
      seen.push(...found.items.map((item) => item.label));
      if (found.next_cursor === null) {
        break;
      }
      query.cursor = found.next_cursor;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(["r0", "r1", "r2", "r3", "r4"]);
    const exact: PrincipalQuery = { ...PrincipalQuery.default(), limit: 5 };
    expect(page([...all], exact).next_cursor).toBeNull();
    const broken: PrincipalQuery = { ...PrincipalQuery.default(), cursor: "not a cursor" };
    expect(() => page([...all], broken)).toThrow();
  });

  // The picker's cursor is a serde `usize` (`decode_cursor::<usize>`): a float (`1.0` included) or a negative
  // number is refused (400 invalid_cursor); a u64 beyond any list is an empty page.
  test("a picker cursor is a usize as serde reads one", () => {
    const cases: [string, number | null][] = [
      ["2", 2],
      ["0", 0],
      ["1.0", null],
      ["1.5", null],
      ["1e2", null],
      ["-0", null],
      ["-1", null],
      ["18446744073709551615", 2 ** 64],
      ["18446744073709551616", null],
      ['"1"', null],
      ["null", null],
      ["[1]", null],
    ];
    for (const [text, want] of cases) {
      let got: number | null;
      try {
        got = decodeCursor(Buffer.from(text).toString("base64url"), usize());
      } catch (error) {
        expect(error).toBeInstanceOf(OmzError);
        expect([text, (error as OmzError).status(), (error as OmzError).body().error.code]).toEqual([
          text,
          400,
          "invalid_cursor",
        ]);
        got = null;
      }
      expect([text, got]).toEqual([text, want]);
    }
    const all = [0, 1, 2].map(principal);
    const far: PrincipalQuery = {
      ...PrincipalQuery.default(),
      cursor: Buffer.from("18446744073709551615").toString("base64url"),
    };
    expect(page([...all], far)).toEqual({ items: [], next_cursor: null });
  });

  // `Query<PrincipalQuery>` is one struct: a bad limit and a repeated key are refused.
  test("the picker query is one struct, read in query order", () => {
    expect(queryText("/p?limit=x&q=a&q=b")).toBe("err data");
    expect(queryText("/p?q=a&q=b&limit=x")).toBe("err data");
    expect(queryText("/p?limit=1&limit=2")).toBe("err data");
    expect(queryText("/p?limit=")).toBe("err data");
    expect(queryText("/p?limit=4294967296")).toBe("err data");
    expect(queryFromUri("/p?q=x&cursor=c&limit=7&other=1", PrincipalQuerySchema)).toEqual({
      q: "x",
      cursor: "c",
      limit: 7,
    });
  });
});
