// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import type { Phase, State as Engine } from "./engine.ts";

const { decodeSmtp, problem } = await import("./admin.ts");
const { stateDefault } = await import("./engine.ts");

function engine(phase: Phase, on: boolean): Engine {
  return { ...stateDefault(), phase, enabled: on };
}

describe("admin", () => {
  test("admins hear what to fix", () => {
    const on = engine("installed", true);
    expect(problem(on, "Ready", "http://h")).toBeNull();
    expect(problem(engine("absent", false), "Missing", null)).toBeNull();
    expect(problem(engine("failed", true), "Missing", null)?.code).toBe("sign_install_failed");
    expect(problem(on, "Stopped", "http://h")?.code).toBe("sign_engine_down");
    expect(problem(on, "Ready", null)?.code).toBe("sign_no_webhooks");
    const off = engine("installed", false);
    // Off on purpose.
    expect(problem(off, "Stopped", null)).toBeNull();
  });
});

/** True when `value` is refused as an SMTP server and the refusal names `field` when one is given. */
function refused(value: unknown, field?: string): boolean {
  try {
    decodeSmtp(value);
    return false;
  } catch (error) {
    return field === undefined || (error as Error).message.includes(field);
  }
}

describe("smtp", () => {
  test("an SMTP server reads as serde reads it", () => {
    expect(decodeSmtp({ host: "mail.example.com", port: 587, from_address: "a@example.com" })).toEqual({
      host: "mail.example.com",
      port: 587,
      secure: false,
      from_address: "a@example.com",
    });
    expect(refused({ host: "h", from_address: "a" }, "port")).toBe(true);
    expect(refused({ host: "h", port: 70000, from_address: "a" })).toBe(true);
    expect(refused({ host: "h", port: 25, from_address: "a", tls: true })).toBe(true);
    expect(refused({ host: "h", port: "25", from_address: "a" })).toBe(true);
    expect(refused({ host: "h", port: 25, from_address: "a" })).toBe(false);
  });
});
