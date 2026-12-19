import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { dbg, debugStr, logger, reloadLevel } from "./log.ts";

const saved = process.env["RUST_LOG"];

afterEach(() => {
  if (saved === undefined) delete process.env["RUST_LOG"];
  else process.env["RUST_LOG"] = saved;
  reloadLevel();
});

function capture(run: () => void): string {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return lines.join("");
}

describe("log", () => {
  test("lines look like tracing-subscriber's fmt output", () => {
    process.env["RUST_LOG"] = "info";
    reloadLevel();
    const text = capture(() => logger("omz_server").info("serving", { listen: "0.0.0.0:7443", mode: "Setup" }));
    if (process.stderr.isTTY) return;
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z  INFO omz_server: serving listen=0\.0\.0\.0:7443 mode=Setup\n$/);
  });

  test("RUST_LOG directives pick levels per target", () => {
    process.env["RUST_LOG"] = "warn,omz_docs=debug,rustls_platform_verifier=off";
    reloadLevel();
    const text = capture(() => {
      logger("omz_server").info("hidden");
      logger("omz_server").warn("shown");
      logger("omz_docs").debug("docs debug");
      logger("omz_docs::live").debug("nested");
      logger("rustls_platform_verifier").error("never");
    });
    expect(text).toContain("shown");
    expect(text).toContain("docs debug");
    expect(text).toContain("nested");
    expect(text).not.toContain("hidden");
    expect(text).not.toContain("never");
  });

  test("Debug escapes grapheme extenders and unprintable characters", () => {
    expect(debugStr("e\u0301\u200b\u00ad\u2028\ue000x")).toBe('"e\\u{301}\\u{200b}\\u{ad}\\u{2028}\\u{e000}x"');
    expect(debugStr("a b\u00a0c\u3000")).toBe('"a b\\u{a0}c\\u{3000}"');
  });

  test("Debug fields are quoted as Rust's str Debug", () => {
    expect(debugStr('a "b"\\c\n\u0001é')).toBe('"a \\"b\\"\\\\c\\n\\u{1}é"');
    process.env["RUST_LOG"] = "info";
    reloadLevel();
    const text = capture(() => logger("omz_setup").info("runtime", { action: dbg("reconcile"), port: 7446 }));
    expect(text).toContain(' omz_setup: runtime action="reconcile" port=7446');
  });
});
