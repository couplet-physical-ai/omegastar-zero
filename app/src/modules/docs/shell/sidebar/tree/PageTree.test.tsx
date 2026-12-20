// @vitest-environment jsdom
// The page tree against the in-memory Docs server: a 10,000-page space draws only its window, the keyboard walks and
// opens, inline create and rename, drag to reorder, a refused move snaps back, detached pages, read-only spaces.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError } from "../../../host/connect";
import { writeClipboard } from "../../../host/shell";
import { paths } from "../../../data/client";
import { timed, WALL_SLACK, type Timed } from "../../../data/cpuClock";
import { FakeDocsServer } from "../../../data/fake";
import { cache, setDocsTransport } from "../../../data/store";
import type { Level, SpaceTree, TreeNode } from "../../../data/types";
import { loadStatic, preloadEditor } from "../../editorApi";
import { docsRef } from "../../nav";
import { saveExpanded } from "./expanded";
import { NewPageButton } from "./NewPageButton";
import { PageTree } from "./PageTree";
import { setDocsOwner } from "../../../host/docsHost";

vi.mock("../../editorApi", () => ({ loadEditor: vi.fn(() => Promise.resolve({})), loadStatic: vi.fn(() => Promise.resolve({})), preloadEditor: vi.fn(), saveData: () => false }));
vi.mock("../../../host/shell", async (orig) => ({ ...(await orig<object>()), writeClipboard: vi.fn(async () => true) }));

/** jsdom has no layout: rows sit at index × this (the tree's fallback row height) from the tree's top. */
const ROW = 32;

let s: FakeDocsServer;

