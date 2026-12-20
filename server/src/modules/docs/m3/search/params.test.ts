import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { encodeCursor, MAX_UUID, OmzError, uuidFromU128 } from "../../../../core/index.ts";

import { In } from "./index.ts";
import { Author, encodeScoreCursor, formPairs, formSerialize, parse, plan, SearchQuery } from "./params.ts";

function code(f: () => unknown): string {
  try {
    f();
  } catch (error) {
    if (error instanceof OmzError) return error.body().error.code;
    throw error;
  }
  throw new Error("expected an error");
}

function query(q: string): SearchQuery {
  return { ...SearchQuery.default(), q };
}

describe("params", () => {
  test("repeated spaces and labels are lists and scalars are typed", () => {
    const parsed = parse("q=road+map&space=ENG&space=OPS&label=Plan&in=title&limit=5");
    expect(parsed.q).toBe("road map");
    expect(parsed.space).toEqual(["ENG", "OPS"]);
    expect(parsed.label).toEqual(["Plan"]);
    expect(parsed.scope).toBe(In.Title);
    expect(parsed.limit).toBe(5);
    expect(parse(null).q).toBe("");
    expect(code(() => parse("q=a&limit=many"))).toBe("docs_bad_query");
    expect(code(() => parse("q=a&in=nowhere"))).toBe("docs_bad_query");
  });

  test("a plan trims lowers labels and reads its cursor", () => {
    const search = query("  plan -draft ");
    search.label = [" Road ", " "];
    search.space = ["ENG", ""];
    const id = uuidFromU128(7n);
    search.cursor = encodeCursor([0.5, id]);
    const checked = plan(search);
    expect(checked.q).toBe("plan -draft");
    expect(checked.hq).toBe("plan ");
    expect(checked.fuzzy).toBeNull();
    expect(checked.labels).toEqual(["road"]);
    expect(checked.spaces).toEqual(["ENG"]);
    expect(checked.before).toEqual([0.5, id]);
    const first = plan(query("plan"));
    expect(first.before).toEqual([Number.MAX_VALUE, MAX_UUID]);
    expect(first.fuzzy).toBe("plan");
  });

  test("queries are one to five hundred characters", () => {
    expect(() => plan(query(" "))).toThrow();
    expect(() => plan(query("a".repeat(500)))).not.toThrow();
    expect(() => plan(query("é".repeat(500)))).not.toThrow();
    expect(() => plan(query("a".repeat(501)))).toThrow();
  });

  test("authors are ids or emails", () => {
    const id = uuidFromU128(9n);
    const search = query("x");
    search.author = ` ${id} `;
    const byId = plan(search);
    expect(byId.author).toEqual({ kind: "Id", id });
    expect([byId.authorId(), byId.authorEmail()]).toEqual([id, null]);
    search.author = "Ana@Example.org";
    const byEmail = plan(search);
    expect([byEmail.authorId(), byEmail.authorEmail()]).toEqual([null, "ana@example.org"]);
    search.author = "  ";
    expect(plan(search).author).toBeNull();
    search.author = "ana";
    expect(() => plan(search)).toThrow();
  });

  // Beyond the Rust tests: the scalar texts serde accepts, read through core's `queryParams`.
  test("scalars keep serde's accepted texts", () => {
    const read = parse("limit=%2B7&semantic=false&in=body&author=a%40b.org&cursor=x&q=a%26b%3Dc+d");
    expect([read.limit, read.semantic, read.scope, read.author, read.cursor, read.q]).toEqual([
      7,
      false,
      In.Body,
      "a@b.org",
      "x",
      "a&b=c d",
    ]);
    for (const bad of ["limit=", "limit=-1", "limit=1.5", "limit=4294967296", "semantic=yes", "semantic=1", "in="]) {
      expect(code(() => parse(`q=a&${bad}`))).toBe("docs_bad_query");
    }
    expect(parse("q=a&limit=4294967295").limit).toBe(4294967295);
    expect(parse("q=a&unknown=1").q).toBe("a");
    expect(parse("q=a&updated_after=2026-12-19T10:00:00.1234567Z").updated_after).toBe("2026-12-19T10:00:00.123456Z");
    expect(parse("q=a&updated_after=2026-12-19+10:00:00%2B01:00").updated_after).toBe("2026-12-19T09:00:00Z");
    for (const bad of ["updated_after=nope", "updated_after="]) {
      expect(code(() => parse(`q=a&${bad}`))).toBe("docs_bad_query");
    }
  });

  test("pairs decode and re-encode as form_urlencoded does", () => {
    expect(formPairs("a=1&&b&=x&c=%zz+%41")).toEqual([
      ["a", "1"],
      ["b", ""],
      ["", "x"],
      ["c", "%zz A"],
    ]);
    expect(formPairs("q=%FF")).toEqual([["q", "\uFFFD"]]);
    expect(formSerialize([["q", "a b&c=é*-._~"]])).toBe("q=a+b%26c%3D%C3%A9*-._%7E");
    const pairs: [string, string][] = [["q", "x y+z%"], ["in", "title"]];
    expect(formPairs(formSerialize(pairs))).toEqual(pairs);
  });

  test("the score cursor keeps serde's float text", () => {
    const id = uuidFromU128(7n);
    expect(Buffer.from(encodeScoreCursor(1, id), "base64url").toString()).toBe(`[1.0,"${id}"]`);
    expect(plan({ ...query("x"), cursor: encodeScoreCursor(1, id) }).before).toEqual([1, id]);
    expect(code(() => plan({ ...query("x"), cursor: encodeCursor(["a", id]) }))).toBe("invalid_cursor");
    expect(code(() => plan({ ...query("x"), cursor: encodeCursor([1]) }))).toBe("invalid_cursor");
    expect(plan({ ...query("x"), cursor: encodeCursor([2, id.toUpperCase()]) }).before).toEqual([2, id]);
  });

  // Not a Rust test. URLSearchParams parses and serializes exactly as the old hand-written form_urlencoded port.
  // That port stays here as the oracle. The inputs are random strings full of escapes, `+`, `&`, `=` and bad UTF-8.
  test("urlsearchparams matches the old form_urlencoded port", () => {
    const piece = fc.constantFrom(
      ..."a b = & + % %2 %41 %zz %e2%82 %e2%82%ac %ff é 😀 ; space label %26 %3D \u0000 ~ * - . _ \ud800".split(" "),
      " ",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 14 }), (parts) => {
        const raw = parts.join("");
        const pairs = formPairs(raw);
        expect(pairs).toEqual(oldPairs(raw));
        expect(formSerialize(pairs)).toBe(oldSerialize(pairs));
        expect(formPairs(formSerialize(pairs))).toEqual(pairs);
      }),
      { numRuns: 20_000 },
    );
  });

  // Not a Rust test. release notes: text is trimmed with String.prototype.trim, which differs from Rust's
  // `str::trim` only at U+0085 (kept now) and U+FEFF (trimmed now).
  test("query text and authors trim javascript whitespace", () => {
    expect(plan(query("\u00a0road\u3000")).q).toBe("road");
    expect(plan(query("\ufeffroad\ufeff")).q).toBe("road");
    expect(plan(query("\u0085road")).q).toBe("\u0085road");
    expect(Author.parse(" \ufeffAna@Example.com ")).toEqual({ kind: "Email", email: "ana@example.com" });
  });
});

