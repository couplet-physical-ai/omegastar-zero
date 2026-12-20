import { describe, expect, test } from "bun:test";

import {
  deserializeJsonText,
} from "../../core/index.ts";
import { type Phase, SetupState, SetupStateSchema, Status, Step, StepId, StepSchema, StepIdSchema } from "./state.ts";

/// `serde_json::from_str::<T>(text)`.
const jsonFromStr = deserializeJsonText;

function steps(done: readonly StepId[], other: readonly [StepId, Status][]): Step[] {
  return StepId.ALL.map((id) => {
    const step = Step.new(id);
    if (done.includes(id)) step.status = "done";
    const found = other.find(([o]) => o === id);
    if (found !== undefined) step.status = found[1];
    return step;
  });
}

/// A step whose `progress` is `progress` as written.
function stepText(progress: string): string {
  return `{"id":"images","label":"x","status":"done","progress":${progress},"detail":""}`;
}

/// A saved state whose `phase` is `phase` as written.
function stateText(phase: string): string {
  return `{"phase":${phase},"steps":[],"needs":null,"done":true}`;
}

const SERVICES: StepId[] = ["keycloak", "vaultwarden", "zulip", "identity", "passwords", "chat"];

describe("state", () => {
  test("a fresh server asks for the database while images download", () => {
    const state = SetupState.fromSteps(steps([], [["images", "running"]]));
    expect(state.phase).toBe("images");
    expect(state.needs).toBe("database");
    expect(state.done).toBe(false);
  });

  test("a failed database step asks again", () => {
    const state = SetupState.fromSteps(steps(["images"], [["database", "failed"]]));
    expect(state.phase).toBe("database");
    expect(state.needs).toBe("database");
  });

  test("nothing is asked while services start", () => {
    const state = SetupState.fromSteps(steps(["images", "database", "keycloak"], [["zulip", "running"]]));
    expect(state.phase).toBe("services");
    expect(state.needs).toBeNull();
    const oneLeft = steps(["images", "database", ...SERVICES.slice(0, 5)], []);
    expect(SetupState.fromSteps(oneLeft).needs).toBeNull();
  });

  test("inputs are asked in order once services are ready", () => {
    const base: StepId[] = ["images", "database", ...SERVICES];
    const cases: [StepId[], string | null, Phase][] = [
      [[], "domain", "domain"],
      [["domain"], "sso", "sso"],
      [["domain", "sso"], "admin", "admin"],
      [["domain", "sso", "admin"], null, "done"],
    ];
    for (const [extra, needs, phase] of cases) {
      const state = SetupState.fromSteps(steps([...base, ...extra], []));
      expect(state.needs).toBe(needs as never);
      expect(state.phase).toBe(phase);
      expect(state.done).toBe(extra.includes("admin"));
    }
    const running = SetupState.fromSteps(steps(base, [["domain", "running"]]));
    expect(running.needs).toBeNull();
  });

  test("wire shape matches the contract", () => {
    const state = SetupState.fromSteps([Step.new("images")]);
    expect(JSON.parse(JSON.stringify(state))).toEqual({
      phase: "images",
      steps: [{ id: "images", label: "Download service images", status: "pending", progress: 0, detail: "" }],
      needs: "database",
      done: false,
    });
    expect(JSON.stringify(state)).toBe(
      '{"phase":"images","steps":[{"id":"images","label":"Download service images","status":"pending","progress":0,"detail":""}],"needs":"database","done":false}',
    );
    state.pairing_code = "OMZ1-x";
    const json = JSON.stringify(state);
    expect(JSON.parse(json).pairing_code).toBe("OMZ1-x");
    const back = jsonFromStr(json, SetupStateSchema);
    expect(back).toEqual(state);
  });

  test("only pending and failed steps may start", () => {
    expect(Status.startable("pending")).toBe(true);
    expect(Status.startable("failed")).toBe(true);
    expect(Status.startable("running")).toBe(false);
    expect(Status.startable("done")).toBe(false);
  });

  // The reader's serde details (no Rust twin).
  test("the reader takes serde's shapes and refuses unknown variants", () => {
    const back = jsonFromStr('{"phase":{"done":null},"steps":[],"needs":null,"done":true,"x":1}', SetupStateSchema);
    expect(back).toEqual({ phase: "done", steps: [], needs: null, done: true });
    expect("pairing_code" in back).toBe(false);
    expect(jsonFromStr('{"phase":"done","steps":[],"done":true}', SetupStateSchema).needs).toBeNull();
    expect(() => jsonFromStr('{"phase":"later","steps":[],"needs":null,"done":true}', SetupStateSchema)).toThrow();
    expect(() => jsonFromStr('{"phase":"done","needs":null,"done":true}', SetupStateSchema)).toThrow();
    expect(jsonFromStr('["done",[],null,false]', SetupStateSchema)).toEqual({ phase: "done", steps: [], needs: null, done: false });
    // A sequence shorter than the required fields is refused.
    expect(() => jsonFromStr('["done",[]]', SetupStateSchema)).toThrow();
    expect(() => jsonFromStr("[]", StepSchema)).toThrow();
    // `pairing_code` is `#[serde(default)] Option`: missing or null are both none.
    expect("pairing_code" in jsonFromStr('{"phase":"done","steps":[],"needs":null,"done":true,"pairing_code":null}', SetupStateSchema)).toBe(
      false,
    );
  });

  // Not in the Rust tests: `progress` is a `u8`, so a float (even `50.0`) is refused as serde refuses it.
  test("a float progress is refused for a u8", () => {
    expect(jsonFromStr(stepText("50"), StepSchema).progress).toBe(50);
    expect(() => jsonFromStr(stepText("50.0"), StepSchema)).toThrow();
    expect(() => jsonFromStr(stepText("1.0"), StepSchema)).toThrow();
    expect(() => jsonFromStr(stepText("256"), StepSchema)).toThrow();
    expect(() => jsonFromStr(stepText("-1"), StepSchema)).toThrow();
  });

  // serde_json's `deserialize_enum` for the unit enums (no Rust twin; which shapes are taken and which refused).
  test("unit enums read as serde_json reads them", () => {
    expect(jsonFromStr('"zulip"', StepIdSchema)).toBe("zulip");
    expect(jsonFromStr('{"zulip":null}', StepIdSchema)).toBe("zulip");
    expect(() => jsonFromStr('"three"', StepIdSchema)).toThrow();
    expect(() => jsonFromStr('{"zulip":null,"chat":null}', StepIdSchema)).toThrow();
    expect(() => jsonFromStr("1", StepIdSchema)).toThrow();
    expect(() => jsonFromStr("{}", StepIdSchema)).toThrow();
    // A map key that is not a string, and the end of the input inside the map.
    expect(() => jsonFromStr("{1:null}", StepIdSchema)).toThrow();
    expect(() => jsonFromStr("{", StepIdSchema)).toThrow();
    expect(() => jsonFromStr('{"zulip":null', StepIdSchema)).toThrow();
    expect(() => jsonFromStr('{"zulip":1}', StepIdSchema)).toThrow();
    // The same inside the saved state.
    expect(() => jsonFromStr(stateText("{1:null}"), SetupStateSchema)).toThrow();
    expect(() => jsonFromStr('{"phase":{', SetupStateSchema)).toThrow();
    expect(() => jsonFromStr(stateText('{"done":null'), SetupStateSchema)).toThrow();
  });
});
