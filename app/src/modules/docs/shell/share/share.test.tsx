// @vitest-environment jsdom
// Sharing journeys on the in-memory server: add a group by its received key, optimistic changes that roll back with
// the hint, restrict / unrestrict, ask for access, answer a request, a space that keeps an admin, personal spaces.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocsServer } from "../../data/fake";
import { paths } from "../../data/client";
import { cache, docs, setDocsTransport } from "../../data/store";
import type { SpaceTree } from "../../data/types";
import { docsShortLink, docsWebLink } from "../links";
import { installShareRoutes, type ShareFake } from "./fakeShare";
import { grantOf, PERSONAL_ONLY, refusal, setPageAccess, setSpaceAccess } from "./access";
import { ConnectError } from "../../host/connect";
import { ShareDialog } from "./ShareDialog";
import { RequestAccess } from "./RequestAccess";
import { PermissionsProvider } from "../../../../ui";
import { fakeApi, unmarkedFields } from "../../../../ui/form/testing";
import { useTransport } from "../../../../api/client";
import { webTransport } from "../../../../api/transport";

const clip = vi.hoisted(() => ({ write: vi.fn(async (_text: string) => true) }));
vi.mock("../../host/shell", async (orig) => ({ ...(await orig<typeof import("../../host/shell")>()), writeClipboard: clip.write }));

const ADA = "person:ada@example.com";
const select = (label: string) => screen.getByLabelText(label) as HTMLSelectElement;
const findSelect = async (label: string) => (await screen.findByLabelText(label)) as HTMLSelectElement;

let s: FakeDocsServer;
let share: ShareFake;
const onClose = vi.fn();
const openPage = (id: string) => render(<ShareDialog target={{ kind: "page", page: s.page(id) }} onClose={onClose} />);

