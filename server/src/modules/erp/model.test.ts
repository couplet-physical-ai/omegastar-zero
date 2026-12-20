import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import {
  ErpError,
  type Paging,
  decimal,
  extendPath,
  flag,
  formSegment,
  jsonNumber,
  moneyOf,
  number,
  optional,
  pagingLimit,
  pagingPage,
  pagingStart,
  parseDecimal,
  snake,
  state,
  text,
} from "./model.ts";

const at = (base: string, segment: string) => extendPath(new URL(base), ["app", segment])?.href ?? null;

describe("model", () => {
  test("money is a two place decimal string", () => {
    expect(moneyOf(1250, "USD").amount).toBe("1250.00");
    expect(moneyOf(0.1 + 0.2, "EUR").amount).toBe("0.30");
    expect(moneyOf(-0.001, "EUR").amount).toBe("0.00");
    expect(moneyOf(-12.5, "EUR").amount).toBe("-12.50");
    expect(moneyOf(null, "EUR").amount).toBe("0.00");
    expect(moneyOf(3, "EUR").currency).toBe("EUR");
    expect(decimal(2.0, 0)).toBe("2");
  });

  test("decimals from requests are checked", () => {
    expect(parseDecimal("12")).toBe(12.0);
    expect(parseDecimal(" -3.50 ")).toBe(-3.5);
    expect(parseDecimal("0.125")).toBe(0.125);
    for (const bad of ["", "-", "1.", ".5", "1e3", "1,000", "12a", "--1", "1.2.3", "NaN"]) {
      expect(parseDecimal(bad)).toBeNull();
    }
  });

  test("quantities drop trailing zeros", () => {
    expect(number({ qty: 2.5 }, "qty")).toBe("2.5");
    expect(number({ qty: 10 }, "qty")).toBe("10");
    expect(number({ qty: 0 }, "qty")).toBe("0");
    expect(number({ qty: 1.0006 }, "qty")).toBe("1.001");
    expect(number({}, "qty")).toBe("0");
    expect(number({ qty: -0.0001 }, "qty")).toBe("0");
  });

  test("cursors carry the offset", () => {
    const first: Paging = { limit: 2, cursor: null };
    expect(pagingStart(first)).toBe(0n);
    const page = pagingPage(first, 0, [1, 2, 3]);
    expect(page.items).toEqual([1, 2]);
    const next: Paging = { limit: 2, cursor: page.next_cursor };
    expect(pagingStart(next)).toBe(2n);
    const last = pagingPage(next, 2, [3]);
    expect(last.items).toEqual([3]);
    expect(last.next_cursor).toBeNull();
    const exact = pagingPage(first, 0, [1, 2]);
    expect(exact.next_cursor).toBeNull();
    const bad: Paging = { limit: null, cursor: "nope" };
    let thrown: unknown = null;
    try {
      pagingStart(bad);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OmzError);
    expect((thrown as OmzError).status()).toBe(400);
    expect((thrown as OmzError).body().error.code).toBe("invalid_cursor");
    const empty: Paging = { limit: null, cursor: "" };
    expect(pagingStart(empty)).toBe(0n);
  });

  test("limits are clamped", () => {
    expect(pagingLimit({ limit: null, cursor: null })).toBe(50);
    expect(pagingLimit({ limit: 0, cursor: null })).toBe(1);
    expect(pagingLimit({ limit: 500, cursor: null })).toBe(200);
    expect(pagingLimit({ limit: 7, cursor: null })).toBe(7);
  });

  test("field errors name the fields", async () => {
    const response = ErpError.field("supplier", "is required").intoResponse();
    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      error: { code: string; message: string; hint: string; fields: Record<string, string> };
    };
    expect(body.error.code).toBe("erp_invalid");
    expect(Object.keys(body.error.fields)).toEqual(["supplier"]);
    expect(body.error.fields.supplier).toBe("is required");
    expect(body.error.message).toBe("supplier: is required");
    expect(body.error.hint).toContain("error.fields");
    const core = ErpError.fromCore(OmzError.notFound("bill")).intoResponse();
    expect(core.status).toBe(404);
    const many = new ErpError({ kind: "Invalid", code: "x", message: "m", fields: {} });
    expect(many.intoResponse().status).toBe(422);
  });

  test("frappe values read safely", () => {
    expect(snake("To Receive and Bill")).toBe("to_receive_and_bill");
    expect(snake("Partly Paid")).toBe("partly_paid");
    expect(snake("")).toBe("");
    expect(state(0)).toBe("draft");
    expect(state(1)).toBe("submitted");
    expect(state(2)).toBe("cancelled");
    expect(state(null)).toBe("draft");
  });

  test("frappe fields read safely", () => {
    const doc = { a: "x", n: 3, f: 1, z: 0, e: "" };
    expect(text(doc, "a")).toBe("x");
    expect(text(doc, "n")).toBe("3");
    expect(text(doc, "missing")).toBe("");
    expect(optional(doc, "e")).toBeNull();
    expect(optional(doc, "a")).toBe("x");
    expect(flag(doc, "f")).toBe(true);
    expect(flag(doc, "z")).toBe(false);
    expect(flag(doc, "missing")).toBe(false);
  });

  // Not a Rust test: Rust's float formatting and serde_json's number display.
  test("numbers format as Rust formats them", () => {
    expect(decimal(0.125, 2)).toBe("0.12");
    expect(decimal(0.375, 2)).toBe("0.38");
    expect(decimal(2.5, 0)).toBe("2");
    expect(decimal(3.5, 0)).toBe("4");
    expect(decimal(1.005, 2)).toBe("1.00");
    expect(decimal(1e21, 2)).toBe("1000000000000000000000.00");
    expect(decimal(-0, 2)).toBe("0.00");
    expect(jsonNumber(2.5)).toBe("2.5");
    expect(jsonNumber(1e20)).toBe("1e+20");
    expect(jsonNumber(1e19)).toBe("10000000000000000000");
    expect(jsonNumber(1e21)).toBe("1e+21");
    expect(jsonNumber(1.5e-7)).toBe("1.5e-7");
    expect(jsonNumber(0.0001)).toBe("0.0001");
    expect(jsonNumber(-0.5)).toBe("-0.5");
  });

  // JavaScript `trim` differs from Rust's `char::is_whitespace` set.
  // It excludes U+0085 and adds U+FEFF. NEL stays, and a byte-order mark is trimmed.
  test("trimming follows the built-in whitespace set", () => {
    expect(parseDecimal("\u00a0\u300012\u2028")).toBe(12);
    expect(parseDecimal("\u008512")).toBeNull();
    expect(parseDecimal("\ufeff12\ufeff")).toBe(12);
  });

  // Expected values come from url 2.5.9's `path_segments_mut().pop_if_empty().extend`.
  // `form_urlencoded::byte_serialize` supplies the form-encoding comparison.
  test("path segments encode as the url crate encodes them", () => {
    const odd = " \"#<>?^`{}|%/\\[]@:;=,&+$!~*()'é\u007f\t.";
    expect(at("http://h:8580/", odd)).toBe(
      "http://h:8580/app/%20%22%23%3C%3E%3F%5E%60%7B%7D|%25%2F%5C[]@:;=,&+$!~*()'%C3%A9%7F.",
    );
    expect(at("foo://h/p/", "a\\b/c")).toBe("foo://h/p/app/a\\b%2Fc");
    expect(at("http://h/a//", "..")).toBe("http://h/a//app");
    expect(at("mailto:x@y", "a")).toBeNull();
    expect(formSegment(odd)).toBe(
      "%20%22%23%3C%3E%3F%5E%60%7B%7D%7C%25%2F%5C%5B%5D%40%3A%3B%3D%2C%26%2B%24%21%7E*%28%29%27%C3%A9%7F%09.",
    );
  });
});
