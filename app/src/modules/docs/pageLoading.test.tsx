// @vitest-environment jsdom

// A page's cold open has one loading look.
// The module's fallback, while the page view's code loads, is the page view's own look before its page is in.

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouterProvider } from "../../shell/router";
import { type Me, SessionProvider } from "../../shell/session";
import { fakeApi } from "../../ui/form/testing";
import { paths } from "./data/client";
import { FakeDocsServer } from "./data/fake";
import { setDocsTransport } from "./data/store";
import DocsModule from "./index";
import { installViewRoutes } from "./pages/home/fakeViews";
import { resetOpens } from "./pages/page/open";

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

const gates = vi.hoisted(() => ({ view: latch(), read: latch() }));

// The page view's code arrives when the test says.
vi.mock("./pages/page/DocsPage", async (orig) => {
  await gates.view.promise;
  return orig();
});

// The editor's Tiptap chunk, which an open starts loading: nothing of it is needed here.
vi.mock("./editor/impl/DocEditorImpl", () => ({ default: () => null, fragmentProblem: () => null, inlineHighlights: () => [] }));

const ME: Me = { id: "ada", email: "ada@example.org", name: "Ada", roles: ["member"], permissions: [], photo_url: null };

let s: FakeDocsServer;
let pageId: string;

beforeEach(() => {
  s = new FakeDocsServer();
  installViewRoutes(s);
  s.addSpace("ENG", "Engineering", "edit");
  pageId = s.addPage("ENG", "Pump spec").id;
  // The page read answers when the test says.
  const request = s.request.bind(s);
  s.request = (async (method: string, path: string, body?: unknown) => {
    if (method === "GET" && path.startsWith(paths.page(pageId)) && !path.includes("/comments")) await gates.read.promise;
    return request(method as never, path, body);
  }) as typeof s.request;
  setDocsTransport(s);
  fakeApi(({ path }) => (path === "/api/modules" ? { status: 200, body: { items: [] } } : undefined));
});
afterEach(() => {
  cleanup();
  resetOpens();
  setDocsTransport(null);
  history.replaceState(null, "", "/");
});

const main = () => document.querySelector(".docs-app__main")!;
/** What shows under the bar: the view or its fallback. */
const view = () => [...main().children].filter((c) => !c.matches(".docs-app__bar")).map((c) => c.outerHTML).join("");

describe("a page's cold open", () => {
  it("shows the page's loading look while the view's code loads, and the same look while its page is read", async () => {
    history.replaceState(null, "", `/docs/pages/${pageId}?ds=ENG`);
    render(
      <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
        <RouterProvider>
          <DocsModule />
        </RouterProvider>
      </SessionProvider>,
    );
    await waitFor(() => expect(main().querySelector(".dx-page .dx-page-loading")).toBeTruthy());
    expect(main().querySelector(".docs-app__loading")).toBeNull();
    const fallback = view();
    await act(async () => gates.view.open());
    await waitFor(() => expect(main().querySelector(".dx-page .dx-page-loading")).toBeTruthy());
    expect(view()).toBe(fallback);
    await act(async () => gates.read.open());
    await waitFor(() => expect(main().querySelector(".dx-page-loading")).toBeNull());
    expect(main().querySelector(".dx-title, h1")).toBeTruthy();
  });
});