beforeEach(() => {
  sessionStorage.clear();
  s = new FakeDocsServer();
  share = installShareRoutes(s);
  setDocsTransport(s);
  onClose.mockReset();
  clip.write.mockClear();
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

describe("ShareDialog: a page", () => {
  it("copies its links, and the picker adds a department with exactly the key it received", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    share.directory.push({ principal: "department:power electronics (pe)", kind: "department", value: "Power Electronics (PE)", label: "Power Electronics", member_count: 6 });
    openPage(p.id);
    expect(screen.getByRole("heading", { name: "Share Roadmap" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy short link" }));
    await waitFor(() => expect(clip.write.mock.calls.map((c) => c[0])).toEqual([docsWebLink("ENG", p.id), docsShortLink(p.id)]));
    expect(await screen.findAllByText("Copied")).toHaveLength(2);

    expect(await screen.findByText("Same as Engineering: everyone who can see the space.")).toBeTruthy();
    const box = screen.getByRole("combobox", { name: "Add people, departments, teams or roles" });
    // Access arrived after the dialog opened: the picker takes focus from the dialog's Close.
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: "power" } });
    const opt = await screen.findByRole("option", { name: /Power Electronics/ });
    expect(within(opt).getByText("6 people")).toBeTruthy();
    expect(screen.getByText("Departments")).toBeTruthy();
    // Escape closes the results first; the dialog stays open.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: "power" } });
    fireEvent.click(await screen.findByRole("option", { name: /Power Electronics/ }));
    fireEvent.change(select("Level for who you add"), { target: { value: "edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect((await findSelect("Access for Power Electronics")).value).toBe("edit");
    expect(share.writes.map(({ call, body }) => ({ call, body }))).toEqual([
      {
        call: `PUT /pages/${p.id}/access`,
        body: { restricted: true, grants: [{ principal: "everyone", level: "view" }, { principal: ADA, level: "admin" }, { principal: "department:software", level: "edit" }, { principal: "department:power electronics (pe)", level: "edit" }] },
      },
    ]);
  });

  it("changes a level and removes people at once, and rolls back with the hint when it would lock you out", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Payroll");
    share.restrict(p.id, [{ principal: ADA, level: "admin" }, { principal: "person:grace@example.com", level: "edit" }, { principal: "department:software", level: "view" }]);
    openPage(p.id);
    const mine = await findSelect("Access for Ada Lovelace");
    expect(mine.closest("li")!.textContent).toContain("(you)");
    expect(screen.getByText("Space admins (always have access)")).toBeTruthy();
    s.latency = 20;

    fireEvent.change(mine, { target: { value: "edit" } });
    expect(select("Access for Ada Lovelace").value).toBe("edit");
    expect(await screen.findByText("Keep yourself as an admin or ask another admin.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("You'd lose your own access.");
    expect(select("Access for Ada Lovelace").value).toBe("admin");

    fireEvent.click(screen.getByRole("button", { name: "Remove Grace Hopper" }));
    expect(screen.queryByLabelText("Access for Grace Hopper")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(share.writes.at(-1)?.body).toEqual({ restricted: true, grants: [{ principal: ADA, level: "admin" }, { principal: "department:software", level: "view" }] }));

    fireEvent.click(screen.getByRole("button", { name: "Remove Ada Lovelace" }));
    expect(screen.queryByLabelText("Access for Ada Lovelace")).toBeNull();
    expect((await findSelect("Access for Ada Lovelace")).value).toBe("admin");
    expect(screen.getByRole("alert").textContent).toContain("Keep yourself as an admin");
    expect(screen.queryByLabelText("Access for Grace Hopper")).toBeNull();
    expect(share.pageAcl.get(p.id)).toHaveLength(2);
  });

  it("sends the version it showed; a list someone else changed meanwhile reloads with one line, nothing overwritten", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Payroll");
    share.restrict(p.id, [{ principal: ADA, level: "admin" }, { principal: "person:grace@example.com", level: "edit" }]);
    openPage(p.id);
    fireEvent.change(await findSelect("Access for Grace Hopper"), { target: { value: "view" } });
    await waitFor(() => expect(share.writes).toHaveLength(1));
    expect(share.writes[0]!.ifMatch).toBe('"v1"');
    fireEvent.change(select("Access for Grace Hopper"), { target: { value: "comment" } });
    await waitFor(() => expect(share.writes).toHaveLength(2));
    expect(share.writes[1]!.ifMatch).toBe('"v2"');
    // Someone else, elsewhere: Grace gets admin and the version moves on.
    share.pageAcl.set(p.id, [{ principal: ADA, level: "admin" }, { principal: "person:grace@example.com", level: "admin" }]);
    share.bump(`page:${p.id}`);
    fireEvent.click(screen.getByRole("button", { name: "Remove Grace Hopper" }));
    expect(await screen.findByText(/Someone changed access while you had this open/)).toBeTruthy();
    expect((await findSelect("Access for Grace Hopper")).value).toBe("admin");
    await waitFor(() => expect(select("Access for Grace Hopper").value).toBe("admin"));
    expect(share.writes).toHaveLength(2);
    expect(share.pageAcl.get(p.id)!.find((g) => g.principal.includes("grace"))?.level).toBe("admin");
  });

  it("Restrict this page starts its own list from the inherited one, and the tree's lock follows", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    await cache.fetch(paths.tree("ENG"), () => docs().tree("ENG"));
    openPage(p.id);
    expect(await screen.findByText("Only the people below will see it, and pages under it.")).toBeTruthy();
    expect(screen.queryByLabelText("Access for Software")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restrict this page" }));
    // Everyone in your organization is left off: restricting narrows the inherited list.
    expect(screen.queryByText(/everyone in your organization can/)).toBeNull();
    expect(cache.peek<SpaceTree>(paths.tree("ENG"))!.nodes.find((n) => n.id === p.id)!.restricted).toBe(true);
    expect((await findSelect("Access for Software")).value).toBe("edit");
    expect(share.writes.map(({ call, body }) => ({ call, body }))).toEqual([{ call: `PUT /pages/${p.id}/access`, body: { restricted: true, grants: [{ principal: ADA, level: "admin" }, { principal: "department:software", level: "edit" }] } }]);
  });

  it("Remove restriction asks once (Escape cancels the question, not the dialog), then inherits again", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Payroll");
    share.restrict(p.id, [{ principal: ADA, level: "admin" }]);
    openPage(p.id);
    fireEvent.click(await screen.findByRole("button", { name: "Remove restriction" }));
    const ask = screen.getByRole("group", { name: "Remove restriction" });
    expect(within(ask).getByText("Everyone who can see Engineering will see it.")).toBeTruthy();
    fireEvent.keyDown(within(ask).getByRole("button", { name: "Remove restriction" }), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Remove restriction" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove restriction" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Remove restriction" })).getByRole("button", { name: "Remove restriction" }));
    expect(await screen.findByText("Same as Engineering: everyone who can see the space.")).toBeTruthy();
    expect(share.writes.map(({ call, body }) => ({ call, body }))).toEqual([{ call: `PUT /pages/${p.id}/access`, body: { restricted: false } }]);
    expect(share.pageAcl.has(p.id)).toBe(false);
    expect(s.pages.get(p.id)!.meta.restricted).toBe(false);
  });

  it("a restricted page whose list includes everyone says so, and offers Remove restriction right beside it", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Handbook");
    share.restrict(p.id, [{ principal: "everyone", level: "comment" }, { principal: ADA, level: "admin" }]);
    openPage(p.id);
    const lede = await screen.findByText("Restricted, but everyone in your organization can comment.");
    const act = lede.nextElementSibling as HTMLElement;
    expect(within(act).getByText("The list already includes everyone in your organization.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Remove restriction" })).toHaveLength(1);
    fireEvent.click(within(act).getByRole("button", { name: "Remove restriction" }));
    const ask = screen.getByRole("group", { name: "Remove restriction" });
    expect(within(ask).getByText("Everyone who can see Engineering will see it.")).toBeTruthy();
    fireEvent.click(within(ask).getByRole("button", { name: "Remove restriction" }));
    expect(await screen.findByText("Same as Engineering: everyone who can see the space.")).toBeTruthy();
    expect(share.writes.map(({ call, body }) => ({ call, body }))).toEqual([{ call: `PUT /pages/${p.id}/access`, body: { restricted: false } }]);
  });

  it("answers a request: Grant at a chosen level adds the person; Deny just clears it", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Runbook");
    const kj = share.addRequest(p.id, { id: "k", email: "katherine@example.com", name: "Katherine Johnson" }, "edit", "I'm on call this week");
    const at = share.addRequest(p.id, { id: "t", email: "alan@example.com", name: "Alan Turing" }, "view");
    openPage(p.id);
    expect(await screen.findByText("“I'm on call this week”")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Asking for access/ }).textContent).toContain("2");
    fireEvent.change(select("Access to give Katherine Johnson"), { target: { value: "comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Grant Katherine Johnson access" }));
    expect(screen.queryByText("“I'm on call this week”")).toBeNull();
    const row = (await screen.findByText("Katherine Johnson")).closest("li")!;
    expect(row.textContent).toContain("Can comment");
    expect(share.writes).toContainEqual({ call: `POST /access-requests/${kj.id}/grant`, body: { level: "comment" } });

    fireEvent.click(screen.getByRole("button", { name: "Deny Alan Turing" }));
    await waitFor(() => expect(share.writes).toContainEqual({ call: `POST /access-requests/${at.id}/deny`, body: {} }));
    expect(screen.queryByRole("heading", { name: /Asking for access/ })).toBeNull();
  });

  it("a request says in words where a grant lands (the space, an ancestor) and offers this page only", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const top = s.addPage("ENG", "Runbooks");
    const p = s.addPage("ENG", "Pump spec");
    const child = s.addPage("ENG", "Valve notes", top.id);
    const dana = share.addRequest(p.id, { id: "d", email: "dana@example.com", name: "Dana Scully" }, "view");
    openPage(p.id);
    expect(await screen.findByText("Gives Dana Scully view access to all of Engineering")).toBeTruthy();
    fireEvent.change(select("Access to give Dana Scully"), { target: { value: "comment" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "This page only" }));
    expect(screen.getByText("Gives Dana Scully comment access to this page only")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Grant Dana Scully access" }));
    await waitFor(() => expect(share.writes).toContainEqual({ call: `POST /access-requests/${dana.id}/grant`, body: { level: "comment", scope: "page" } }));
    expect(s.pages.get(p.id)!.meta.restricted).toBe(true);
    cleanup();

    share.restrict(top.id, [{ principal: `person:${s.me.email}`, level: "admin" }]);
    share.addRequest(child.id, { id: "d", email: "dana@example.com", name: "Dana Scully" }, "edit");
    cache.invalidate(paths.accessRequests());
    openPage(child.id);
    expect(await screen.findByText("Gives Dana Scully edit access to Runbooks and the pages under it")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "This page only" })).toBeTruthy();
  });

  it("read-only: the list without controls, and Ask for edit access", async () => {
    s.addSpace("ENG", "Engineering", "view");
    const p = s.addPage("ENG", "Handbook");
    openPage(p.id);
    expect(await screen.findByText("Only admins of this page can change who has access.")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Add people/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask for edit access" }));
    const lvl = select("Access to ask for");
    expect(document.activeElement).toBe(lvl);
    expect(lvl.value).toBe("edit");
    expect([...lvl.options].map((o) => o.text)).toEqual(["Can comment", "Can edit"]);
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("Asked. The page's owners will see your request.")).toBeTruthy();
    expect(share.writes.map(({ call, body }) => ({ call, body }))).toEqual([{ call: `POST /pages/${p.id}/access-requests`, body: { level: "edit" } }]);
  });
});

