// Port of the `#[cfg(test)] mod tests` of crates/omz-connections/src/validation.rs.

import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import type { ConnectionInput } from "./types.ts";
import { invalidPath, validateConnection } from "./validation.ts";

function input(): ConnectionInput {
  return {
    name: "Billing",
    slug: "billing",
    description: "",
    base_url: "https://billing.example.com/api",
    auth_kind: "header",
    auth_parameter: "X-Api-Key",
  };
}

/// A change that breaks the input, the code and the field it fails on.
type Case = [(i: ConnectionInput) => void, string, string];

function failed(value: ConnectionInput): [string, string[]] {
  try {
    validateConnection(value);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "invalid") {
      return [error.code ?? "", Object.keys(error.fields ?? {})];
    }
    throw new Error(`expected an invalid field, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected an invalid field, got Ok(())");
}

function url(base_url: string): ConnectionInput {
  return { ...input(), base_url };
}

function auth(auth_kind: ConnectionInput["auth_kind"], auth_parameter: string | null): ConnectionInput {
  return { ...input(), auth_kind, auth_parameter };
}

/// The message on `auth_parameter`, or `null` when the input passes.
function message(value: ConnectionInput): string | null {
  try {
    validateConnection(value);
    return null;
  } catch (error) {
    return (error as OmzError).fields?.["auth_parameter"] ?? null;
  }
}

describe("validation", () => {
  test("each_refused_value_names_its_field", () => {
    expect(() => validateConnection(input())).not.toThrow();
    const cases: Case[] = [
      [(i) => (i.name = " "), "invalid_name", "name"],
      [(i) => (i.slug = "Bad Slug"), "invalid_slug", "slug"],
      [(i) => (i.description = "d".repeat(4001)), "invalid_description", "description"],
      [(i) => (i.base_url = "ftp://x"), "invalid_base_url", "base_url"],
      [(i) => (i.base_url = "nope"), "invalid_base_url", "base_url"],
      [(i) => (i.auth_parameter = null), "invalid_auth_parameter", "auth_parameter"],
    ];
    for (const [change, code, field] of cases) {
      const bad = input();
      change(bad);
      expect(failed(bad), field).toEqual([code, [field]]);
    }
  });

  test("limits count UTF-8 bytes and Rust whitespace, as str::len and str::trim do", () => {
    const named = (name: string) => ({ ...input(), name });
    expect(() => validateConnection(named("é".repeat(100)))).not.toThrow();
    expect(failed(named("é".repeat(101)))).toEqual(["invalid_name", ["name"]]);
    // Documented difference: built-in trim keeps U+0085 and strips U+FEFF; Rust's White_Space did the opposite.
    expect(() => validateConnection(named("\u0085\u3000"))).not.toThrow();
    expect(failed(named("\ufeff"))).toEqual(["invalid_name", ["name"]]);
    expect(failed({ ...input(), description: "é".repeat(2001) })).toEqual(["invalid_description", ["description"]]);
  });

  test("base URLs need http or https and no credentials, query or fragment", () => {
    for (const bad of [
      "http://",
      "https://person@files.example.test",
      "https://:secret@files.example.test",
      "https://files.example.test?key=value",
      "https://files.example.test?",
      "https://files.example.test#section",
      "https://files.example.test#",
    ]) {
      expect(failed(url(bad)), bad).toEqual(["invalid_base_url", ["base_url"]]);
    }
    expect(() => validateConnection(url("http://10.0.0.1:8080/v1/"))).not.toThrow();
  });

  test("sign-in parameters follow the sign-in kind", () => {
    expect(message(auth("header", "Bad Header"))).toBe("Use a valid HTTP header name");
    expect(message(auth("header", null))).toBe("Header and query sign-in need the header or parameter name");
    expect(message(auth("query", "  "))).toBe("Header and query sign-in need the header or parameter name");
    expect(message(auth("none", "token"))).toBe("Only header and query sign-in take a parameter name");
    expect(message(auth("bearer", null))).toBeNull();
    expect(message(auth("query", "access_token"))).toBeNull();
    expect(message(auth("header", "x".repeat(65535)))).toBeNull();
    expect(message(auth("header", "x".repeat(65536)))).toBe("Use a valid HTTP header name");
  });

  test("invalid_path answers 400 with its hint", () => {
    expect(invalidPath().status()).toBe(400);
    expect(invalidPath().body()).toEqual({
      error: { code: "invalid_path", message: "proxy path is invalid", hint: "Use a path relative to the upstream base URL." },
    });
  });
});
