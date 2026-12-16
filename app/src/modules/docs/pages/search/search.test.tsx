// @vitest-environment jsdom
// Docs search against the in-memory server: the field debounces into the tab's q, hits show highlighted titles and
// snippets, filters live in the params, Load more pages on, ↓ walks into results, and empty states say what to do.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageProps } from "../../host/omega";
import { FakeDocsServer, GRACE_ID } from "../../data/fake";
import { setDocsTransport } from "../../data/store";
import { installViewRoutes, type ViewState } from "../home/fakeViews";
import { viewProps } from "../home/viewTesting";
import DocsSearchPage from "./DocsSearchPage";
import { readParams, recentSearches, runs, since, toQuery } from "./searchModel";
import { PARTIAL } from "./DocsSearchPage";
import { SOME_AUTHOR } from "./Filters";
import { ConnectError } from "../../host/connect";
import { cache } from "../../data/store";
import { setDocsOwner } from "../../host/docsHost";

let s: FakeDocsServer;
let v: ViewState;

const para = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

beforeEach(() => {
  setDocsOwner(() => "alice");
  localStorage.clear();
  s = new FakeDocsServer();
  v = installViewRoutes(s);
  s.addSpace("ENG", "Engineering");
  s.addSpace("OPS", "Operations");
  const a = s.addPage("ENG", "Receiver design");
  s.pages.get(a.id)!.content = para("The receiver absorbs concentrated sunlight on the tower.");
  a.labels = ["design"];
  const b = s.addPage("OPS", "Receiver cleaning");
  s.pages.get(b.id)!.content = para("Wash the receiver panels every quarter.");
  s.addPage("ENG", "Turbine notes");
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
  vi.useRealTimers();
});

/** The view re-rendered with the params it set (as the stage does). */
function mount(params: Record<string, string> = {}) {
  let props: PageProps = viewProps("docs.search", params);
  const setParams = vi.fn((patch: Record<string, string | undefined>) => {
    const next = Object.fromEntries(Object.entries({ ...props.tab.page.params, ...patch }).filter(([, x]) => x)) as Record<string, string>;
    props = { ...props, tab: { ...props.tab, page: { ...props.tab.page, params: next } } };
    r.rerender(<DocsSearchPage {...props} />);
  });
  props.setParams = setParams;
  const r = render(<DocsSearchPage {...props} />);
  return { setParams, params: () => props.tab.page.params ?? {}, open: props.open };
}

const results = () => screen.getByRole("list", { name: /^Results for/ });