beforeEach(() => {
  setDocsOwner(() => "p-tester");
  localStorage.clear();
  s = new FakeDocsServer();
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

function mount(space: string, o: { current?: string | null; withButton?: boolean } = {}) {
  const onOpen = vi.fn();
  render(
    <div className="side-scroll">
      {o.withButton && <NewPageButton spaceKey={space} />}
      <PageTree spaceKey={space} currentPageId={o.current ?? null} onOpen={onOpen} viewportHeight={480} />
    </div>,
  );
  return { onOpen };
}

const items = () => screen.queryAllByRole("treeitem");
const names = () => items().map((r) => r.textContent);
const row = (title: string) => {
  const r = items().find((x) => x.textContent === title);
  if (!r) throw new Error(`no row ${title} in ${names().join(", ")}`);
  return r;
};
const focused = () => document.activeElement?.textContent;
const key = (k: string, o: object = {}) => fireEvent.keyDown(document.activeElement!, { key: k, ...o });
const addButton = (title: string) => row(title).parentElement!.querySelector<HTMLButtonElement>(".pt-add")!;
// oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
const topLevel = () => [...s.pages.values()].map((p) => p.meta).filter((m) => !m.parent_id && !m.deleted_at).sort((a, b) => (a.position < b.position ? -1 : 1)).map((m) => m.title);

function eng(level: Level = "admin") {
  s.addSpace("ENG", "Engineering", level);
  const A = s.addPage("ENG", "Alpha");
  const A1 = s.addPage("ENG", "Alpha one", A.id);
  const A2 = s.addPage("ENG", "Alpha two", A.id);
  const A2x = s.addPage("ENG", "Deep", A2.id);
  const B = s.addPage("ENG", "Bravo");
  const C = s.addPage("ENG", "Charlie");
  return { A, A1, A2, A2x, B, C };
}

/** The fake's tree route counts children per node (quadratic at 10,000): build the same answer here. */
function preload(space: string, edit?: (n: TreeNode) => TreeNode): SpaceTree {
  const metas = [...s.pages.values()].map((p) => p.meta).filter((m) => m.space_key === space && !m.deleted_at);
  const kids = new Map<string, number>();
  for (const m of metas) if (m.parent_id) kids.set(m.parent_id, (kids.get(m.parent_id) ?? 0) + 1);
  const sp = s.space(space);
  const nodes = metas.map((m) => ({ id: m.id, parent_id: m.parent_id, position: m.position, title: m.title, icon: m.icon, child_count: kids.get(m.id) ?? 0, restricted: m.restricted, detached: false }));
  const tree: SpaceTree = { space: { ...s.spaceRef(space), home_page_id: null, my_level: sp.my_level }, tree_rev: 1, nodes: edit ? nodes.map(edit) : nodes };
  cache.set(paths.tree(space), tree);
  return tree;
}

/** One mount of `space` from a fresh copy of `tree` (so the index is built again), in ms; the last one stays. */
function timeMount(space: string, tree: SpaceTree): Timed<void> {
  cleanup();
  cache.set(paths.tree(space), { ...tree, nodes: [...tree.nodes] });
  return timed(() => void mount(space));
}

/** Median CPU and wall of three mounts; the bound is CPU time, the wall only has to stay under WALL_SLACK times it. */
function expectMountsFast(runs: Timed<void>[], what: string) {
  const cpu = median(runs.map((r) => r.cpu));
  const wall = median(runs.map((r) => r.wall));
  console.info(`[page tree] ${what}: cpu ${runs.map((r) => r.cpu.toFixed(1)).join(" / ")} ms (median ${cpu!.toFixed(1)}), wall median ${wall!.toFixed(1)} ms, ${items().length} rows in the DOM`);
  expect(cpu).toBeLessThan(150);
  expect(wall).toBeLessThan(150 * WALL_SLACK);
}

/** The server's answer to a non-admin's move or restore: the page kept its old access (wraps the fake's routes). */
// oxlint-disable-next-line eslint/no-shadow -- the inner name is the same thing, as in the Folio source
function pinForNonAdmins(s: FakeDocsServer) {
  const send = s.request.bind(s);
  s.request = (async (method: Parameters<typeof send>[0], path: string, body?: unknown) => {
    const r = await send(method, path, body);
    const hit = `${method} ${path}`.match(/^POST \/pages\/([^/]+)\/(move|restore)$/);
    const space = hit && s.pages.get(hit[1]!)?.meta.space_key;
    return space && s.spaces.get(space)?.my_level !== "admin" ? { ...(r as object), access_pinned: true } : r;
  }) as typeof s.request;
}

/** jsdom has no layout: give a label its laid-out widths (cut off when scroll > client). */
function widths(label: Element, scroll: number, client: number) {
  Object.defineProperty(label, "scrollWidth", { configurable: true, value: scroll });
  Object.defineProperty(label, "clientWidth", { configurable: true, value: client });
}

// oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** A pointer drag from row `from` to `y` px down the tree (jsdom: the tree's top is 0). */
function dragTo(from: HTMLElement, y: number, opts: { drop?: boolean } = {}) {
  const start = items().indexOf(from);
  fireEvent.pointerDown(from, { button: 0, pointerType: "mouse", clientX: 40, clientY: start * ROW + 16 });
  fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 60, clientY: y + 20 });
  fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 60, clientY: y });
  if (opts.drop !== false) fireEvent.pointerUp(window, { clientX: 60, clientY: y });
}

