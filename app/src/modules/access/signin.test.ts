import { describe, expect, it } from "vitest";

import { resetOutcome } from "./SignInActions";

describe("password reset outcome", () => {
  it("shows a server-made password once, with a warning that it is not shown again", () => {
    const outcome = resetOutcome({ password: "tmp-Vx92-kq" }, "");
    expect(outcome.shown).toBe("tmp-Vx92-kq");
    expect(outcome.note).toMatch(/not shown again/);
  });

  it("does not echo a password the admin typed", () => {
    expect(resetOutcome({}, "typed-secret")).toEqual({ shown: null, note: expect.stringMatching(/you typed is set/) });
  });

  it("copes with an empty answer", () => {
    expect(resetOutcome(undefined, "").shown).toBeNull();
  });
});
