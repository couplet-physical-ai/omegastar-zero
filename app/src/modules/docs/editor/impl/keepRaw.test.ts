// @vitest-environment jsdom
// keepRaw.ts wraps y-tiptap's private ProsemirrorBinding._prosemirrorChanged: if an upgrade renames it, the guard
// would stop silently (peers' raw attrs rewritten on the next edit). Pinned with caretKeep's canary at 3.3.0.
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { ProsemirrorBinding } from "@tiptap/y-tiptap";
import { keepRawOnSync } from "./keepRaw";

describe("keepRaw's hook into y-tiptap", () => {
  it("the private write method it wraps exists, and wrapping keeps it a function", () => {
    const proto = ProsemirrorBinding.prototype as unknown as Record<string, unknown>;
    // oxlint-disable-next-line eslint/no-underscore-dangle -- the y-prosemirror method this wraps is private
    expect(typeof proto._prosemirrorChanged).toBe("function");
    keepRawOnSync();
    // oxlint-disable-next-line eslint/no-underscore-dangle -- the y-prosemirror method this wraps is private
    expect(typeof proto._prosemirrorChanged).toBe("function");
  });
});

describe("depthGuard's hook into y-tiptap", () => {
  it("the content builder it wraps exists (pinned with caretKeep's canary at 3.3.0)", async () => {
    const { guardDepthOnSync } = await import("./depthGuard");
    const proto = ProsemirrorBinding.prototype as unknown as Record<string, unknown>;
    expect(typeof proto.createDocumentContent).toBe("function");
    guardDepthOnSync();
    expect(typeof proto.createDocumentContent).toBe("function");
  });
});
