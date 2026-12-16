// @vitest-environment jsdom
// A code language is any schema-valid token, so it may be "__proto__" or "constructor": every language table is read
// by own property only, and a peer's non-string language reads as plain text instead of throwing in a plugin.
import "../../../testing/setup";
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { DocStatic } from "../../../DocStatic";
import { languageLabel } from "../../../views/blocks";
import { canonicalLanguage } from "./languages";
import { ensure, hasGrammar } from "./hljs";

const NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];

describe("code languages named like object built-ins", () => {
  it("label, canonical id and grammar lookups never reach Object.prototype", async () => {
    for (const n of NAMES) {
      expect(typeof languageLabel(n)).toBe("string");
      expect(canonicalLanguage(n)).toBe(n === "__proto__" ? "__proto__" : n.toLowerCase());
      expect(hasGrammar(n)).toBe(false);
      await expect(ensure(n)).resolves.toBe(false);
    }
    expect([canonicalLanguage({ a: 1 }), canonicalLanguage(7), canonicalLanguage(null)]).toEqual([null, null, null]);
  });

  it("a page whose code blocks use those names renders", () => {
    const content = NAMES.map((language, i) => ({ type: "codeBlock", attrs: { blockId: `cb${i}aaaaaaa`, language }, content: [{ type: "text", text: "x" }] }));
    const s = render(<DocStatic doc={{ type: "doc", content }} width="narrow" services={{} as never} />);
    expect(s.container.querySelectorAll("pre").length).toBe(NAMES.length);
    s.unmount();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
