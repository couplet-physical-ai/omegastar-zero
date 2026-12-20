import { describe, expect, test } from "bun:test";

import { servicesLine } from "./status.ts";

describe("status", () => {
  test("services print on one line", () => {
    expect(servicesLine({})).toBeUndefined();
    expect(servicesLine({ zulip: "starting", keycloak: "up" })).toBe("services: keycloak up, zulip starting");
    expect(servicesLine(new Map([["zulip", "starting"], ["keycloak", "up"]]))).toBe(
      "services: keycloak up, zulip starting",
    );
  });
});
