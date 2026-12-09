import { describe, expect, it } from "vitest";

import { initialRequestDialogState, requestDialogReducer } from "./state";

describe("connection request dialog state", () => {
  it("starts a clean request for the selected service", () => {
    expect(requestDialogReducer(initialRequestDialogState, { type: "open", slug: "files" })).toEqual({
      open: true,
      slug: "files",
      level: "read",
      reason: "",
    });
  });

  it("preserves the request while its level and reason change", () => {
    const opened = requestDialogReducer(initialRequestDialogState, { type: "open", slug: "files" });
    const write = requestDialogReducer(opened, { type: "level", level: "write" });
    expect(requestDialogReducer(write, { type: "reason", reason: "Build a report" })).toEqual({
      open: true,
      slug: "files",
      level: "write",
      reason: "Build a report",
    });
  });

  it("clears a dismissed request", () => {
    const opened = requestDialogReducer(initialRequestDialogState, { type: "open", slug: "files" });
    expect(requestDialogReducer(opened, { type: "close" })).toEqual(initialRequestDialogState);
  });
});