describe("Docs search", () => {
  it("busy (503 docs_search_busy) is tried once more a second later; busy twice says so with Try again; partial says the best matches show", async () => {
    let busy = 1;
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => {
      if (path.startsWith("/search") && busy-- > 0) throw new ConnectError({ status: 503, code: "docs_search_busy", message: "Search is busy", hint: "Try again." });
      const r = await send(m, path, body);
      return path.startsWith("/search") ? { ...(r as object), partial: true } : r;
    }) as typeof s.request;
    mount({ q: "receiver" });
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(2), { timeout: 4000 });
    expect(s.calls.filter((c) => c.startsWith("GET /search"))).toHaveLength(1);
    expect(screen.getByText(PARTIAL)).toBeTruthy();

    cleanup();
    cache.clear();
    busy = 2;
    mount({ q: "turbine" });
    expect(await screen.findByText("Search is busy", {}, { timeout: 4000 })).toBeTruthy();
    busy = 0;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(1));
  });

  it("the label filter pages through empty answers that carry a cursor, then offers Show more labels, never nothing", async () => {
    const pages: Record<string, { items: { name: string; count: number }[]; next_cursor: string | null }> = {
      "": { items: [], next_cursor: "a" }, a: { items: [], next_cursor: "b" }, b: { items: [], next_cursor: "c" }, c: { items: [{ name: "design", count: 1 }], next_cursor: null },
    };
    s.on("GET", /^\/labels$/, (_m, _b, q) => pages[q.get("cursor") ?? ""]);
    mount();
    fireEvent.change(screen.getByRole("combobox", { name: "Label" }), { target: { value: "d" } });
    const more = await screen.findByRole("option", { name: "Show more labels" });
    expect(within(screen.getByRole("listbox", { name: "Label" })).getAllByRole("option")).toHaveLength(1);
    fireEvent.mouseDown(more);
    fireEvent.mouseDown(await screen.findByRole("option", { name: /^design/ }));
    expect(screen.queryByRole("option", { name: "Show more labels" })).toBeNull();
    expect(s.calls.filter((c) => c.startsWith("GET /labels"))).toEqual(["GET /labels?q=d", "GET /labels?cursor=a&q=d", "GET /labels?cursor=b&q=d", "GET /labels?cursor=c&q=d"]);
  });

  it("searches as you pause, highlights matches and opens a hit", async () => {
    const m = mount();
    const field = screen.getByRole("searchbox", { name: "Search docs" });
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: "receiver" } });
    expect(m.setParams).not.toHaveBeenCalled();
    await waitFor(() => expect(m.params().q).toBe("receiver"));
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(2));

    const first = within(results()).getAllByRole("link")[0];
    const marks = [...first!.querySelectorAll("mark")].map((x) => x.textContent);
    expect(marks).toEqual(["Receiver", "receiver"]);
    expect(first!.textContent).toMatch(/Engineering/);
    expect(first!.querySelector(".dv-hit-snippet")!.textContent).toMatch(/absorbs concentrated sunlight/);

    // ↓ from the field walks into the results; a plain click opens the page here.
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(results()).getAllByRole("link")[1]);
    fireEvent.click(first!);
    expect(m.open).toHaveBeenCalledWith({ kind: "docs.page", params: { ds: "ENG", pg: expect.any(String) } });
    expect(recentSearches()).toEqual(["receiver"]);
  });

  it("Enter searches at once; filters are tab params sent to the server", async () => {
    const m = mount();
    const field = screen.getByRole("searchbox", { name: "Search docs" });
    fireEvent.change(field, { target: { value: "receiver" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(m.params().q).toBe("receiver");
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(2));

    fireEvent.change(screen.getByRole("combobox", { name: "Space" }), { target: { value: "ENG" } });
    expect(m.params()).toMatchObject({ q: "receiver", ds: "ENG" });
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(1));
    expect(s.calls).toContain("GET /search?q=receiver&space=ENG");

    fireEvent.change(screen.getByRole("combobox", { name: "Label" }), { target: { value: "Des" } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /^design/ }));
    fireEvent.click(screen.getByRole("button", { name: "Titles" }));
    expect(m.params()).toMatchObject({ label: "design", in: "title" });
    await waitFor(() => expect(s.calls).toContain("GET /search?in=title&label=design&q=receiver&space=ENG"));

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(m.params()).toEqual({ q: "receiver", ds: "ENG" });
  });

  it("the author filter sends the person's id (API.md §12), never their email; their name rides in the tab for a reopen", async () => {
    const m = mount({ q: "receiver" });
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(2));
    fireEvent.change(screen.getByRole("combobox", { name: "Author" }), { target: { value: "grace" } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /^Grace Hopper/ }));
    expect(m.params()).toMatchObject({ author: GRACE_ID, by: "Grace Hopper" });
    await waitFor(() => expect(s.calls).toContain(`GET /search?author=${GRACE_ID}&q=receiver`));
    expect(s.calls.some((c) => c.includes("author=grace"))).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]!);
    expect(m.params()).toEqual({ q: "receiver" });
    cleanup();
    expect(toQuery(readParams({ q: "x", author: "grace@example.com" }))).toMatchObject({ author: "grace@example.com" });
  });

  it("a link's `by` is a hint for the first paint only: author=<Bob's id>&by=Alice shows Bob once hits name him, no name without hits", async () => {
    const BOB = { id: "0190a000-0000-7000-8000-0000000000b0", email: "bob@example.com", name: "Bob Ross", avatar_url: null };
    const receiver = [...s.pages.values()].find((x) => x.meta.title === "Receiver design")!;
    receiver.meta.author = BOB;
    s.latency = 30;
    mount({ q: "receiver", author: BOB.id, by: "Alice <img src=x onerror=alert(1)>" });
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const field = () => (screen.getByRole("combobox", { name: "Author" }) as HTMLInputElement).value;
    // Before the results: the link's words, as text (never markup).
    expect(field()).toBe("Alice <img src=x onerror=alert(1)>");
    expect(document.querySelector("img")).toBeNull();
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(1));
    expect(field()).toBe("Bob Ross");
    cleanup();
    // An id with no hits: the server named nobody, so no name at all (never the link's).
    mount({ q: "receiver", author: "0190a000-0000-7000-8000-0000000000ff", by: "Alice" });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Clear filters" }).length).toBeGreaterThan(0));
    await waitFor(() => expect(field()).toBe(SOME_AUTHOR));
  });

  it("Load more asks for the next page with the cursor and appends", async () => {
    v.searchPage = 2;
    for (let i = 0; i < 3; i++) s.addPage("ENG", `Receiver test ${i}`);
    mount({ q: "receiver" });
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(2));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(4));
    expect(s.calls).toContain("GET /search?cursor=2&q=receiver");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(5));
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("no results in a space offers every space; no words shows recent searches", async () => {
    localStorage.setItem("omega-star.docs.searches.v2.alice", JSON.stringify(["turbine", "receiver"]));
    const m = mount({ q: "cleaning", ds: "ENG" });
    expect(await screen.findByText("No pages match “cleaning”")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Search all spaces" }));
    expect(m.params()).toEqual({ q: "cleaning" });
    await waitFor(() => expect(within(results()).getAllByRole("link")).toHaveLength(1));

    cleanup();
    const n = mount();
    const recent = screen.getByRole("region", { name: "Recent searches" });
    expect(within(recent).getAllByRole("button").map((b) => b.textContent?.trim())).toEqual(["Clear", "turbine", "receiver"]);
    fireEvent.click(within(recent).getByRole("button", { name: "receiver" }));
    expect(n.params().q).toBe("receiver");
    expect(recentSearches()[0]).toBe("receiver");
  });

  it("recent searches are the person's own: another person on this computer sees none; the old shared list goes", () => {
    localStorage.setItem("omega-star.docs.searches.v1", JSON.stringify(["someone's old search"]));
    localStorage.setItem("omega-star.docs.searches.v2.alice", JSON.stringify(["payroll bands"]));
    setDocsOwner(() => "bob");
    mount();
    expect(screen.queryByRole("region", { name: "Recent searches" })).toBeNull();
    expect(screen.queryByText("payroll bands")).toBeNull();
    expect(localStorage.getItem("omega-star.docs.searches.v1")).toBeNull();
    cleanup();
    setDocsOwner(() => null);
    mount();
    expect(screen.queryByRole("region", { name: "Recent searches" })).toBeNull();
    expect(recentSearches()).toEqual([]);
    cleanup();
    setDocsOwner(() => "alice");
    mount();
    expect(within(screen.getByRole("region", { name: "Recent searches" })).getByRole("button", { name: "payroll bands" })).toBeTruthy();
  });

  it("maps params to the API query and highlight ranges to runs", () => {
    const today = new Date("2026-11-13T15:00:00Z");
    expect(toQuery(readParams({ q: " pump ", after: "7d", in: "body", ds: "OPS" }), today)).toEqual({ q: "pump", space: "OPS", updated_after: "2026-11-06T00:00:00.000Z", in: "body" });
    expect(toQuery(readParams({ q: "  " }))).toBeNull();
    expect(readParams({ after: "bogus", in: "x" })).toMatchObject({ after: "", in: "" });
    // A shared link can carry anything: Object.prototype's names are not periods.
    for (const after of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(readParams({ after }).after).toBe("");
    expect(since("1y", today)).toBe("2025-11-13T00:00:00.000Z");
    expect(runs("Pump 🔧 pump", [[0, 4], [7, 11]])).toEqual([{ text: "Pump", hit: true }, { text: " 🔧 ", hit: false }, { text: "pump", hit: true }]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
