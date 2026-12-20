import { describe, expect, test } from "bun:test";

import { deserializeJsonText, OmzError, SerdeError } from "../../core/index.ts";

import {
  accessStale,
  checkMatch,
  firstLine,
  ifMatch,
  lockout,
  noAdmin,
  PageAccessIn,
  SpaceAccessIn,
} from "./access.ts";

/** `serde_json::from_str` through core's serde layer. */
function from(raw: string, schema: typeof PageAccessIn): PageAccessIn;
function from(raw: string, schema: typeof SpaceAccessIn): SpaceAccessIn;
function from(raw: string, schema: typeof PageAccessIn | typeof SpaceAccessIn): PageAccessIn | SpaceAccessIn {
  return deserializeJsonText(raw, schema);
}

/** Whether serde refuses `raw`. */
function refused(raw: string, schema: typeof PageAccessIn | typeof SpaceAccessIn): boolean {
  try {
    deserializeJsonText(raw, schema);
  } catch (e) {
    if (e instanceof SerdeError) return true;
    throw e;
  }
  return false;
}

describe("access", () => {
  test("if match ignores quotes and weakness and refuses another tag", () => {
    expect(() => checkMatch('"ab"', null)).not.toThrow();
    expect(() => checkMatch('"ab"', "ab")).not.toThrow();
    expect(() => checkMatch('"ab"', ' W/"ab" ')).not.toThrow();
    let stale: unknown;
    try {
      checkMatch('"ab"', '"cd"');
    } catch (error) {
      stale = error;
    }
    expect(stale).toBeInstanceOf(OmzError);
    expect((stale as OmzError).body().error.code).toBe("docs_access_stale");
    const headers = new Headers();
    expect(ifMatch(headers)).toBeNull();
    headers.set("if-match", '"x"');
    expect(ifMatch(headers)).toBe('"x"');
  });

  test("refusals carry their codes", () => {
    expect(lockout().status()).toBe(409);
    expect(lockout().body().error.code).toBe("docs_acl_lockout");
    expect(noAdmin().body().error.code).toBe("docs_acl_no_admin");
    expect(accessStale().status()).toBe(409);
  });

  test("bodies refuse unknown fields and take force", () => {
    const page = from('{"restricted":true,"grants":[],"force":true,"if_match":"x"}', PageAccessIn);
    expect(page.restricted).toBe(true);
    expect(page.if_match).toBe("x");
    expect(refused('{"restricted":false,"x":1}', PageAccessIn)).toBe(true);
    const space = from('{"grants":[],"force":true}', SpaceAccessIn);
    expect(space.force).toBe(true);
    expect(refused('{"grants":[],"etag":"x"}', SpaceAccessIn)).toBe(true);
  });

  // TS only: Fetch joins repeated header lines; Rust's `HeaderMap::get` read the first one.
  test("if match reads the first of repeated header lines", () => {
    const twice = new Headers();
    twice.append("if-match", '"x"');
    twice.append("if-match", '"y"');
    expect(twice.get("if-match")).toBe('"x", "y"');
    expect(ifMatch(twice)).toBe('"x"');
    expect(() => checkMatch('"x"', ifMatch(twice))).not.toThrow();
    expect(() => checkMatch('"y"', ifMatch(twice))).toThrow();
    // A comma inside quotes stays in the first line; a later line that is not visible ASCII does not matter.
    const quoted = new Headers();
    quoted.append("if-match", '"a,b"');
    quoted.append("if-match", "\u00ff");
    expect(ifMatch(quoted)).toBe('"a,b"');
    const opaque = new Headers();
    opaque.append("if-match", '"x"\u00ff');
    opaque.append("if-match", '"y"');
    expect(ifMatch(opaque)).toBeNull();
    expect(firstLine("")).toBe("");
    expect(firstLine('W/"x"')).toBe('W/"x"');
    expect(firstLine(', "x"')).toBe("");
  });

  test("if match trims what str trim trims", () => {
    // `String.prototype.trim`: U+00A0 and U+FEFF are trimmed, U+0085 is not.
    expect(() => checkMatch('"ab"', '\u00a0"ab"\u00a0')).not.toThrow();
    // release notes: an `if_match` padded with U+0085 fails to match. One padded with U+FEFF matches.
    expect(() => checkMatch('"ab"', '"ab"\u0085')).toThrow();
    expect(() => checkMatch('"ab"', '\ufeff"ab"')).not.toThrow();
  });

  test("access bodies take every optional field missing null or set", () => {
    for (const raw of ['{"grants":[]}', '{"grants":[],"force":null,"if_match":null}']) {
      const space = from(raw, SpaceAccessIn);
      expect([raw, space.force ?? null, space.if_match ?? null]).toEqual([raw, null, null]);
    }
    const set = from('{"grants":[],"force":false,"if_match":"t"}', SpaceAccessIn);
    expect([set.force, set.if_match]).toEqual([false, "t"]);
    expect(refused("{}", SpaceAccessIn)).toBe(true);
    for (const raw of ['{"restricted":false}', '{"restricted":false,"grants":null,"force":null,"if_match":null}']) {
      const page = from(raw, PageAccessIn);
      expect([raw, page.grants ?? null, page.if_match ?? null]).toEqual([raw, null, null]);
    }
    expect(refused('{"grants":[]}', PageAccessIn)).toBe(true);
    expect(refused('{"restricted":null}', PageAccessIn)).toBe(true);
  });
});
