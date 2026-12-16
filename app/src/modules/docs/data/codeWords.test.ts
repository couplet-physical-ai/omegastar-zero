// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ConnectError } from "../host/connect";
import { codeWords, sayError } from "./codeWords";

const err = (code: string, status = 409, message = "server words") => new ConnectError({ status, code, message, hint: "" });

describe("refusal words", () => {
  it("known codes in our words, others the server's message; Object.prototype names are not codes", () => {
    expect(codeWords(err("docs_page_cut"))).toMatch(/^This page is larger than Docs can read whole/);
    expect(codeWords(err("docs_tree_too_deep", 422))).toMatch(/^That would put pages deeper than Docs allows/);
    // The server's own message would say "this copy would let more people read the page than the page does".
    expect(sayError(err("docs_copy_widens", 409, "this copy would let more people read the page than the page does"), "x")).toBe(
      "This copy would let more people read it than the original, and only an admin of the page can do that. Nothing was changed.",
    );
    expect(sayError(err("table_too_large", 422, "table has 20001 cells"), "fallback")).toBe("Tables can have up to 20,000 cells, so nothing was changed.");
    for (const code of ["constructor", "__proto__", "toString"]) expect(codeWords(err(code))).toBeNull();
    expect(sayError(err("docs_whatever"), "fallback")).toBe("server words");
  });
});