describe("people and units by id (API.md §1, 2026-11-14)", () => {
  const MY_ID = "0190a000-0000-7000-8000-0000000000a1";
  const ME_KEY = `person:${MY_ID}`;
  const MARY = "person:0190a000-0000-7000-8000-0000000000b2";
  const SSO_GROUP = "group:0190a000-0000-7000-8000-0000000000c3";
  const OLD = "team:0190a000-0000-7000-8000-0000000000d4";
  beforeEach(() => {
    share.mine.push(ME_KEY);
    share.directory.push(
      { principal: ME_KEY, kind: "person", id: MY_ID, label: "Ada Lovelace", sublabel: "ada@example.com · Software Engineer" },
      { principal: MARY, kind: "person", id: MARY.slice(7), label: "Mary Jackson", sublabel: "mary@example.com · Engineer" },
      { principal: SSO_GROUP, kind: "group", id: SSO_GROUP.slice(6), label: "Directory: Test Stand", member_count: 6 },
      { principal: OLD, kind: "team", id: OLD.slice(5), label: "Kiln", member_count: 0, gone: true },
    );
  });

  it("a row is you by your person id; a unit gone from the directory says it gives no access; groups have their own heading", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Rig plan");
    share.restrict(p.id, [{ principal: ME_KEY, level: "admin" }, { principal: OLD, level: "edit" }]);
    openPage(p.id);
    const mine = await findSelect("Access for Ada Lovelace");
    expect(mine.closest("li")!.textContent).toContain("(you)");
    expect(select("Access for Kiln").closest("li")!.textContent).toContain("No longer in the directory · gives no access");
    const box = screen.getByRole("combobox", { name: /^Add people/ });
    fireEvent.change(box, { target: { value: "directory" } });
    const opt = await screen.findByRole("option", { name: /Directory: Test Stand/ });
    expect(within(opt).getByText("6 people")).toBeTruthy();
    expect(screen.getByText("Groups")).toBeTruthy();
  });

  it("a unit's member count always shows, 0 too (a department share reaches only who carries that department): picker and rows", async () => {
    const EMPTY = "department:0190a000-0000-7000-8000-0000000000e5";
    const ONE = "team:0190a000-0000-7000-8000-0000000000f6";
    share.directory.push(
      { principal: EMPTY, kind: "department", id: EMPTY.slice(11), label: "Finance", member_count: 0 },
      { principal: ONE, kind: "team", id: ONE.slice(5), label: "Kiln Ops", member_count: 1 },
    );
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Budget");
    share.restrict(p.id, [{ principal: ME_KEY, level: "admin" }, { principal: EMPTY, level: "view" }, { principal: ONE, level: "view" }]);
    openPage(p.id);
    expect((await findSelect("Access for Finance")).closest("li")!.textContent).toContain("Department · 0 people");
    expect(select("Access for Kiln Ops").closest("li")!.textContent).toContain("Team · 1 person");
    const box = screen.getByRole("combobox", { name: /^Add people/ });
    fireEvent.change(box, { target: { value: "fin" } });
    expect(within(await screen.findByRole("option", { name: /Finance/ })).getByText("0 people")).toBeTruthy();
  });

  it("someone who can no longer be added (422 docs_unknown_principals): said by name, their row goes, the rest of the change is made", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Rig plan");
    share.restrict(p.id, [{ principal: ME_KEY, level: "admin" }, { principal: MARY, level: "edit" }, { principal: "department:software", level: "view" }]);
    openPage(p.id);
    await findSelect("Access for Mary Jackson");
    // Mary was set aside after the list was written: any write naming her is refused.
    share.refuses.add(MARY);
    fireEvent.change(select("Access for Software"), { target: { value: "comment" } });
    expect((await screen.findByRole("alert")).textContent).toContain("Mary Jackson can no longer be added.");
    await waitFor(() => expect(share.pageAcl.get(p.id)).toEqual([{ principal: ME_KEY, level: "admin" }, { principal: "department:software", level: "comment" }]));
    await waitFor(() => expect(screen.queryByLabelText("Access for Mary Jackson")).toBeNull());
    expect(select("Access for Software").value).toBe("comment");
    // Picked from a stale list: nothing else changes, nothing is written.
    const writes = share.writes.length;
    share.directory.push({ principal: "person:0190a000-0000-7000-8000-0000000000e5", kind: "person", id: "x", label: "Dorothy Vaughan", sublabel: "dorothy@example.com" });
    share.refuses.add("person:0190a000-0000-7000-8000-0000000000e5");
    const box = screen.getByRole("combobox", { name: /^Add people/ });
    fireEvent.change(box, { target: { value: "dorothy" } });
    fireEvent.click(await screen.findByRole("option", { name: /Dorothy Vaughan/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Dorothy Vaughan can no longer be added."));
    await waitFor(() => expect(screen.queryByLabelText("Access for Dorothy Vaughan")).toBeNull());
    expect(share.writes.length).toBe(writes);
  });
});

describe("ShareDialog: the shared principal picker", () => {
  it("groups matches by kind with labelled groups, offers Everyone, and every option is named inside the listbox", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    openPage(p.id);
    const box = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
    fireEvent.change(box, { target: { value: "o" } });
    const list = await screen.findByRole("listbox", { name: "Matches" });
    expect(box.getAttribute("aria-controls")).toBe(list.id);
    expect(box.getAttribute("aria-expanded")).toBe("true");
    const groups = within(list).getAllByRole("group").map((g) => g.getAttribute("aria-label") ?? document.getElementById(g.getAttribute("aria-labelledby") ?? "")?.textContent);
    expect(groups).toEqual(["Everyone", "People", "Departments", "Teams", "Roles"]);
    const opts = within(list).getAllByRole("option");
    expect(opts[0]!.textContent).toContain("Everyone in your organization");
    for (const o of opts) {
      expect(o.textContent?.trim()).toBeTruthy();
      expect(o.closest('[role="listbox"]')).toBe(list);
      expect(o.getAttribute("aria-selected")).toMatch(/^(true|false)$/);
    }
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(opts.length);
    expect(document.getElementById(box.getAttribute("aria-activedescendant") ?? "")).toBe(opts[0]);
  });

  it("picks a team with the keyboard, adds team:<id> at the chosen level, and focus comes back to the field", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    openPage(p.id);
    const box = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
    fireEvent.change(box, { target: { value: "o" } });
    const opts = within(await screen.findByRole("listbox", { name: "Matches" })).getAllByRole("option");
    const at = opts.findIndex((o) => o.textContent?.startsWith("Platform"));
    expect(at).toBeGreaterThan(0);
    for (let i = 0; i < at; i++) fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(box.getAttribute("aria-activedescendant")).toBe(opts[at]!.id);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.queryByRole("listbox")).toBeNull();
    const add = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
    expect(add.disabled).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(add));
    expect(document.querySelector(".ui-person-chip")?.textContent).toContain("Platform");
    fireEvent.change(select("Level for who you add"), { target: { value: "comment" } });
    fireEvent.click(add);
    expect((await findSelect("Access for Platform")).value).toBe("comment");
    expect(share.writes.at(-1)!.body.grants).toContainEqual({ principal: "team:platform", level: "comment" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add people, departments, teams or roles" })));
    expect(add.disabled).toBe(true);
  });

  it("marks who already has access in the list and picks their level back up", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    share.restrict(p.id, [{ principal: ADA, level: "admin" }, { principal: "team:controls", level: "edit" }]);
    openPage(p.id);
    const box = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
    fireEvent.change(box, { target: { value: "controls" } });
    const opt = await screen.findByRole("option", { name: /^Controls/ });
    expect(opt.textContent).toContain("Has access · Can edit");
    fireEvent.click(opt);
    expect(select("Level for who you add").value).toBe("edit");
  });

  it("a level chosen before the pick is the level added; a grant's own level shows only for who has it", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    share.restrict(p.id, [{ principal: ADA, level: "admin" }, { principal: "team:controls", level: "comment" }]);
    openPage(p.id);
    const box = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
    fireEvent.change(select("Level for who you add"), { target: { value: "edit" } });
    // Someone who has access shows their own level; picking someone new goes back to the chosen one.
    fireEvent.change(box, { target: { value: "controls" } });
    fireEvent.click(await screen.findByRole("option", { name: /^Controls/ }));
    expect(select("Level for who you add").value).toBe("comment");
    // The pick moves focus to Add; then back to the field, as a person clicks into it.
    const add = screen.getByRole("button", { name: "Add" });
    await waitFor(() => expect(document.activeElement).toBe(add));
    field().focus();
    fireEvent.change(field(), { target: { value: "grace" } });
    fireEvent.click(await screen.findByRole("option", { name: /Grace Hopper/ }));
    expect(select("Level for who you add").value).toBe("edit");
    await waitFor(() => expect(document.activeElement).toBe(add));
    fireEvent.click(add);
    expect((await findSelect("Access for Grace Hopper")).value).toBe("edit");
    expect(share.writes.at(-1)!.body.grants).toContainEqual({ principal: "person:grace@example.com", level: "edit" });
    // After an add the select is back at "Can view", and so is the next pick.
    expect(select("Level for who you add").value).toBe("view");
    await waitFor(() => expect(document.activeElement).toBe(field()));
    fireEvent.change(field(), { target: { value: "hardware" } });
    fireEvent.click(await screen.findByRole("option", { name: /^Hardware/ }));
    expect(select("Level for who you add").value).toBe("view");
  });
});

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}
const options = () => screen.queryAllByRole("option").map((o) => o.textContent);
const field = () => screen.getByRole("combobox", { name: "Add people, departments, teams or roles" });

