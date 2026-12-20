// @vitest-environment jsdom
// Docs home against the in-memory server: recent, starred and edited lists, the spaces directory (yours first, filter,
// star), first run, and creating a space (derived key, a taken key, then the new space opens).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeDocsServer } from "../../data/fake";
import { docs, setDocsTransport } from "../../data/store";
import DocsHomePage from "./DocsHomePage";
import { installViewRoutes, type ViewState } from "./fakeViews";
import { viewProps } from "./viewTesting";

let s: FakeDocsServer;
let v: ViewState;

beforeEach(() => {
  s = new FakeDocsServer();
  v = installViewRoutes(s);
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

const section = (name: string) => screen.getByRole("region", { name: new RegExp(`^${name}`) });

describe("Docs home", () => {
  it("lists recent, starred and edited pages, then your personal space and the team spaces, nobody else's", async () => {
    const eng = s.addSpace("ENG", "Engineering");
    eng.description = "How we build the P3";
    s.addSpace("OPS", "Operations").icon = "🛠";
    s.addSpace("~grace", "Grace Hopper");
    s.addSpace("~ada", "Ada Lovelace");
    const spec = s.addPage("ENG", "P3 spec");
    const runbook = s.addPage("OPS", "Field runbook");
    await docs().page(runbook.id);
    await docs().page(spec.id);
    s.stars.add(runbook.id);
    v.edited.add(spec.id);
    const props = viewProps("docs.home");
    render(<DocsHomePage {...props} />);

    const recent = await waitFor(() => {
      const r = section("Recent");
      expect(within(r).getAllByRole("link")).toHaveLength(2);
      return r;
    });
    expect(within(recent).getAllByRole("link").map((a) => a.textContent)).toEqual([expect.stringMatching(/^P3 spec.*Engineering/), expect.stringMatching(/^Field runbook.*Operations/)]);
    await waitFor(() => expect(within(section("Starred")).getByRole("link").textContent).toMatch(/Field runbook/));
    await waitFor(() => expect(within(section("Edited by you")).getByRole("link").textContent).toMatch(/P3 spec/));
    expect(props.setTitle).toHaveBeenCalledWith("Docs");

    const spaces = section("Spaces");
    await waitFor(() => expect(within(spaces).getAllByRole("listitem")).toHaveLength(3));
    const names = within(spaces).getAllByRole("listitem").map((li) => li.querySelector(".dv-space-name")!.textContent);
    expect(names).toEqual(["Your personal space~ada", "EngineeringENG", "OperationsOPS"]);
    expect(within(spaces).queryByText("Personal spaces")).toBeNull();
    expect(within(spaces).queryByText(/Grace Hopper/)).toBeNull();
    expect(within(spaces).getByText("Only you can see it.")).toBeTruthy();
    expect(within(spaces).getByRole("link", { name: /Your personal space/ }).getAttribute("href")).toMatch(/docs\/spaces\/~ada$/);
    expect(within(spaces).getByText("How we build the P3")).toBeTruthy();

    // A plain click opens in place; the href is the web address (⌘-click opens a browser tab).
    const link = within(recent).getAllByRole("link")[0];
    expect(link!.getAttribute("href")).toMatch(new RegExp(`docs/pages/${spec.id}\\?ds=ENG$`));
    fireEvent.click(link!);
    expect(props.open).toHaveBeenCalledWith({ kind: "docs.page", params: { ds: "ENG", pg: spec.id } });

    fireEvent.click(within(spaces).getByRole("button", { name: "Star Engineering" }));
    expect(within(spaces).getByRole("button", { name: "Unstar Engineering" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(s.calls).toContain("PUT /spaces/ENG/star"));
  });

  it("an agent (no personal space) gets the team spaces only", async () => {
    s.personalOnMe = false;
    s.addSpace("ENG", "Engineering");
    s.addSpace("~grace", "Grace Hopper");
    render(<DocsHomePage {...viewProps("docs.home")} />);
    await waitFor(() => expect(within(section("Spaces")).getAllByRole("listitem").map((li) => li.querySelector(".dv-space-name > span")!.textContent)).toEqual(["Engineering"]));
    await waitFor(() => expect(s.calls).toContain("GET /me"));
    expect(screen.queryByText("Your personal space")).toBeNull();
    expect(s.spaces.has("~ada")).toBe(false);
  });

  it("filters the directory once there are more than eight spaces", async () => {
    for (let i = 0; i < 9; i++) s.addSpace(`S${i}X`, `Space ${i}`);
    s.addSpace("QA", "Quality");
    render(<DocsHomePage {...viewProps("docs.home")} />);
    const filter = await screen.findByRole("searchbox", { name: "Filter spaces" });
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const shown = () => within(section("Spaces")).getAllByRole("listitem").map((li) => li.querySelector(".dv-space-name > span")!.textContent);
    await waitFor(() => expect(shown()[0]).toBe("Your personal space"));
    fireEvent.change(filter, { target: { value: "qual" } });
    expect(shown()).toEqual(["Quality"]);
    fireEvent.change(filter, { target: { value: "personal" } });
    expect(shown()).toEqual(["Your personal space"]);
    fireEvent.change(filter, { target: { value: "zzz" } });
    expect(screen.getByText("No space matches “zzz”.")).toBeTruthy();
  });

  it("first run says what Docs is and offers the spaces and Create a space", async () => {
    s.addSpace("ENG", "Engineering");
    render(<DocsHomePage {...viewProps("docs.home")} />);
    expect(await screen.findByRole("region", { name: "Welcome to Docs" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Recent/ })).toBeNull();
    await waitFor(() => expect(within(section("Spaces")).getByText("Engineering")).toBeTruthy());
    expect(screen.getAllByRole("button", { name: /Create a space/ })).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Welcome to Docs" }).textContent).toContain("with Create a space above");
  });

  it("creates a space with a derived key, says when a key is taken, then opens it", async () => {
    s.addSpace("FO", "Front office");
    const props = viewProps("docs.home");
    render(<DocsHomePage {...props} />);
    fireEvent.click(screen.getAllByRole("button", { name: /Create a space/ })[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Create a space" });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "Field Operations" } });
    const key = within(dialog).getByLabelText(/^Key/) as HTMLInputElement;
    // FO is taken (Front office): the suggestion steps around it, and typing it back says so.
    expect(key.value).toBe("FO2");
    fireEvent.change(key, { target: { value: "fo" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create space" }));
    await waitFor(() => expect(within(dialog).getByText(/Another space already uses FO/)).toBeTruthy());
    expect(props.open).not.toHaveBeenCalled();

    fireEvent.change(key, { target: { value: "fieldops!" } });
    expect(key.value).toBe("FIELDOPS");
    fireEvent.change(within(dialog).getByLabelText(/^What it's for/), { target: { value: "Install and service" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create space" })));
    await waitFor(() => expect(props.open).toHaveBeenCalledWith({ kind: "docs.space", params: { ds: "FIELDOPS" } }));
    expect(s.spaces.get("FIELDOPS")).toMatchObject({ name: "Field Operations", description: "Install and service" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
