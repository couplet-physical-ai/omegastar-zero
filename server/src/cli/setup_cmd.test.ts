import { describe as group, expect, test } from "bun:test";

import { type DomainStep, describe, domainStepBody, percent, settled } from "./setup_cmd.ts";

function step(domain: string | undefined, noMeetings: boolean): DomainStep {
  return domain === undefined ? { skip: true, noMeetings } : { domain, skip: false, noMeetings };
}

group("setup_cmd", () => {
  test("the domain step keeps meetings on unless told", () => {
    expect(domainStepBody(step("work.example.com", false))).toEqual({ domain: "work.example.com" });
    expect(domainStepBody(step("work.example.com", true))).toEqual({
      domain: "work.example.com",
      meetings: false,
    });
    const skipped = domainStepBody(step(undefined, false));
    expect(skipped).toEqual({ domain: null });
    expect(skipped.domain).toBeNull();
    expect(Object.keys(skipped)).toEqual(["domain"]);
  });

  test("progress and description", () => {
    const state = {
      phase: "services",
      steps: [
        { id: "images", label: "Download images", status: "done", progress: 100, detail: "" },
        { id: "db", label: "Database", status: "running", progress: 50, detail: "migrating" },
        { id: "kc", label: "Keycloak", status: "pending", progress: 0, detail: "" },
      ],
      needs: "database",
      done: false,
    };
    expect(percent(state)).toBe(50);
    expect(describe(state)).toBe(
      "Setup 50%, waiting for: database (omzero setup database …)\n" +
        " ✓ Download images              100%\n" +
        " … Database                      50%  migrating\n" +
        " · Keycloak                       0%",
    );
    expect(percent({ steps: [] })).toBe(0);
    expect(percent({ steps: [{ progress: 400 }, { progress: 0 }] })).toBe(50);
    expect(describe({ steps: [], done: true })).toBe("Setup 0%, done");
    expect(describe({ steps: [{ label: "Pull", status: "failed", progress: 5, detail: "no space" }] })).toBe(
      "Setup 5%\n ✗ Pull                           5%  no space",
    );
  });

  test("settles on input, done or failure", () => {
    const cases: [unknown, boolean][] = [
      [{ needs: null, done: false, steps: [{ status: "running" }] }, false],
      [{ needs: "admin", done: false, steps: [] }, true],
      [{ needs: null, done: true, steps: [] }, true],
      [{ needs: null, done: false, steps: [{ status: "failed" }] }, true],
    ];
    for (const [state, expected] of cases) {
      expect(settled(state)).toBe(expected);
    }
  });
});
