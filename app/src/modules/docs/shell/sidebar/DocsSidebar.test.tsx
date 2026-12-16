// @vitest-environment jsdom
// The Docs column against the fake server: your personal space first, the space switcher (lists, filters, switches),
// Create a space (key suggestion, checks, refusals in words), Starred and Recent rows, and the SSO state.

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError } from "../../host/connect";
import { setDocsTransport } from "../../data/store";
import type { DocSpace, ListOut, Me } from "../../data/types";
import { docsHref, docsRef, lastDocsSpace } from "../nav";
import { TAKEN_HINT } from "./fakeSpaces";
import { KEY_RULE, suggestKey } from "./spaceKey";
import { docsServer, docsSession, mountColumn, opened } from "./testing";
import { setDocsOwner } from "../../host/docsHost";
import { pickSpace, sortSpaces } from "./here";

vi.mock("./tree/PageTree", () => ({
  PageTree: ({ spaceKey, currentPageId }: { spaceKey: string; currentPageId: string | null }) => <div data-testid="tree" data-space={spaceKey} data-current={currentPageId ?? ""} />,
}));

const names = (el: HTMLElement) => [...el.querySelectorAll(".docs-opt-name")].map((n) => n.textContent);

async function openSwitcher(name: RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.getByRole("dialog", { name: "Switch space" });
}

beforeEach(() => (localStorage.clear(), sessionStorage.clear(), setDocsOwner(() => "p-tester")));
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