describe("ShareDialog: Add new from the picker", () => {
  it("ends with Add new for each kind the person may create; a team made there by keyboard is picked and added as team:<id>", async () => {
    // The shared create dialog is a native <dialog>, which jsdom opens only by attribute.
    HTMLDialogElement.prototype.showModal ??= showModal;
    HTMLDialogElement.prototype.close ??= closeDialog;
    const made = fakeApi((c) => (c.method === "POST" && c.path.endsWith("/teams") ? { status: 201, body: { id: "0190a1b2-0000-7000-8000-00000000000a", name: (c.body as { name: string }).name, description: "" } } : undefined));
    try {
      s.addSpace("ENG", "Engineering", "admin");
      const p = s.addPage("ENG", "Roadmap");
      render(
        <PermissionsProvider can={(permission) => permission === "people:write"}>
          <ShareDialog target={{ kind: "page", page: s.page(p.id) }} onClose={onClose} />
        </PermissionsProvider>,
      );
      const box = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
      expect(box.getAttribute("aria-required")).toBe("true");
      fireEvent.change(box, { target: { value: "Ops crew" } });
      await waitFor(() => expect(options()).toContain("Add new team…"));
      const adds = options().filter((o) => o?.startsWith("Add new"));
      expect(adds).toEqual(["Add new person…", "Add new department…", "Add new team…"]);
      const team = screen.getAllByRole("option").find((o) => o.textContent === "Add new team…")!;
      for (let i = 0; i < 10 && box.getAttribute("aria-activedescendant") !== team.id; i++) fireEvent.keyDown(box, { key: "ArrowDown" });
      expect(box.getAttribute("aria-activedescendant")).toBe(team.id);
      fireEvent.keyDown(box, { key: "Enter" });
      const dialog = await screen.findByRole("dialog", { name: "New team" });
      expect(unmarkedFields(dialog)).toEqual([]);
      expect((within(dialog).getByLabelText(/^Name/) as HTMLInputElement).value).toBe("Ops crew");
      fireEvent.click(within(dialog).getByRole("button", { name: "Create team" }));
      await waitFor(() => expect(made.some((c) => c.method === "POST" && c.path.endsWith("/teams"))).toBe(true));
      await waitFor(() => expect(document.querySelector(".ui-person-chip")?.textContent).toContain("Ops crew"));
      const add = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
      expect(add.disabled).toBe(false);
      fireEvent.click(add);
      await waitFor(() => expect(share.writes.at(-1)?.body.grants).toContainEqual({ principal: "team:0190a1b2-0000-7000-8000-00000000000a", level: "view" }));
    } finally {
      useTransport(webTransport);
    }
  });

  it("offers no Add new to someone who may create nothing, and group and role only to Access admins", async () => {
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Roadmap");
    const view = openPage(p.id);
    const box = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
    fireEvent.change(box, { target: { value: "o" } });
    await screen.findByRole("listbox", { name: "Matches" });
    expect(options().filter((o) => o?.startsWith("Add new"))).toEqual([]);
    view.unmount();
    render(
      <PermissionsProvider can={(permission) => permission === "access:admin"}>
        <ShareDialog target={{ kind: "page", page: s.page(p.id) }} onClose={onClose} />
      </PermissionsProvider>,
    );
    const again = await screen.findByRole("combobox", { name: "Add people, departments, teams or roles" });
    fireEvent.change(again, { target: { value: "o" } });
    await waitFor(() => expect(options().filter((o) => o?.startsWith("Add new"))).toEqual(["Add new group…", "Add new role…"]));
  });
});

