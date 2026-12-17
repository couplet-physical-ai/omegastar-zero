// @vitest-environment jsdom
// Templates against the in-memory server: the gallery by category (every space's + this space's), a preview of the
// content, Use template (space, parent, title → POST /templates/{id}/use, then the page opens), admin create/delete.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocsServer, type FakeMeta } from "../../data/fake";
import { setDocsTransport } from "../../data/store";
import { addTemplate, installViewRoutes, type ViewState } from "../home/fakeViews";
import { viewProps } from "../home/viewTesting";
import DocsTemplatesPage, { byCategory } from "./DocsTemplatesPage";
import { unmarkedFields } from "../../../../ui/form/testing";

let s: FakeDocsServer;
let v: ViewState;
let specs: FakeMeta;

beforeEach(() => {
  sessionStorage.clear();
  s = new FakeDocsServer();
  v = installViewRoutes(s);
  s.addSpace("ENG", "Engineering");
  s.addSpace("OPS", "Operations").my_level = "view";
  specs = s.addPage("ENG", "Specs");
  addTemplate(s, "Meeting notes", { icon: "🗒", category: "Meetings", description: "Agenda, notes, action items." });
  addTemplate(s, "Decision record", { category: "Decisions" });
  addTemplate(s, "How-to");
  addTemplate(s, "Receiver test plan", { space: s.spaceRef("ENG"), category: "Decisions" });
  addTemplate(s, "Shift handover", { space: s.spaceRef("OPS") });
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

const groups = () => screen.getAllByRole("region").map((r) => [r.querySelector("h2")!.textContent, [...r.querySelectorAll<HTMLElement>(".dv-tpl-open")].map((b) => b.querySelector(".dv-tpl-name")!.textContent)]);

describe("Docs templates", () => {
  it("shows every space's templates and this space's own, by category", async () => {
    render(<DocsTemplatesPage {...viewProps("docs.templates", { ds: "ENG" })} />);
    await waitFor(() => expect(screen.getAllByRole("region")).toHaveLength(3));
    expect(groups()).toEqual([
      ["Meetings", ["Meeting notes"]],
      ["Decisions", ["Decision record", "Receiver test plan · Engineering"]],
      ["General", ["How-to"]],
    ]);
  });

  it("previews a template, then uses it inside a parent page and opens the new page", async () => {
    const props = viewProps("docs.templates", { ds: "ENG" });
    render(<DocsTemplatesPage {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Meeting notes/ }));
    const panel = screen.getByRole("dialog", { name: "Meeting notes" });
    await waitFor(() => expect(within(panel).getByText("Agenda, notes, action items.", { selector: ".dv-preview *" })).toBeTruthy());
    fireEvent.click(within(panel).getByRole("button", { name: "Use template" }));

    const dialog = screen.getByRole("dialog", { name: "New page from “Meeting notes”" });
    expect(unmarkedFields(dialog)).toEqual([]);
    const space = within(dialog).getByRole("combobox", { name: "Space" }) as HTMLSelectElement;
    expect([space.labels[0]?.textContent, space.getAttribute("aria-required")]).toEqual(["SpaceRequired", "true"]);
    expect((within(dialog).getByRole("combobox", { name: "Inside" }) as HTMLInputElement).labels?.[0]?.textContent).toBe("InsideOptional");
    expect(space.value).toBe("ENG");
    // Pages go where you can edit: your personal space (made by /me), then the team spaces.
    await waitFor(() => expect([...within(dialog).getAllByRole("option")].map((o) => o.textContent)).toEqual(["Your personal space", "Engineering"]));
    fireEvent.change(within(dialog).getByLabelText(/^Title/), { target: { value: "Weekly sync, Nov 13" } });
    const inside = within(dialog).getByRole("combobox", { name: "Inside" });
    fireEvent.focus(inside);
    fireEvent.change(inside, { target: { value: "spe" } });
    fireEvent.mouseDown(await within(dialog).findByRole("option", { name: "Specs" }));
    expect((inside as HTMLInputElement).value).toBe("Specs");

    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create page" })));
    await waitFor(() => expect(props.open).toHaveBeenCalled());
    const ref = vi.mocked(props.open).mock.calls[0]![0] as { kind: string; params: { ds: string; pg: string } };
    expect(ref).toMatchObject({ kind: "docs.page", params: { ds: "ENG" } });
    expect(s.pages.get(ref.params.pg)!.meta).toMatchObject({ title: "Weekly sync, Nov 13", parent_id: specs.id, space_key: "ENG" });
    expect(s.calls.filter((c) => /^POST \/templates\/.+\/use$/.test(c))).toHaveLength(1);
  });

  it("a template's page stored without its audit entry (docs_write_unaudited): said made, nothing left to send again", async () => {
    const props = viewProps("docs.templates", { ds: "ENG" });
    render(<DocsTemplatesPage {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Meeting notes/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Meeting notes" })).getByRole("button", { name: "Use template" }));
    let dialog = screen.getByRole("dialog", { name: "New page from “Meeting notes”" });
    fireEvent.change(within(dialog).getByLabelText(/^Title/), { target: { value: "Audit-less sync" } });
    s.unauditedNext = /^POST \/templates\/.+\/use$/;
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create page" })));
    await screen.findByText("The page was made. It's in the space's page tree.");
    dialog = screen.getByRole("dialog", { name: "New page from “Meeting notes”" });
    expect(within(dialog).queryByRole("button", { name: /Create page|Try again|Retry/ })).toBeNull();
    expect(within(dialog).queryByLabelText(/^Title/)).toBeNull();
    expect(dialog.textContent).not.toMatch(/Try again/);
    expect(s.calls.filter((c) => /^POST \/templates\/.+\/use$/.test(c))).toHaveLength(1);
    expect([...s.pages.values()].filter((p) => p.meta.title === "Audit-less sync")).toHaveLength(1);
    expect(props.open).not.toHaveBeenCalled();
  });

  it("a space admin creates a template for their space and deletes it; readers can't", async () => {
    render(<DocsTemplatesPage {...viewProps("docs.templates", { ds: "ENG" })} />);
    fireEvent.click(await screen.findByRole("button", { name: /Create template/ }));
    const dialog = screen.getByRole("dialog", { name: "Create a template" });
    expect(unmarkedFields(dialog)).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "Test report" } });
    fireEvent.change(within(dialog).getByLabelText(/^Category/), { target: { value: "Testing" } });
    fireEvent.change(within(dialog).getByLabelText(/^Body/), { target: { value: "## Result\nPass or fail" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create template" })));
    const made = s.templates.find((t) => t.name === "Test report")!;
    expect(made).toMatchObject({ category: "Testing", space: { key: "ENG" } });

    const panel = await screen.findByRole("dialog", { name: "Test report" });
    await waitFor(() => expect(within(panel).getByText("Pass or fail")).toBeTruthy());
    fireEvent.click(within(panel).getByRole("button", { name: /Delete template/ }));
    await act(async () => fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete template" })));
    await waitFor(() => expect(s.templates.some((t) => t.name === "Test report")).toBe(false));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Test report/ })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /^How-to/ }));
    expect(within(screen.getByRole("dialog", { name: "How-to" })).queryByRole("button", { name: /Delete template/ })).toBeNull();
    expect(v.superAdmin).toBe(false);
  });

  it("people who admin nothing get no Create template", async () => {
    // A person admins their personal space; an agent (no personal space) may admin nothing.
    s.personalOnMe = false;
    s.spaces.get("ENG")!.my_level = "edit";
    render(<DocsTemplatesPage {...viewProps("docs.templates", { ds: "ENG" })} />);
    await screen.findByRole("button", { name: /^How-to/ });
    expect(screen.queryByRole("button", { name: /Create template/ })).toBeNull();
  });

  it("groups by category with General last", () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const t = (name: string, category: string) => ({ id: name, space: null, slug: null, name, description: "", icon: null, category, created_by: null, updated_at: "" });
    expect(byCategory([t("b", "General"), t("z", "Ops"), t("a", "Ops"), t("c", "")]).map(([c, ts]) => [c, ts.map((x) => x.name)])).toEqual([["Ops", ["a", "z"]], ["General", ["b", "c"]]]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
