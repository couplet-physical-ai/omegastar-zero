import { describe, expect, it } from "vitest";

import { pairingCodeOf, tokenFromHash } from "./InstallPage";

describe("install page", () => {
  it("reads the setup token from the link's fragment", () => {
    expect(tokenFromHash("#t=abc_-12")).toBe("abc_-12");
    expect(tokenFromHash("t=abc")).toBe("abc");
    expect(tokenFromHash("#x=1&t=tok")).toBe("tok");
    expect(tokenFromHash("")).toBeNull();
    expect(tokenFromHash("#t=")).toBeNull();
  });

  it("takes the pairing code only when the server sent one", () => {
    expect(pairingCodeOf({ steps: [], done: false, pairing_code: "OMZ1-abc" })).toBe("OMZ1-abc");
    expect(pairingCodeOf({ steps: [], done: false })).toBeNull();
    expect(pairingCodeOf({ pairing_code: "nope" })).toBeNull();
    expect(pairingCodeOf(null)).toBeNull();
  });
});