describe("RequestAccess", () => {
  it("posts the level and the note, then says who will see it", async () => {
    s.addSpace("ENG", "Engineering", null);
    const p = s.addPage("ENG", "Secret");
    const done = vi.fn();
    const view = render(<RequestAccess pageId={p.id} onDone={done} />);
    expect(unmarkedFields(view.container)).toEqual([]);
    expect(screen.getByRole("group", { name: /^Ask for/ }).querySelector("legend")?.textContent).toBe("Ask forRequired");
    expect(select("Access to ask for").getAttribute("aria-required")).toBe("true");
    const lvl = select("Access to ask for");
    expect(lvl.value).toBe("view");
    fireEvent.change(lvl, { target: { value: "comment" } });
    fireEvent.change(screen.getByLabelText(/^Note for the page's owners/), { target: { value: "  For the design review  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("Asked. The page's owners will see your request.")).toBeTruthy();
    expect(share.writes.map(({ call, body }) => ({ call, body }))).toEqual([{ call: `POST /pages/${p.id}/access-requests`, body: { level: "comment", message: "For the design review" } }]);
    expect(done).toHaveBeenCalledOnce();
  });
});

describe("RequestAccess: withdrawing", () => {
  it("takes back the pending request after asking, and the form is there to ask again", async () => {
    HTMLDialogElement.prototype.showModal ??= showModal;
    HTMLDialogElement.prototype.close ??= closeDialog;
    s.addSpace("ENG", "Engineering", null);
    const p = s.addPage("ENG", "Secret");
    render(<RequestAccess pageId={p.id} />);
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText("Asked. The page's owners will see your request.");
    expect(share.requests.filter((r) => r.status === "pending")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Withdraw request" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Withdraw your request?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Withdraw request" }));
    expect(await screen.findByText("Request withdrawn.")).toBeTruthy();
    expect(share.writes.map(({ call }) => call)).toEqual([`POST /pages/${p.id}/access-requests`, `DELETE /pages/${p.id}/access-requests`]);
    expect(share.requests).toEqual([]);
    expect(screen.getByRole("button", { name: "Send request" })).toBeTruthy();
  });
});

