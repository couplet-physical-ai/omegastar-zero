// @vitest-environment jsdom
// The three sentences a quiet mention says are one set of words in comments and in page bodies (the editor's chips).
// A test import of editor/mentionText.ts: no bundle carries it from here.
import { describe, expect, it } from "vitest";
import * as editor from "../editor/mentionText";
import { NO_LONGER, NOT_CONFIRMED, NOT_LINKED } from "./people";

describe("mention words", () => {
  it("comments say exactly what the editor's chips say", () => {
    expect({ NOT_LINKED, NOT_CONFIRMED, NOT_ACTIVE: NO_LONGER }).toEqual({ NOT_LINKED: editor.NOT_LINKED, NOT_CONFIRMED: editor.NOT_CONFIRMED, NOT_ACTIVE: editor.NOT_ACTIVE });
  });
});
