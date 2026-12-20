import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { RuntimeError } from "../../lib/runtime/index.ts";
import { SetupError } from "../setup/index.ts";
import { MeetError } from "./error.ts";

function status(error: MeetError): [number, string | undefined] {
  const core = error.toOmzError();
  if (core.kind !== "domain") {
    throw new Error("not a domain error");
  }
  return [core.status(), core.code];
}

function noAddress(): RuntimeError {
  return new RuntimeError({ kind: "NoAddress", service: "omz-meet", what: "web" });
}

describe("error", () => {
  test("errors_answer_with_their_status_and_code", () => {
    expect(status(MeetError.noDomain())).toEqual([409, "no_domain"]);
    expect(status(MeetError.noSetup())).toEqual([503, "not_ready"]);
    expect(status(MeetError.runtime(noAddress()))).toEqual([502, "meet_runtime"]);
    // getrandom::Error::UNSUPPORTED
    expect(status(MeetError.random(new Error("getrandom: this target is not supported")))).toEqual([
      500,
      "meet_internal",
    ]);
    expect(MeetError.core(OmzError.unauthorized()).toOmzError().kind).toBe("unauthorized");
    const invalid = new SetupError({ kind: "Invalid", code: "bad", message: "bad" });
    expect(MeetError.setup(invalid).toOmzError().kind).not.toBe("unauthorized");
  });

  test("setup_errors_keep_their_kind", () => {
    const core = MeetError.core(OmzError.unauthorized()).toSetupError();
    expect(core.variant.kind).toBe("Core");
    expect(core.variant.kind === "Core" && core.variant.source.kind).toBe("unauthorized");
    expect(MeetError.runtime(noAddress()).toSetupError().variant.kind).toBe("Runtime");
    expect(MeetError.setup(new SetupError({ kind: "NotRoot" })).toSetupError().variant.kind).toBe("NotRoot");
    const noDomain = MeetError.noDomain().toSetupError();
    expect(noDomain.variant.kind).toBe("Core");
    expect(noDomain.variant.kind === "Core" && noDomain.variant.source.kind).toBe("domain");
    expect(noDomain.variant.kind === "Core" && noDomain.variant.source.code).toBe("no_domain");
    expect(MeetError.runtime(noAddress()).chain()).toBe(`the meeting service did not start: ${noAddress().message}`);
  });
});
