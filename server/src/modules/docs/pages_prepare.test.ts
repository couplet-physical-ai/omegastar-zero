import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { toText } from "../../lib/docmodel/index.ts";
import { parse } from "./pages_prepare.ts";

describe("pages prepare", () => {
  test("html past the element cap is invalid content, at the cap it reads in full", () => {
    let refused: unknown = null;
    try {
      parse("html", `${"<span></span>".repeat(999_998)}x`);
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(OmzError);
    const e = refused as OmzError;
    expect([e.status(), e.code]).toEqual([400, "docs_invalid_content"]);
    expect(toText(parse("html", `${"<span></span>".repeat(999_997)}x`)).trim()).toBe("x");
  });
});
