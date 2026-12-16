// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { webSetupToken } from "../setup/Wizard";
import { continueHere } from "./InstallPage";

describe("Continue here", () => {
  afterEach(() => sessionStorage.clear());

  it("keeps the link's token for the wizard at / and goes there", () => {
    const go = vi.fn();
    continueHere("tok_123", go);
    expect(webSetupToken()).toBe("tok_123");
    expect(go).toHaveBeenCalledWith("/");
  });

  it("still goes to / without a token, leaving nothing behind", () => {
    const go = vi.fn();
    continueHere(null, go);
    expect(webSetupToken()).toBeNull();
    expect(go).toHaveBeenCalledWith("/");
  });
});
