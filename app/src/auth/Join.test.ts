import { describe, expect, it } from "vitest";

import { ApiError } from "../api/client";
import { joinToken, linkProblem } from "./Join";

describe("invite links", () => {
  it("reads the token of /join/<token> only", () => {
    expect(joinToken("/join/AbC_def-1234567890xyz")).toBe("AbC_def-1234567890xyz");
    expect(joinToken("/join/AbC_def-1234567890xyz/")).toBe("AbC_def-1234567890xyz");
    expect(joinToken("/join")).toBeNull();
    expect(joinToken("/join/short")).toBeNull();
    expect(joinToken("/join/abc/def")).toBeNull();
    expect(joinToken("/people/join/AbC_def-1234567890xyz")).toBeNull();
    expect(joinToken("/join/has space 1234567890")).toBeNull();
  });

  it("says why a link no longer works", () => {
    expect(linkProblem(new ApiError(410, "invite_used", "used")).title).toBe("This invite link was already used");
    expect(linkProblem(new ApiError(410, "invite_expired", "expired")).title).toBe("This invite link expired");
    expect(linkProblem(new ApiError(410, "invite_revoked", "revoked")).title).toBe("This invite link no longer works");
    expect(linkProblem(new ApiError(404, "not_found", "invite not found")).title).toBe("This invite link is not valid");
  });
});
