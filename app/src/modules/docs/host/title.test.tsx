// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { docsTitle, useDocsTitle } from "./title";

function Titled({ title }: { title: string }) {
  const setTitle = useDocsTitle();
  useEffect(() => setTitle(title), [setTitle, title]);
  return null;
}

afterEach(() => {
  document.title = "";
});

describe("the tab title", () => {
  it("names the page while Docs is open and goes back to the app's title when Docs closes", () => {
    document.title = "Omegastar Zero";
    const view = render(<Titled title="Boiler runbook" />);
    expect(document.title).toBe("Boiler runbook · Docs");
    view.rerender(<Titled title="Roadmap" />);
    expect(document.title).toBe("Roadmap · Docs");
    view.unmount();
    expect(document.title).toBe("Omegastar Zero");
  });

  it("is Docs alone without a page title", () => {
    expect([docsTitle(""), docsTitle("Docs"), docsTitle("Plan")]).toEqual(["Docs", "Docs", "Plan · Docs"]);
  });
});
