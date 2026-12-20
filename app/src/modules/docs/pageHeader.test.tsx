// @vitest-environment jsdom

// The views that list things carry the page header over Docs, with the title where every module has it.
// A page keeps its own breadcrumb and title, so editing loses no height.

import { readFileSync } from "node:fs";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouterProvider } from "../../shell/router";
import { type Me, SessionProvider } from "../../shell/session";
import { fakeApi } from "../../ui/form/testing";
import { FakeDocsServer } from "./data/fake";
import { setDocsTransport } from "./data/store";
import DocsModule from "./index";
import { installViewRoutes } from "./pages/home/fakeViews";

const ME: Me = { id: "ada", email: "ada@example.org", name: "Ada", roles: ["member"], permissions: [], photo_url: null };
const CSS = readFileSync("src/modules/docs/docs.css", "utf8");

let s: FakeDocsServer;

beforeEach(() => {
  s = new FakeDocsServer();
  installViewRoutes(s);
  setDocsTransport(s);
  fakeApi(({ path }) => (path === "/api/modules" ? { status: 200, body: { items: [] } } : undefined));
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
  history.replaceState(null, "", "/");
});

const goTo = (path: string) =>
  act(() => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  });

const band = () => document.querySelector(".content-test > .ui-page-header .ui-page-header__title")?.textContent ?? null;

describe("the Docs header", () => {
  it("heads the lists with the shared page header and leaves a page its own title", async () => {
    s.addSpace("ENG", "Engineering");
    const spec = s.addPage("ENG", "P3 spec");
    history.replaceState(null, "", "/docs");
    render(
      <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
        <RouterProvider>
          <main className="content-test">
            <DocsModule />
          </main>
        </RouterProvider>
      </SessionProvider>,
    );
    expect(band()).toBe("Docs");
    // The home view starts at its search: one title on the page, the header's.
    await waitFor(() => expect(document.querySelector('input[aria-label="Search docs"]')).not.toBeNull());
    expect([...document.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Docs"]);

    await goTo("/docs/trash");
    expect(band()).toBe("Docs");

    await goTo(`/docs/pages/${spec.id}`);
    expect(band()).toBeNull();
    expect(document.querySelector(".docs-app")).not.toBeNull();
  });

  it("gives up the page's padding to the header and hides an empty breadcrumb bar under it beside the column", () => {
    expect(CSS).toMatch(/\.content:has\(> \.docs-app\) > \.ui-page-header \{\s*position: static;\s*flex: none;\s*margin: 0;/);
    expect(CSS).toMatch(/@media \(min-width: 761px\) \{\s*\.ui-page-header \+ \.docs-app \.docs-app__bar:not\(:has\(\.docs-trail\)\) \{\s*display: none;/);
  });
});
