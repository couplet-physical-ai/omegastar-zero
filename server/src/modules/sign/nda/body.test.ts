import { describe, expect, test } from "bun:test";

import { OmzError } from "../../../core/index.ts";
import { FIELD_KEYS, canonical, fieldsUsed, fill, readHtml, safeHref, writeHtml } from "./body.ts";

/** How `html` is refused: the error code and the field it names. */
function refusal(html: string): { code: string | undefined; field: string } | null {
  try {
    canonical(html);
    return null;
  } catch (error) {
    if (!(error instanceof OmzError)) throw error;
    return { code: error.code, field: error.message.split(":")[0] ?? "" };
  }
}

const REFUSED = { code: "sign_invalid", field: "html" };

const VALUES = {
  counterparty_name: "Jordan Example",
  counterparty_company: "Example Corp",
  counterparty_email: "jordan@example.com",
  effective_date: "December 20, 2026",
  our_signer: "Ada Example",
  our_company: "Example Labs",
};

describe("nda wording as html", () => {
  test("keeps what the editor holds, in one canonical form", () => {
    const html =
      "<h2>Terms</h2><p>Hello <b>bold</b> <i>it</i> <u>u</u> <a href='https://example.com/x'>link</a><br>next</p>" +
      "<ol><li>one</li><li><p>two</p><ul><li>inner</li></ul></li></ol>" +
      "<table><tr><th>A</th><td colspan='2'>B</td></tr></table>";
    expect(canonical(html)).toBe(
      "<h2>Terms</h2><p>Hello <strong>bold</strong> <em>it</em> <u>u</u> <a href=\"https://example.com/x\">link</a><br>next</p>" +
        "<ol><li><p>one</p></li><li><p>two</p><ul><li><p>inner</p></li></ul></li></ol>" +
        '<table><tbody><tr><th><p>A</p></th><td colspan="2"><p>B</p></td></tr></tbody></table>',
    );
    // Canonical HTML reads back to itself.
    expect(canonical(canonical(html))).toBe(canonical(html));
  });

  test("drops scripts, styles, images, attributes and unsafe links", () => {
    const html =
      '<p onclick="x()" style="color:red" class="c">A<script>alert(1)</script><img src="x" onerror="y()">' +
      '<a href="javascript:alert(1)">B</a><a href="data:text/html,x">C</a><style>p{}</style><iframe src="x"></iframe></p>';
    expect(canonical(html)).toBe("<p>ABC</p>");
    expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(safeHref("/relative")).toBeNull();
    expect(safeHref(" JAVASCRIPT:alert(1)")).toBeNull();
  });

  test("fill-in fields are fields, written with their label", () => {
    const html = '<p>Between <span data-field="our_company">x</span> and <strong><span data-field="counterparty_company"></span></strong>.</p>';
    expect(canonical(html)).toBe(
      '<p>Between <span data-field="our_company">Our company</span> and <strong><span data-field="counterparty_company">Counterparty company</span></strong>.</p>',
    );
    expect(fieldsUsed(readHtml(html))).toEqual(["counterparty_company", "our_company"]);
    expect(refusal('<p><span data-field="salary">x</span></p>')).toEqual(REFUSED);
    expect(FIELD_KEYS).toEqual([
      "counterparty_name",
      "counterparty_company",
      "counterparty_email",
      "effective_date",
      "our_signer",
      "our_company",
    ]);
  });

  test("the signature block and page breaks sit at the top level, once", () => {
    expect(canonical('<p>a</p><div data-signatures></div><div data-page-break="x"></div><p>b</p>')).toBe(
      '<p>a</p><div data-signatures=""></div><div data-page-break=""></div><p>b</p>',
    );
    expect(refusal("<div data-signatures></div><div data-signatures></div>")).toEqual(REFUSED);
    expect(refusal("<ul><li><div data-signatures></div></li></ul>")).toEqual(REFUSED);
    expect(refusal("<p>a <span data-page-break></span></p>")).toEqual(REFUSED);
  });

  test("white space collapses as a browser shows it", () => {
    expect(canonical("<p>  a \n\t b  <strong> c </strong> d </p>")).toBe("<p>a b <strong>c </strong>d</p>");
    expect(canonical("loose <b>text</b><p>para</p>tail")).toBe("<p>loose <strong>text</strong></p><p>para</p><p>tail</p>");
    expect(canonical("")).toBe("");
  });

  test("refuses wording too long or nested too deep", () => {
    expect(refusal("<p>" + "x".repeat(600 * 1024) + "</p>")).toEqual(REFUSED);
    expect(refusal("<div>".repeat(60) + "x")).toEqual(REFUSED);
  });

  test("filling replaces each field with its value as text, marks kept", () => {
    const blocks = fill(
      readHtml('<p>Dear <strong><span data-field="counterparty_name"></span></strong>, from <span data-field="our_company"></span>.</p>'),
      VALUES,
    );
    expect(writeHtml(blocks)).toBe("<p>Dear <strong>Jordan Example</strong>, from Example Labs.</p>");
    expect(fieldsUsed(blocks)).toEqual([]);
  });

  test("values are text, never markup", () => {
    const blocks = fill(readHtml('<p><span data-field="counterparty_company"></span></p>'), {
      ...VALUES,
      counterparty_company: "<script>x</script> & Co",
    });
    expect(writeHtml(blocks)).toBe("<p>&lt;script&gt;x&lt;/script&gt; &amp; Co</p>");
  });
});