// The form_urlencoded port these helpers replaced (test oracle only).
const encoder = new TextEncoder();
const lossy = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return -1;
}

function oldDecode(bytes: Uint8Array): string {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    const [hi, lo] = [hexValue(bytes[i + 1] ?? 0), hexValue(bytes[i + 2] ?? 0)];
    if (b === 0x2b) out.push(0x20);
    else if (b === 0x25 && i + 2 < bytes.length && hi >= 0 && lo >= 0) {
      out.push(hi * 16 + lo);
      i += 2;
    } else out.push(b);
  }
  return lossy.decode(new Uint8Array(out));
}

function oldPairs(raw: string): [string, string][] {
  const bytes = encoder.encode(raw);
  const pairs: [string, string][] = [];
  for (let start = 0; start <= bytes.length; ) {
    let end = bytes.indexOf(0x26, start);
    if (end === -1) end = bytes.length;
    const segment = bytes.subarray(start, end);
    if (segment.length > 0) {
      const eq = segment.indexOf(0x3d);
      const name = eq === -1 ? segment : segment.subarray(0, eq);
      pairs.push([oldDecode(name), oldDecode(eq === -1 ? new Uint8Array(0) : segment.subarray(eq + 1))]);
    }
    start = end + 1;
  }
  return pairs;
}

function oldSerializeOne(text: string): string {
  return [...encoder.encode(text)]
    .map((b) => {
      const ch = String.fromCharCode(b);
      if (/^[A-Za-z0-9*\-._]$/.test(ch)) return ch;
      return b === 0x20 ? "+" : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

function oldSerialize(pairs: [string, string][]): string {
  return pairs.map(([key, value]) => `${oldSerializeOne(key)}=${oldSerializeOne(value)}`).join("&");
}