describe("PageTree", () => {
  it("draws only the rows in view for 10,000 pages and stays fast", () => {
    // Warm React and jsdom on a small tree first, so the number is the tree's cost rather than the first JIT.
    eng();
    preload("ENG");
    mount("ENG");
    cleanup();
    s.addSpace("BIG", "Big", "admin");
    s.bulk("BIG", 10_000);
    const tree = preload("BIG");
    saveExpanded("BIG", new Set(tree.nodes.filter((n) => n.child_count).map((n) => n.id)));
    const runs = [timeMount("BIG", tree), timeMount("BIG", tree), timeMount("BIG", tree)];
    const drawn = items().length;
    expect(screen.getByRole("tree").parentElement!.style.height).toBe("calc(10000 * var(--pt-row-h) + 0px)");
    expect(drawn).toBeGreaterThan(10);
    expect(drawn).toBeLessThan(40);
    expect(items()[0]!.textContent).toBe("Page 1");

    act(() => items()[0]!.focus());
    const end = timed(() => key("End"));
    expect(focused()).toBe(titleOfLast(tree));
    expect(items().length).toBeLessThan(40);
    console.info(`[page tree] End over 10,000 rows: cpu ${end.cpu.toFixed(1)} ms`);
    expectMountsFast(runs, "10,000 visible pages");
  }, 20_000);

  it("draws a flat 10,000-page level, and the window follows the column's scroll", () => {
    s.addSpace("FLAT", "Flat", "view");
    const sp = s.space("FLAT");
    const nodes: TreeNode[] = Array.from({ length: 10_000 }, (_, i) => ({ id: `0190b000-0000-7000-8000-${String(i).padStart(12, "0")}`, parent_id: null, position: `a${String(i).padStart(5, "0")}`, title: `Note ${i + 1}`, icon: null, child_count: 0, restricted: false }));
    const tree: SpaceTree = { space: { ...s.spaceRef("FLAT"), home_page_id: null, my_level: sp.my_level }, tree_rev: 1, nodes };
    expectMountsFast([timeMount("FLAT", tree), timeMount("FLAT", tree), timeMount("FLAT", tree)], "10,000 top-level pages");

    const body = screen.getByRole("tree").parentElement!;
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue({ top: -100 * ROW, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.scroll(body.closest(".side-scroll")!);
    expect(names()).toContain("Note 101");
    expect(names()).not.toContain("Note 60");
    expect(items().length).toBeLessThan(40);
  });

  it("walks with the keyboard: arrows, open and close, Home/End, type-ahead; Enter and a click open", async () => {
    const f = eng();
    const { onOpen } = mount("ENG");
    await screen.findByRole("tree");
    expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(row("Alpha").tabIndex).toBe(0);
    expect(row("Bravo").tabIndex).toBe(-1);

    act(() => row("Alpha").focus());
    key("ArrowDown");
    expect(focused()).toBe("Bravo");
    key("ArrowUp");
    key("ArrowRight");
    expect(names()).toEqual(["Alpha", "Alpha one", "Alpha two", "Bravo", "Charlie"]);
    expect(row("Alpha").getAttribute("aria-expanded")).toBe("true");
    expect(JSON.parse(localStorage.getItem("omega-star.docs.tree-open.v2.p-tester.ENG") ?? "[]")).toEqual([f.A.id]);
    key("ArrowRight");
    expect(focused()).toBe("Alpha one");
    expect(row("Alpha one").getAttribute("aria-level")).toBe("2");
    key("ArrowLeft");
    expect(focused()).toBe("Alpha");
    key("ArrowLeft");
    expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
    key("End");
    expect(focused()).toBe("Charlie");
    key("Home");
    expect(focused()).toBe("Alpha");
    key("c");
    expect(focused()).toBe("Charlie");
    key("Enter");
    expect(onOpen).toHaveBeenLastCalledWith(docsRef.page("ENG", f.C.id));

    fireEvent.click(row("Bravo"));
    expect(onOpen).toHaveBeenLastCalledWith(docsRef.page("ENG", f.B.id));
    row("Alpha").addEventListener("click", (e) => e.preventDefault()); // jsdom can't open a browser tab
    fireEvent.click(row("Alpha"), { metaKey: true });
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(row("Alpha").getAttribute("href")).toMatch(new RegExp(`docs/pages/${f.A.id}\\?ds=ENG$`));
  });

  it("lights the page in front and opens its ancestors", async () => {
    const f = eng();
    mount("ENG", { current: f.A2x.id });
    await screen.findByRole("tree");
    await waitFor(() => expect(names()).toEqual(["Alpha", "Alpha one", "Alpha two", "Deep", "Bravo", "Charlie"]));
    expect(row("Deep").getAttribute("aria-current")).toBe("page");
    expect(row("Deep").getAttribute("aria-selected")).toBe("true");
    expect(row("Deep").classList.contains("on")).toBe(true);
    expect(row("Deep").tabIndex).toBe(0);
    expect(row("Alpha").getAttribute("aria-current")).toBeNull();
  });

  it("adds a page in place: rename mode at once, Enter saves and opens it; F2 renames; Escape keeps Untitled", async () => {
    const f = eng();
    const { onOpen } = mount("ENG");
    await screen.findByRole("tree");
    fireEvent.click(addButton("Bravo"));
    const input = screen.getByRole("textbox", { name: "New page title" });
    expect(document.activeElement).toBe(input);
    expect(row("Bravo").getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(input, { target: { value: "Runbook" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
    const made = [...s.pages.values()].map((p) => p.meta).find((m) => m.parent_id === f.B.id)!;
    expect(onOpen).toHaveBeenCalledWith(docsRef.page("ENG", made.id));
    await waitFor(() => expect(made.title).toBe("Runbook"));
    await waitFor(() => expect(names()).toEqual(["Alpha", "Bravo", "Runbook", "Charlie"]));

    act(() => row("Runbook").focus());
    key("F2");
    const field = screen.getByRole("textbox", { name: "Rename “Runbook”" });
    fireEvent.change(field, { target: { value: "Runbook v2" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(names()).toContain("Runbook v2");
    await waitFor(() => expect(made.title).toBe("Runbook v2"));
    expect(focused()).toBe("Runbook v2");

    key("F2");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Never mind" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(names()).toContain("Runbook v2");

    fireEvent.click(addButton("Charlie"));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "New page title" }), { key: "Escape" });
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2));
    expect(names()).toContain("Untitled");
    expect([...s.pages.values()].some((p) => p.meta.parent_id === f.C.id && p.meta.title === "")).toBe(true);
  });

  it("a page added in place, stored without its audit entry (docs_write_unaudited): one row, named and opened, no notice", async () => {
    const f = eng();
    const { onOpen } = mount("ENG");
    await screen.findByRole("tree");
    s.unauditedNext = /^POST \/pages$/;
    fireEvent.click(addButton("Bravo"));
    const input = screen.getByRole("textbox", { name: "New page title" });
    fireEvent.change(input, { target: { value: "Ledger" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(names()).toEqual(["Alpha", "Bravo", "Ledger", "Charlie"]));
    const made = [...s.pages.values()].map((p) => p.meta).filter((m) => m.parent_id === f.B.id);
    expect(made).toHaveLength(1);
    await waitFor(() => expect(made[0]!.title).toBe("Ledger"));
    expect(s.calls.filter((c) => c === "POST /pages")).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/Couldn't add|Try again/);
  });

  it("New page in the sidebar header starts a top-level page in the tree", async () => {
    eng();
    const { onOpen } = mount("ENG", { withButton: true });
    await screen.findByRole("tree");
    fireEvent.click(await screen.findByRole("button", { name: "New page" }));
    const input = screen.getByRole("textbox", { name: "New page title" });
    expect(input.closest("[role=treeitem]")!.getAttribute("aria-level")).toBe("1");
    fireEvent.change(input, { target: { value: "Onboarding" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpen).toHaveBeenCalled());
    await waitFor(() => expect(topLevel()).toEqual(["Alpha", "Bravo", "Charlie", "Onboarding"]));
  });

  it("drags a row before another and onto one: the move is sent and the server's order changes", async () => {
    const f = eng();
    mount("ENG");
    await screen.findByRole("tree");
    dragTo(row("Charlie"), 3, { drop: false });
    expect(document.querySelector(".pt-line")).toBeTruthy();
    expect(document.querySelector(".pt-ghost")?.textContent).toBe("Charlie");
    fireEvent.pointerUp(window, { clientX: 60, clientY: 3 });
    expect(names()).toEqual(["Charlie", "Alpha", "Bravo"]);
    await waitFor(() => expect(topLevel()).toEqual(["Charlie", "Alpha", "Bravo"]));
    expect(s.calls).toContain(`POST /pages/${f.C.id}/move`);

    dragTo(row("Charlie"), 2 * ROW + 16, { drop: false });
    expect(row("Bravo").classList.contains("drop-in")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 60, clientY: 2 * ROW + 16 });
    await waitFor(() => expect(s.pages.get(f.C.id)!.meta.parent_id).toBe(f.B.id));
    expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(row("Charlie").getAttribute("aria-level")).toBe("2");

    dragTo(row("Alpha"), 2 * ROW + 16, { drop: false });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".pt-ghost")).toBeNull();
    fireEvent.pointerUp(window, { clientX: 60, clientY: 2 * ROW + 16 });
    expect(s.calls.filter((c) => c.endsWith("/move"))).toHaveLength(2);
  });

  it("Undo of a trash that kept the page's access (access_pinned on restore) says so, with Share; an admin's says nothing", async () => {
    pinForNonAdmins(s);
    // The dialog's code is loaded on demand: have it in already, so a busy machine doesn't time the test out.
    await import("../../share/ShareDialog");
    const f = eng("edit");
    mount("ENG");
    await screen.findByRole("tree");
    fireEvent.contextMenu(row("Charlie"), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to trash/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(s.calls).toContain(`POST /pages/${f.C.id}/restore`));
    const note = await screen.findByText("Access kept as it was.", {}, { timeout: 4000 });
    fireEvent.click(within(note.closest(".pt-note") as HTMLElement).getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("dialog", { name: /Share Charlie/ }, { timeout: 4000 })).toBeTruthy();
  });

  it("past the server's depth limit: refused before any write with the limit's number; unknown limit: the 422 says so", async () => {
    const f = eng();
    s.maxDepth = 1;
    mount("ENG");
    await screen.findByRole("tree");
    await waitFor(() => expect(s.calls).toContain("GET /me"));
    await act(async () => {});
    dragTo(row("Charlie"), ROW + 16);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Couldn't move “Charlie”. That would put pages more than 1 level deep, the most Docs allows. Choose a place higher up.");
    expect(s.calls.some((c) => c.endsWith("/move"))).toBe(false);
    expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);

    cleanup();
    cache.clear();
    s.reportLimits = false;
    mount("ENG");
    await screen.findByRole("tree");
    await waitFor(() => expect(s.calls.filter((c) => c === "GET /me").length).toBeGreaterThanOrEqual(2));
    dragTo(row("Charlie"), ROW + 16);
    await waitFor(() => expect(s.calls).toContain(`POST /pages/${f.C.id}/move`));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't move “Charlie”. That would put pages deeper than Docs allows. Choose a place higher up. Nothing was changed.");
    expect(s.pages.get(f.C.id)!.meta.parent_id).toBeNull();
  });

  it("a refused move snaps back and says why, with the server's hint", async () => {
    eng();
    mount("ENG");
    await screen.findByRole("tree");
    s.failNext = { match: /\/move$/, error: new ConnectError({ status: 403, code: "forbidden", message: "You can't do that here", hint: "Ask a space admin." }) };
    act(() => row("Alpha").focus());
    key("ArrowDown", { altKey: true, shiftKey: true });
    expect(names()).toEqual(["Bravo", "Alpha", "Charlie"]);
    const alert = await screen.findByRole("alert");
    expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(alert.textContent).toBe("Couldn't move “Alpha”. You need edit access here. Ask a space admin.");
    expect(topLevel()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("shows a detached page under its visible parent, and asks before moves that change who can see a page", async () => {
    const f = eng();
    const orphan = s.addPage("ENG", "Orphan", f.B.id, { restricted: true });
    s.stored(f.C.id).meta.restricted = true;
    preload("ENG", (n) => (n.id === orphan.id ? { ...n, detached: true } : n));
    mount("ENG", { current: orphan.id });
    await waitFor(() => expect(names()).toEqual(["Alpha", "Bravo", "Orphan", "Charlie"]));
    const r = row("Orphan");
    expect(r.getAttribute("aria-level")).toBe("2");
    expect(r.title).toBe("Orphan. Its parent page is restricted, so it shows here.");
    expect(within(r).getByRole("img", { name: "Only some people can see this page" })).toBeTruthy();

    dragTo(r, 3 * ROW + 16);
    const ask = screen.getByRole("group", { name: "Move “Orphan” into “Charlie”? Its own access list still decides who can see it." });
    expect(s.calls.some((c) => c.endsWith("/move"))).toBe(false);
    fireEvent.click(within(ask).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(s.pages.get(orphan.id)!.meta.parent_id).toBe(f.C.id));

    dragTo(row("Bravo"), 2 * ROW + 16);
    expect(screen.getByRole("group", { name: "Move “Bravo” into “Charlie”? Only people who can see “Charlie” will see it." })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Move" }), { key: "Escape" });
    expect(screen.queryByRole("group")).toBeNull();
    expect(focused()).toBe("Bravo");
  });

  it("a drop out from under a restricted page: the server's dry run decides; a page admin is asked with the count, others are told", async () => {
    const f = eng();
    s.stored(f.A.id).meta.restricted = true;
    s.stored(f.A1.id).meta.my_level = "edit";
    mount("ENG", { current: f.A1.id });
    await waitFor(() => expect(names()).toEqual(["Alpha", "Alpha one", "Alpha two", "Bravo", "Charlie"]));
    dragTo(row("Alpha one"), 3 * ROW + 16);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Couldn't move “Alpha one”. Moving it there would let more people see it, so only an admin of the page can move it there. Pick a place whose readers can already see it, or ask an admin of the page.");
    expect(s.calls.filter((c) => c === `POST /pages/${f.A1.id}/move`)).toHaveLength(1);
    expect(s.pages.get(f.A1.id)!.meta.parent_id).toBe(f.A.id);

    fireEvent.keyDown(alert, { key: "Escape" });
    s.stored(f.A1.id).meta.my_level = "admin";
    dragTo(row("Alpha one"), 3 * ROW + 16);
    const ask = await screen.findByRole("group", { name: "Move “Alpha one” into “Bravo”? Moving here lets 12 more people see this page." });
    expect(s.pages.get(f.A1.id)!.meta.parent_id).toBe(f.A.id);
    const sent: unknown[] = [];
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => (path.endsWith("/move") && sent.push(body), send(m, path, body))) as typeof s.request;
    fireEvent.click(within(ask).getByRole("button", { name: "Move anyway" }));
    await waitFor(() => expect(s.pages.get(f.A1.id)!.meta.parent_id).toBe(f.B.id));
    expect(sent).toEqual([expect.objectContaining({ parent_id: f.B.id, widen: true })]);
  });

  it("a server without the move dry run: the move's own 409 docs_move_widens asks the page admin the same", async () => {
    const f = eng();
    s.stored(f.A.id).meta.restricted = true;
    s.stored(f.A1.id).meta.my_level = "admin";
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => ((body as { dry_run?: boolean } | undefined)?.dry_run ? {} : send(m, path, body))) as typeof s.request;
    mount("ENG", { current: f.A1.id });
    await waitFor(() => expect(names()).toEqual(["Alpha", "Alpha one", "Alpha two", "Bravo", "Charlie"]));
    dragTo(row("Alpha one"), 3 * ROW + 16);
    const ask = await screen.findByRole("group", { name: "Move “Alpha one” into “Bravo”? Moving here lets 12 more people see this page." });
    await waitFor(() => expect(names()).toEqual(["Alpha", "Alpha one", "Alpha two", "Bravo", "Charlie"]));
    fireEvent.click(within(ask).getByRole("button", { name: "Move anyway" }));
    await waitFor(() => expect(s.pages.get(f.A1.id)!.meta.parent_id).toBe(f.B.id));
  });

  it("trashing a page with pages under it asks first; Undo brings it back", async () => {
    const f = eng();
    mount("ENG");
    await screen.findByRole("tree");
    fireEvent.contextMenu(row("Alpha"), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to trash/ }));
    const ask = screen.getByRole("group", { name: "Trash “Alpha” and its 3 pages?" });
    fireEvent.click(within(ask).getByRole("button", { name: "Move to trash" }));
    expect(names()).toEqual(["Bravo", "Charlie"]);
    await waitFor(() => expect(s.pages.get(f.A.id)!.meta.deleted_at).toBeTruthy());
    const done = await screen.findByText("Moved “Alpha” to the trash.");
    fireEvent.click(within(done.closest(".pt-note") as HTMLElement).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(s.pages.get(f.A.id)!.meta.deleted_at).toBeNull());
    await waitFor(() => expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]));
  });

  it("read-only spaces: no +, no drag, no rename; the menu has Open and Copy link", async () => {
    s.addSpace("RO", "Handbook", "view");
    const w = s.addPage("RO", "Welcome");
    s.addPage("RO", "Policies");
    const { onOpen } = mount("RO", { withButton: true });
    await screen.findByRole("tree");
    expect(document.querySelector(".pt-add")).toBeNull();
    expect(screen.queryByRole("button", { name: "New page" })).toBeNull();
    act(() => row("Welcome").focus());
    key("F2");
    expect(screen.queryByRole("textbox")).toBeNull();
    dragTo(row("Policies"), 2);
    expect(document.querySelector(".pt-ghost")).toBeNull();
    expect(s.calls.some((c) => c.endsWith("/move"))).toBe(false);

    key("F10", { shiftKey: true });
    const menu = screen.getByRole("menu");
    expect([...menu.querySelectorAll(".menu-text")].map((e) => e.textContent)).toEqual(["Open", "Copy link"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Copy link/ }));
    await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`/docs/pages/${w.id}\\?ds=RO$`))));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("empty spaces say so, and offer the first page where you can edit", async () => {
    s.addSpace("NEW", "New team", "edit");
    s.addSpace("RO", "Handbook", "view");
    mount("RO");
    expect(await screen.findByText("No pages yet")).toBeTruthy();
    cleanup();
    const { onOpen } = mount("NEW");
    fireEvent.click(await screen.findByRole("button", { name: "Create the first page" }));
    const input = screen.getByRole("textbox", { name: "New page title" });
    fireEvent.change(input, { target: { value: "Charter" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpen).toHaveBeenCalled());
    await waitFor(() => expect(names()).toEqual(["Charter"]));
  });

  it("a long title gets its full words as a tooltip on hover, only while it is cut off", async () => {
    eng();
    s.addPage("ENG", "Event bus and outbox: how writes fan out");
    mount("ENG");
    await waitFor(() => expect(names()).toContain("Event bus and outbox: how writes fan out"));
    const r = row("Event bus and outbox: how writes fan out");
    expect(r.hasAttribute("title")).toBe(false);
    widths(r.querySelector(".pt-title")!, 240, 150);
    fireEvent.pointerEnter(r);
    expect(r.title).toBe("Event bus and outbox: how writes fan out");
    widths(r.querySelector(".pt-title")!, 240, 240);
    fireEvent.pointerLeave(r);
    fireEvent.pointerEnter(r);
    expect(r.hasAttribute("title")).toBe(false);
    widths(row("Bravo").querySelector(".pt-title")!, 40, 40);
    fireEvent.pointerEnter(row("Bravo"));
    expect(row("Bravo").hasAttribute("title")).toBe(false);
  });

  it("warms a page after a short hover, once", async () => {
    const f = eng();
    mount("ENG");
    await screen.findByRole("tree");
    const item = row("Bravo").parentElement!;
    fireEvent.pointerEnter(item);
    fireEvent.pointerLeave(item);
    await new Promise((r) => setTimeout(r, 160));
    expect(s.calls).not.toContain(`GET /pages/${f.B.id}?visit=false`);
    fireEvent.pointerEnter(item);
    await new Promise((r) => setTimeout(r, 160));
    fireEvent.pointerLeave(item);
    fireEvent.pointerEnter(item);
    await new Promise((r) => setTimeout(r, 160));
    expect(s.calls.filter((c) => c === `GET /pages/${f.B.id}?visit=false`)).toHaveLength(1);
    expect(loadStatic).toHaveBeenCalled();
    // The editor's entry with its Tiptap chunk (each loads once; the loader keeps it).
    expect(preloadEditor).toHaveBeenCalled();
  });

  it("a touch on a row warms its page at once, without the hover's wait", async () => {
    const f = eng();
    mount("ENG");
    await screen.findByRole("tree");
    fireEvent.pointerDown(row("Bravo"), { button: 0, pointerType: "touch", clientX: 40, clientY: 16 });
    await waitFor(() => expect(s.calls).toContain(`GET /pages/${f.B.id}?visit=false`));
    expect(s.calls).not.toContain(`GET /pages/${f.B.id}`);
  });
});

/** The last row when everything is open: the last child of the last child … of the last top-level page. */
function titleOfLast(t: SpaceTree): string {
  const kids = new Map<string | null, TreeNode[]>();
  for (const n of t.nodes) kids.set(n.parent_id, [...(kids.get(n.parent_id) ?? []), n]);
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const last = (list: TreeNode[]) => list.toSorted((a, b) => (a.position < b.position ? -1 : 1)).at(-1)!;
  let at = last(kids.get(null)!);
  for (let list = kids.get(at.id); list?.length; list = kids.get(at.id)) at = last(list);
  return at.title;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
