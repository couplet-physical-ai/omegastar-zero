import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  ApiError,
  ContextError,
  UsageError,
  bail,
  chain,
  context,
  displayError,
  find,
  usage,
  withContext,
  withContextAsync,
} from "./errors.ts";

describe("errors", () => {
  test("an API error shows status, code, message and hint", () => {
    const error = new ApiError(404, "not_found", "no such person", "");
    expect(error.display()).toBe("404 not_found: no such person");
    expect(error.message).toBe("no such person");
    expect(String(new ApiError(400, "bad", "m", "try again"))).toBe("400 bad: m\nhint: try again");
  });

  test("usage errors are their message", () => {
    const error = usage("wrong");
    expect(error).toBeInstanceOf(UsageError);
    expect(displayError(error)).toBe("wrong");
  });

  test("context chains read like anyhow's {:#} and downcasts see through them", async () => {
    const api = new ApiError(500, "boom", "it broke", "");
    const wrapped = context("outer", context(() => "inner", api));
    expect(wrapped).toBeInstanceOf(ContextError);
    expect(displayError(wrapped)).toBe("outer");
    expect(chain(wrapped)).toBe("outer: inner: 500 boom: it broke");
    expect(find(wrapped, ApiError)).toBe(api);
    expect(find(wrapped, UsageError)).toBeUndefined();
    expect(() => withContext("loading x", () => bail("bad toml"))).toThrow("loading x");
    try {
      withContext("loading x", () => bail("bad toml"));
    } catch (error) {
      expect(chain(error)).toBe("loading x: bad toml");
    }
    expect(withContext("never", () => 5)).toBe(5);
    await expect(withContextAsync("async", async () => 6)).resolves.toBe(6);
    const failed = await withContextAsync("cannot reach u", () => Promise.reject(new Error("refused"))).catch(
      (error: unknown) => error,
    );
    expect(chain(failed)).toBe("cannot reach u: refused");
    expect(chain(new Error("top", { cause: new Error("source") }))).toBe("top: source");
    expect(chain("text")).toBe("text");
  });

  test("system errors read as the system's text, without the code and the path", () => {
    let error: unknown;
    try {
      readFileSync("/nonexistent/omz-test");
    } catch (caught) {
      error = caught;
    }
    expect(displayError(error)).toBe("no such file or directory");
    expect(chain(context("reading /nonexistent/omz-test", error))).toBe("reading /nonexistent/omz-test: no such file or directory");
  });

  test("a source property comes before the cause and cycles stop the chain", () => {
    const inner = new Error("inner");
    const outer = Object.assign(new Error("outer", { cause: new Error("ignored") }), { source: inner });
    expect(chain(outer)).toBe("outer: inner");
    const loop = new Error("a");
    loop.cause = loop;
    expect(chain(loop)).toBe("a");
  });
});
