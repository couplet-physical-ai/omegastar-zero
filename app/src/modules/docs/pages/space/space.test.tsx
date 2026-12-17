// @vitest-environment jsdom
// A doc space against the in-memory server: header and access words, the home page read-only (no visit recorded),
// top-level pages, New page, settings (rename, archive, delete) for admins only, and a missing space in words.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocsServer, type FakeMeta } from "../../data/fake";
import { setDocsTransport } from "../../data/store";
import type * as T from "../../data/types";
import { installViewRoutes } from "../home/fakeViews";
import { viewProps } from "../home/viewTesting";
import DocsSpacePage from "./DocsSpacePage";
import { unmarkedFields } from "../../../../ui/form/testing";

let s: FakeDocsServer;
let eng: T.DocSpace;
let home: FakeMeta;

// happy-dom has no modal dialogs; the shared danger dialog opens with showModal.
function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= showModal;
  HTMLDialogElement.prototype.close ??= closeDialog;
  sessionStorage.clear();
  s = new FakeDocsServer();
  installViewRoutes(s);
  eng = s.addSpace("ENG", "Engineering");
  eng.description = "How we build the P3";
  eng.icon = "⚙️";
  home = s.addPage("ENG", "Overview");
  eng.home_page_id = home.id;
  s.pages.get(home.id)!.content = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2, blockId: "hwelcome" }, content: [{ type: "text", text: "Welcome to Engineering" }] },
      { type: "paragraph", attrs: { blockId: "pstart" }, content: [{ type: "text", text: "Start with the P3 spec." }] },
    ],
  };
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

describe("Doc space", () => {
  it("shows the space, its home page read-only and its top-level pages", async () => {
    const spec = s.addPage("ENG", "P3 spec");
    s.addPage("ENG", "Receiver", spec.id);
    s.addPage("ENG", "Runbooks");
    const props = viewProps("docs.space", { ds: "ENG" });
    render(<DocsSpacePage {...props} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Engineering" })).toBeTruthy();
    expect(screen.getByText("How we build the P3")).toBeTruthy();
    expect(screen.getByText("You're an admin")).toBeTruthy();
    await waitFor(() => expect(props.setTitle).toHaveBeenCalledWith("Engineering"));

    const homeDoc = screen.getByRole("region", { name: "Home page" });
    await waitFor(() => expect(within(homeDoc).getByText("Welcome to Engineering")).toBeTruthy());
    expect(within(homeDoc).getByText("Start with the P3 spec.")).toBeTruthy();
    expect(s.calls).toContain(`GET /pages/${home.id}?visit=false`);
    expect(s.visits).toHaveLength(0);

    const pages = screen.getByRole("region", { name: /^Pages/ });
    await waitFor(() => expect(within(pages).getAllByRole("link").map((a) => a.textContent)).toEqual(["P3 spec1", "Runbooks"]));
    expect(within(pages).getByLabelText("1 page inside")).toBeTruthy();

    fireEvent.click(within(homeDoc).getByRole("link", { name: /Open page/ }));
    expect(props.open).toHaveBeenCalledWith({ kind: "docs.page", params: { ds: "ENG", pg: home.id } });
  });

  it("New page creates an empty top-level page and opens it", async () => {
    const props = viewProps("docs.space", { ds: "ENG" });
    render(<DocsSpacePage {...props} />);
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: "New page" })));
    await waitFor(() => expect(props.open).toHaveBeenCalled());
    const ref = vi.mocked(props.open).mock.calls[0]![0] as { kind: string; params: { ds: string; pg: string } };
    expect(ref.kind).toBe("docs.page");
    expect(ref.params.ds).toBe("ENG");
    const made = s.pages.get(ref.params.pg)!;
    expect(made.meta).toMatchObject({ parent_id: null, title: "" });
    expect(s.calls).toContain("POST /pages");
  });

  it("New page stored without its audit entry (docs_write_unaudited): read back by its id and opened, one page, no 'Try again'", async () => {
    const props = viewProps("docs.space", { ds: "ENG" });
    render(<DocsSpacePage {...props} />);
    const before = s.pages.size;
    s.unauditedNext = /^POST \/pages$/;
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: "New page" })));
    await waitFor(() => expect(props.open).toHaveBeenCalledTimes(1));
    const ref = vi.mocked(props.open).mock.calls[0]![0] as { kind: string; params: { ds: string; pg: string } };
    expect(s.pages.has(ref.params.pg)).toBe(true);
    expect([s.pages.size - before, s.calls.filter((c) => c === "POST /pages").length]).toEqual([1, 1]);
    expect(document.body.textContent).not.toMatch(/Try again|wasn't created/);
  });

  it("readers get no New page and no settings; Share is there for everyone", async () => {
    eng.my_level = "view";
    render(<DocsSpacePage {...viewProps("docs.space", { ds: "ENG" })} />);
    expect(await screen.findByText("You can read")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New page" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Space settings/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Share/ })).toBeTruthy();
  });

  it("admins rename, archive (after asking) and delete (typing the key)", async () => {
    const props = viewProps("docs.space", { ds: "ENG" });
    render(<DocsSpacePage {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: /Space settings/ }));
    let dialog = screen.getByRole("dialog", { name: "Space settings" });
    expect(unmarkedFields(dialog)).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "Engineering & Test" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Save" })));
    expect(await screen.findByRole("heading", { level: 1, name: "Engineering & Test" })).toBeTruthy();
    expect(s.spaces.get("ENG")!.name).toBe("Engineering & Test");

    fireEvent.click(screen.getByRole("button", { name: /Space settings/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Space settings" })).getByRole("button", { name: "Archive space" }));
    const ask = screen.getByRole("alertdialog", { name: /Archive Engineering & Test/ });
    await act(async () => fireEvent.click(within(ask).getByRole("button", { name: "Archive" })));
    await waitFor(() => expect(s.spaces.get("ENG")!.archived_at).toBeTruthy());
    expect(await screen.findByText("Archived")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Space settings/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Space settings" })).getByRole("button", { name: "Delete space" }));
    dialog = screen.getByRole("alertdialog", { name: /Delete Engineering & Test/ });
    expect(unmarkedFields(dialog)).toEqual([]);
    const del = within(dialog).getByRole("button", { name: "Delete space" }) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/^Type ENG to confirm/), { target: { value: "ENG" } });
    await act(async () => fireEvent.click(del));
    await waitFor(() => expect(props.open).toHaveBeenCalledWith({ kind: "docs.home" }));
    expect(s.spaces.has("ENG")).toBe(false);
    expect(s.calls).toContain("DELETE /spaces/ENG?confirm=ENG");
  });

  it("a space you can't see says so in words", async () => {
    render(<DocsSpacePage {...viewProps("docs.space", { ds: "NOPE" })} />);
    expect(await screen.findByText("This space isn't available to you")).toBeTruthy();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
