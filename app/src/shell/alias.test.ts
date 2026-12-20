import { describe, expect, it } from "vitest";

import { modules } from "../modules/registry";
import { aliasPath } from "./alias";

describe("aliasPath", () => {
  it("sends /meet to the Meetings page", () => {
    expect(aliasPath("/meet", modules)).toBe("/meetings");
    expect(aliasPath("/meet/", modules)).toBe("/meetings/");
    expect(aliasPath("/meet/abc", modules)).toBe("/meetings/abc");
  });

  it("leaves real pages and unknown addresses alone", () => {
    expect(aliasPath("/meetings", modules)).toBeNull();
    expect(aliasPath("/tasks", modules)).toBeNull();
    expect(aliasPath("/meeting", modules)).toBeNull();
    expect(aliasPath("/nope", modules)).toBeNull();
    expect(aliasPath("/", modules)).toBeNull();
  });
});
