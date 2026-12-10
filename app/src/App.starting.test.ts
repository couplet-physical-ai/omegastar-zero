import { describe, expect, it } from "vitest";

import { signInStarting } from "./App";

describe("the app waits while sign-in is starting", () => {
  it("waits only while Keycloak is starting", () => {
    expect(signInStarting({ ok: true, version: "1", mode: "starting", services: { keycloak: "starting", vaultwarden: "up", zulip: "starting" } })).toBe(true);
    expect(signInStarting({ ok: true, version: "1", mode: "starting", services: { keycloak: "up", vaultwarden: "up", zulip: "starting" } })).toBe(false);
    expect(signInStarting({ ok: true, version: "1", mode: "ready", services: { keycloak: "up", vaultwarden: "up", zulip: "up" } })).toBe(false);
    expect(signInStarting({ ok: true, version: "1", mode: "setup" })).toBe(false);
  });
});
