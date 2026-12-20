// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CallExamples } from "./CallExamples";

describe("the call examples", () => {
  it("quote the key header with double quotes, so the shell puts the key in, and each block has a copy button", () => {
    const html = renderToStaticMarkup(<CallExamples connections={[{ slug: "crm-api", name: "CRM" }]} />);
    expect(html).toContain("curl -H &quot;Authorization: Bearer $OMZ_API_KEY&quot;");
    expect(html).not.toContain("&#x27;Authorization");
    expect(html).toContain("omzero connections proxy path crm-api v1/items");
    expect(html.match(/>Copy</g)?.length).toBe(2);
  });
});