describe("RequestAccess: a refusal", () => {
  it("keeps the level and the note, puts a refused note's reason under it, and checks its length first", async () => {
    s.addSpace("ENG", "Engineering", null);
    const p = s.addPage("ENG", "Secret");
    s.failNext = { match: /^POST \/pages\/.*\/access-requests$/, error: new ConnectError({ status: 400, code: "bad_request", message: "message is at most 1000 characters", hint: "" }) };
    const view = render(<RequestAccess pageId={p.id} />);
    fireEvent.change(select("Access to ask for"), { target: { value: "edit" } });
    const note = screen.getByLabelText(/^Note for the page's owners/) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "For the design review" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(note.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(note.getAttribute("aria-describedby")!)?.textContent).toBe("Message is at most 1000 characters.");
    expect(note.value).toBe("For the design review");
    expect(select("Access to ask for").value).toBe("edit");
    view.unmount();
    render(<RequestAccess pageId={p.id} />);
    const again = screen.getByLabelText(/^Note for the page's owners/) as HTMLTextAreaElement;
    expect(again.value).toBe("For the design review");
    expect(select("Access to ask for").value).toBe("edit");
    fireEvent.change(again, { target: { value: "x".repeat(1001) } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(again.getAttribute("aria-invalid")).toBe("true"));
    expect(s.calls.filter((c) => c.endsWith("/access-requests"))).toHaveLength(1);
  });
});

describe("ShareDialog: your personal space", () => {
  const SAID = "Only you can see your personal space. Move a page to a team space to share it.";
  const GRACE = { principal: "person:grace@example.com", kind: "person", value: "grace@example.com", label: "Grace Hopper" } as const;

  it("a page there: only you can see it, nobody to add or restrict, and the server's refusal says the same", async () => {
    s.addSpace("~ada", "Ada Lovelace", "admin");
    const p = s.addPage("~ada", "Scratch notes");
    openPage(p.id);
    expect(screen.getByText(SAID)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy short link" })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Add people/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restrict this page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask for edit access" })).toBeNull();
    expect(s.calls.filter((c) => c.includes("/access"))).toEqual([]);
    // Anyone but you is refused there (409), in our words whatever the server's hint.
    const e = await setPageAccess({ id: p.id, space_key: "~ada" }, { restricted: true, grants: [grantOf(GRACE, "view")] }).catch((x: unknown) => x);
    expect((e as ConnectError).code).toBe("docs_personal_space_private");
    expect(refusal(e)).toEqual(PERSONAL_ONLY);
    expect(`${refusal(e).title} ${refusal(e).hint}`).toBe(SAID);
    expect(share.pageAcl.has(p.id)).toBe(false);
  });

  it("the space itself: the same sentence and its link; adding someone to its list is refused", async () => {
    const sp = s.addSpace("~ada", "Ada Lovelace", "admin");
    render(<ShareDialog target={{ kind: "space", space: sp }} onClose={onClose} />);
    expect(screen.getByRole("heading", { name: "Share Ada Lovelace" })).toBeTruthy();
    expect(screen.getByText(SAID)).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Add people/ })).toBeNull();
    expect(screen.queryByLabelText(/^Access for/)).toBeNull();
    const e = await setSpaceAccess("~ada", [grantOf({ principal: ADA, kind: "person", value: "ada@example.com", label: "Ada Lovelace" }, "admin"), grantOf(GRACE, "edit")]).catch((x: unknown) => x);
    expect(refusal(e)).toEqual(PERSONAL_ONLY);
    expect(refusal(new ConnectError({ status: 409, code: "docs_access_stale", message: "changed", hint: "" })).title).toBe("Someone changed access while you had this open.");
  });
});

describe("ShareDialog: a space", () => {
  it("keeps at least one admin, with the server's hint, and adds a second admin from the picker", async () => {
    const sp = s.addSpace("ENG", "Engineering", "admin");
    render(<ShareDialog target={{ kind: "space", space: sp }} onClose={onClose} />);
    expect(screen.getByRole("heading", { name: "Share Engineering" })).toBeTruthy();
    const mine = await findSelect("Access for Ada Lovelace");
    fireEvent.change(mine, { target: { value: "edit" } });
    expect(await screen.findByText("Keep at least one admin on the space.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("A space needs at least one admin.");
    expect(select("Access for Ada Lovelace").value).toBe("admin");
    expect(share.writes).toHaveLength(0);

    fireEvent.change(screen.getByRole("combobox", { name: /Add people/ }), { target: { value: "grace" } });
    fireEvent.click(await screen.findByRole("option", { name: /Grace Hopper/ }));
    fireEvent.change(select("Level for who you add"), { target: { value: "admin" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect((await findSelect("Access for Grace Hopper")).value).toBe("admin");
    expect(share.writes).toHaveLength(1);
    expect(share.writes[0]!.body.grants).toContainEqual({ principal: "person:grace@example.com", level: "admin" });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