describe("the space switcher", () => {
  it("lists your personal space, starred and team spaces (nobody else's personal one), filters, and switches", async () => {
    docsServer();
    const session = docsSession("docs.space", { ds: "ENG" });
    const { actions } = mountColumn(session);
    expect((await screen.findByTestId("tree")).dataset.space).toBe("ENG");
    const pop = await openSwitcher(/^Engineering: switch space/);
    await waitFor(() => expect(within(pop).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["Your personal space", "Starred", "Team spaces", "More"]));
    const groups = within(pop).getAllByRole("group");
    expect(groups.map(names)).toEqual([["Your personal space"], ["Pumps"], ["Engineering", "Field operations"], ["Add new space…"]]);
    expect(groups[0]!.querySelector(".docs-opt-key")?.textContent).toBe("~ada");
    expect(within(pop).queryByText("Personal spaces")).toBeNull();
    expect(within(pop).queryByText("Grace Hopper")).toBeNull();
    // The current space is the selected option, with its key quietly beside the name.
    const eng = within(pop).getByRole("option", { selected: true });
    expect(eng.querySelector(".docs-opt-key")?.textContent).toBe("ENG");
    expect(eng.getAttribute("href")).toBe(docsHref(docsRef.space("ENG")));

    const find = within(pop).getByRole("combobox", { name: "Find a space" });
    expect(document.activeElement).toBe(find);
    fireEvent.change(find, { target: { value: "personal" } });
    expect(names(pop)).toEqual(["Your personal space", "Add new space…"]);
    fireEvent.change(find, { target: { value: "field" } });
    expect(names(pop)).toEqual(["Field operations", "Add new space…"]);
    fireEvent.keyDown(find, { key: "Enter" });
    expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.space", { ds: "OPS" }));
    expect(screen.queryByRole("dialog", { name: "Switch space" })).toBeNull();
    expect(lastDocsSpace()).toBe("OPS");

    const again = await openSwitcher(/^Engineering: switch space/);
    fireEvent.click(within(again).getByRole("option", { name: /Pumps/ }));
    expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.space", { ds: "PUMP" }));
    // Escape closes it and gives focus back to the switcher.
    const third = await openSwitcher(/^Engineering: switch space/);
    fireEvent.keyDown(third, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Switch space" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Engineering: switch space/ }));
  });

  it("shows your personal space where no view names one: /me made it, nothing to make by hand", async () => {
    const s = docsServer();
    const session = docsSession("docs.home");
    const { actions } = mountColumn(session);
    const button = await screen.findByRole("button", { name: "Your personal space: switch space" });
    expect((await screen.findByTestId("tree")).dataset.space).toBe("~ada");
    expect(s.spaces.get("~ada")).toMatchObject({ kind: "personal", owner: s.me });
    expect(s.calls).not.toContain("POST /spaces");
    fireEvent.click(button);
    const pop = screen.getByRole("dialog", { name: "Switch space" });
    const yours = await within(pop).findByRole("option", { name: /Your personal space/ });
    expect(yours.getAttribute("aria-selected")).toBe("true");
    expect(yours.getAttribute("href")).toBe(docsHref(docsRef.space("~ada")));
    fireEvent.click(within(pop).getByRole("option", { name: /Engineering/ }));
    expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.space", { ds: "ENG" }));
  });

  it("an agent (no personal space) gets its default space and no personal entry", async () => {
    const s = docsServer();
    s.personalOnMe = false;
    mountColumn(docsSession("docs.home"));
    const pop = await openSwitcher(/^Engineering: switch space/);
    expect(within(pop).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["Starred", "Team spaces", "More"]);
    expect(within(pop).queryByText("Your personal space")).toBeNull();
    expect(s.spaces.has("~ada")).toBe(false);
  });
});

describe("which space, in which order", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const space = (key: string, name: string, extra: Partial<DocSpace> = {}) => ({ key, name, kind: key.startsWith("~") ? "personal" : "team", starred: false, ...extra }) as DocSpace;
  const list: ListOut<DocSpace> = {
    items: [space("OPS", "Field operations"), space("OLD", "Archive", { kind: "archive" }), space("PUMP", "Pumps", { starred: true }), space("~grace", "Grace Hopper"), space("~ada", "Ada Lovelace"), space("ENG", "engineering")],
    next_cursor: null,
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const me = (personal: string | null, dflt: string | null = personal): Me => ({ personal_space: personal ? { id: "x", key: personal, name: "Ada", icon: null } : null, default_space_key: dflt }) as Me;

  it("sortSpaces: yours, starred, then team and archive spaces by name; never another person's", () => {
    expect(sortSpaces(list.items, "~ada").map((s) => s.key)).toEqual(["~ada", "PUMP", "OLD", "ENG", "OPS"]);
    // Before /me: the personal space the server lists is yours. An agent: none.
    expect(sortSpaces(list.items.filter((s) => s.key !== "~grace")).map((s) => s.key)).toEqual(["~ada", "PUMP", "OLD", "ENG", "OPS"]);
    expect(sortSpaces(list.items, null).map((s) => s.key)).toEqual(["PUMP", "OLD", "ENG", "OPS"]);
  });

  it("pickSpace: the front view's, else yours, else your default, else the last used, else the first", () => {
    expect(pickSpace("ENG", "OPS", me("~ada"), list)).toBe("ENG");
    expect(pickSpace(null, "OPS", me("~ada"), list)).toBe("~ada");
    expect(pickSpace(null, "OPS", me("~ada"), undefined)).toBe("~ada");
    expect(pickSpace(null, "OPS", me(null, "ENG"), list)).toBe("ENG");
    expect(pickSpace(null, "OPS", me(null, "GONE"), list)).toBe("OPS");
    expect(pickSpace(null, null, me(null, null), list)).toBe("PUMP");
    expect(pickSpace(null, "OPS", undefined, { items: list.items.filter((s) => s.key !== "~grace"), next_cursor: null })).toBe("~ada");
  });
});

describe("Create a space", () => {
  it("is offered only to people who may create one", async () => {
    docsServer();
    mountColumn(docsSession("docs.space", { ds: "ENG" }), () => false);
    await screen.findByTestId("tree");
    const pop = await openSwitcher(/^Engineering: switch space/);
    await waitFor(() => expect(names(pop)).toContain("Engineering"));
    expect(names(pop)).not.toContain("Add new space…");
    expect(within(pop).queryByRole("group", { name: "More" })).toBeNull();
  });


  it("suggests a key from the name, checks it, says the server's refusal in words, then creates and opens", async () => {
    const s = docsServer();
    const session = docsSession("docs.space", { ds: "ENG" });
    const { actions } = mountColumn(session);
    await screen.findByTestId("tree");
    const pop = await openSwitcher(/^Engineering: switch space/);
    fireEvent.click(within(pop).getByRole("option", { name: "Add new space…" }));
    const dlg = screen.getByRole("dialog", { name: "Create a space" });
    const name = within(dlg).getByLabelText(/^Name/);
    const key = within(dlg).getByLabelText(/^Key/) as HTMLInputElement;
    const create = within(dlg).getByRole("button", { name: "Create space" });

    fireEvent.change(name, { target: { value: "Pump test lab" } });
    expect(key.value).toBe("PTL");
    // Typed keys are capitals and digits only, and must start with a letter.
    fireEvent.change(key, { target: { value: "9-lab" } });
    expect(key.value).toBe("9LAB");
    await act(async () => fireEvent.click(create));
    expect(within(dlg).getByText(KEY_RULE)).toBeTruthy();
    expect(key.getAttribute("aria-invalid")).toBe("true");
    expect(s.calls).not.toContain("POST /spaces");
    // A key the list doesn't know yet but the server has: its refusal, with its hint.
    s.addSpace("LAB", "Old lab");
    fireEvent.change(key, { target: { value: "LAB" } });
    await act(async () => fireEvent.click(create));
    expect(await within(dlg).findByText(`Another space already uses LAB. Pick a different key. ${TAKEN_HINT}`)).toBeTruthy();

    fireEvent.change(key, { target: { value: "PTL" } });
    fireEvent.change(within(dlg).getByLabelText(/^What it's for/), { target: { value: "Bench tests for the pump line" } });
    await act(async () => fireEvent.click(create));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create a space" })).toBeNull());
    expect(s.spaces.get("PTL")).toMatchObject({ name: "Pump test lab", description: "Bench tests for the pump line", kind: "team" });
    expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.space", { ds: "PTL" }));
  });

  it("suggests keys people would pick", () => {
    expect(suggestKey("Field operations")).toBe("FO");
    expect(suggestKey("Software")).toBe("SOFTWARE");
    expect(suggestKey("Énergie solaire")).toBe("ES");
    expect(suggestKey("3D printing")).toBe("DPRINTING");
    expect(suggestKey("Field operations", new Set(["FO", "FO2"]))).toBe("FO3");
  });
});

describe("Starred and Recent", () => {
  it("rows are links that open their page in place, with the space named when it isn't this one", async () => {
    const s = docsServer();
    const spec = s.addPage("ENG", "Pump spec");
    const list = s.addPage("OPS", "Site checklist");
    const blank = s.addPage("ENG", "");
    s.stars.add(spec.id);
    s.visits = [{ id: list.id, at: new Date().toISOString() }, { id: blank.id, at: new Date().toISOString() }];
    const session = docsSession("docs.space", { ds: "ENG" });
    const { actions, rerender } = mountColumn(session);

    const starred = screen.getByRole("group", { name: "Starred" });
    const row = await within(starred).findByRole("link", { name: "Pump spec" });
    expect(row.getAttribute("href")).toBe(docsHref(docsRef.page("ENG", spec.id)));
    fireEvent.click(row);
    expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.page", { ds: "ENG", pg: spec.id }));

    const recent = screen.getByRole("group", { name: "Recent" });
    const other = await within(recent).findByRole("link", { name: /Site checklist/ });
    expect(other.querySelector(".docs-row-note")?.textContent).toBe(", in Field operations");
    expect(within(recent).getByRole("link", { name: "Untitled" })).toBeTruthy();
    // ⌘-click is the browser's (a new tab on the web), not ours.
    const n = vi.mocked(actions.call).mock.calls.length;
    fireEvent.click(other, { metaKey: true });
    expect(vi.mocked(actions.call).mock.calls.length).toBe(n);
    fireEvent.click(other);
    expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.page", { ds: "OPS", pg: list.id }));

    // The page in front is lit, and the tree is told which page that is.
    rerender(docsSession("docs.page", { ds: "ENG", pg: spec.id }));
    expect(within(starred).getByRole("link", { name: "Pump spec" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("tree").dataset.current).toBe(spec.id);
  });

  it("a long title shows in full as a tooltip only while the row cuts it off", async () => {
    const s = docsServer();
    const long = s.addPage("OPS", "Commissioning checklist for the thermal storage block");
    s.stars.add(long.id);
    mountColumn(docsSession("docs.space", { ds: "ENG" }));
    const row = await within(screen.getByRole("group", { name: "Starred" })).findByRole("link", { name: /Commissioning checklist/ });
    expect(row.hasAttribute("title")).toBe(false);
    const label = row.querySelector(".tt")!;
    const widths = (scroll: number, client: number) => {
      Object.defineProperty(label, "scrollWidth", { configurable: true, value: scroll });
      Object.defineProperty(label, "clientWidth", { configurable: true, value: client });
    };
    widths(320, 140);
    fireEvent.pointerEnter(row);
    expect(row.title).toBe("Commissioning checklist for the thermal storage block · Field operations");
    widths(320, 320);
    fireEvent.pointerLeave(row);
    fireEvent.pointerEnter(row);
    expect(row.hasAttribute("title")).toBe(false);
  });

  it("folds a section away and remembers it", async () => {
    docsServer();
    const { view } = mountColumn(docsSession("docs.space", { ds: "ENG" }));
    const fold = await screen.findByRole("button", { name: "Recent" });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    view.unmount();
    mountColumn(docsSession("docs.space", { ds: "ENG" }));
    expect((await screen.findByRole("button", { name: "Recent" })).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Starred" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("New page makes a page in this space and opens it; view-only spaces don't offer it", async () => {
    const s = docsServer();
    const session = docsSession("docs.space", { ds: "ENG" });
    const { actions, rerender } = mountColumn(session);
    const add = await screen.findByRole("button", { name: "New page in Engineering" });
    await act(async () => fireEvent.click(add));
    const made = [...s.pages.values()].find((p) => p.meta.space_key === "ENG")!;
    await waitFor(() => expect(actions.call).toHaveBeenLastCalledWith(...opened(session, "docs.page", { ds: "ENG", pg: made.meta.id })));
    rerender(docsSession("docs.space", { ds: "OPS" }));
    await screen.findByRole("button", { name: /^Field operations: switch space/ });
    expect(screen.queryByRole("button", { name: /^New page in/ })).toBeNull();
  });
});

describe("states", () => {
  it("without single sign-on, the column says so and offers sign-in", async () => {
    const s = docsServer();
    s.on("GET", /^\/me$/, () => {
      throw new ConnectError({ status: 403, code: "docs_verified_required", message: "Sign in with SSO", hint: "" });
    });
    mountColumn(docsSession("docs.home"));
    expect(await screen.findByText("Sign in with single sign-on to use Docs")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /switch space/ })).toBeNull();
  });

  it("offline, it keeps what it has and says so in one quiet line", async () => {
    const s = docsServer();
    s.on("GET", /^\/me$/, () => {
      throw new ConnectError({ code: "network", message: "offline" });
    });
    mountColumn(docsSession("docs.space", { ds: "ENG" }));
    expect(await screen.findByText("Offline · showing what was saved")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Engineering: switch space/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Docs home" }).getAttribute("href")).toBe(docsHref(docsRef.home()));
  });

  it("a list route the server doesn't have yet (404) hides its section; any other failure says so with Try again", async () => {
    const s = docsServer();
    s.on("GET", /^\/starred$/, () => {
      throw new ConnectError({ status: 404, code: "not_found", message: "no route for /api/v1/docs/starred" });
    });
    s.on("GET", /^\/recent$/, () => {
      throw new ConnectError({ status: 500, code: "internal", message: "boom" });
    });
    mountColumn(docsSession("docs.space", { ds: "ENG" }));
    expect(await screen.findByText(/Couldn't load this list/)).toBeTruthy();
    expect(screen.getByText("Recent")).toBeTruthy();
    expect(screen.queryByText("Starred")).toBeNull();
  });

  it("Templates and Trash sit at the bottom, for this space, lit when in front", async () => {
    docsServer();
    mountColumn(docsSession("docs.trash", { ds: "ENG" }));
    const trash = await screen.findByRole("link", { name: "Trash" });
    expect(trash.getAttribute("aria-current")).toBe("page");
    expect(trash.closest(".docs-side-foot")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Templates" }).getAttribute("href")).toBe(docsHref(docsRef.templates("ENG")));
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
