// @vitest-environment jsdom
// The trash against the in-memory server: what was deleted, by whom and what went with it; Restore (then Open);
// Delete forever for admins after asking; the space filter in the tab; an empty trash in words.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageProps } from "../../host/omega";
import { ConnectError } from "../../host/connect";
import { FakeDocsServer, type FakeMeta } from "../../data/fake";
import { docs, setDocsTransport } from "../../data/store";
import { installViewRoutes, type ViewState } from "../home/fakeViews";
import { viewProps } from "../home/viewTesting";
import DocsTrashPage from "./DocsTrashPage";

let s: FakeDocsServer;
let v: ViewState;
let old: FakeMeta;

beforeEach(async () => {
  s = new FakeDocsServer();
  v = installViewRoutes(s);
  s.addSpace("ENG", "Engineering");
  s.addSpace("OPS", "Operations");
  setDocsTransport(s);
  old = s.addPage("ENG", "Old receiver notes");
  s.addPage("ENG", "Sketches", old.id);
  s.addPage("ENG", "Keep me");
  const ops = s.addPage("OPS", "Old checklist");
  await docs().trashPage(old.id);
  await docs().trashPage(ops.id);
  v.deletedBy.set(old.id, { id: "0190a000-0000-7000-8000-0000000000b2", email: "grace@example.com", name: "Grace Hopper" });
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

function mount(params?: Record<string, string>) {
  let props: PageProps = viewProps("docs.trash", params);
  const setParams = vi.fn((patch: Record<string, string | undefined>) => {
    const next = Object.fromEntries(Object.entries({ ...props.tab.page.params, ...patch }).filter(([, x]) => x)) as Record<string, string>;
    props = { ...props, tab: { ...props.tab, page: { ...props.tab.page, params: next } } };
    r.rerender(<DocsTrashPage {...props} />);
  });
  props.setParams = setParams;
  const r = render(<DocsTrashPage {...props} />);
  return { props, setParams };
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

const list = () => screen.getByRole("list", { name: "Pages in the trash" });

describe("Docs trash", () => {
  it("lists a space's trash with who deleted it and what went with it; restore offers Open", async () => {
    const { props } = mount({ ds: "ENG" });
    await waitFor(() => expect(within(list()).getAllByRole("listitem")).toHaveLength(1));
    const row = within(list()).getByRole("listitem");
    expect(row.textContent).toMatch(/Old receiver notes/);
    expect(row.textContent).toMatch(/by Grace Hopper/);
    expect(row.textContent).toMatch(/1 page under it/);

    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Restore Old receiver notes" })));
    const note = await waitFor(() => screen.getByText(/is restored/).closest<HTMLElement>(".dv-done")!);
    expect(note.textContent).toMatch(/“Old receiver notes” is restored/);
    expect(note.textContent).not.toMatch(/Access kept/);
    expect(within(note).queryByRole("button", { name: "Share" })).toBeNull();
    expect(s.pages.get(old.id)!.meta.deleted_at).toBeNull();
    fireEvent.click(within(note).getByRole("link", { name: "Open" }));
    expect(props.open).toHaveBeenCalledWith({ kind: "docs.page", params: { ds: "ENG", pg: old.id } });
    expect(await screen.findByText("Nothing in the trash.")).toBeTruthy();
  });

  it("admins delete forever after confirming; the space filter is a tab param", async () => {
    const { setParams } = mount({ ds: "ENG" });
    const row = await waitFor(() => within(list()).getByRole("listitem"));
    fireEvent.click(within(row).getByRole("button", { name: "Delete forever: Old receiver notes" }));
    const ask = screen.getByRole("alertdialog", { name: /Delete “Old receiver notes” forever/ });
    expect(ask.textContent).toMatch(/the 1 page under it can't be brought back/);
    await act(async () => fireEvent.click(within(ask).getByRole("button", { name: "Delete forever" })));
    await waitFor(() => expect(s.pages.has(old.id)).toBe(false));
    expect(s.calls).toContain(`DELETE /pages/${old.id}/forever`);

    fireEvent.change(screen.getByRole("combobox", { name: "Space" }), { target: { value: "OPS" } });
    expect(setParams).toHaveBeenCalledWith({ ds: "OPS" });
    await waitFor(() => expect(within(list()).getByRole("listitem").textContent).toMatch(/Old checklist/));
  });

  it("a server without the trash route (404) says so; any other failure keeps Try again (DocsProblem's missing)", async () => {
    let status = 404;
    s.on("GET", /^\/trash$/, () => {
      throw new ConnectError({ status, code: status === 404 ? "not_found" : "internal", message: "no route for /api/v1/docs/trash" });
    });
    mount({ ds: "ENG" });
    expect(await screen.findByText("The trash isn't available here yet")).toBeTruthy();
    expect(screen.queryByText(/isn't available to you/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    cleanup();
    status = 500;
    mount({ ds: "ENG" });
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("people without admin can restore but not delete forever", async () => {
    s.spaces.get("ENG")!.my_level = "edit";
    mount({ ds: "ENG" });
    const row = await waitFor(() => within(list()).getByRole("listitem"));
    expect(within(row).getByRole("button", { name: /Restore/ })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: /forever/ })).toBeNull();
  });

  it("a restore that kept the page's access says so, and Share opens its dialog", async () => {
    pinForNonAdmins(s);
    // The dialog's code is loaded on demand: have it in already, so a busy machine doesn't time the test out.
    await import("../../shell/share/ShareDialog");
    s.spaces.get("ENG")!.my_level = "edit";
    mount({ ds: "ENG" });
    const row = await waitFor(() => within(list()).getByRole("listitem"));
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Restore Old receiver notes" })));
    const note = await waitFor(() => screen.getByText(/is restored/).closest<HTMLElement>(".dv-done")!);
    expect(note.textContent).toMatch(/is restored\. Access kept as it was\./);
    fireEvent.click(within(note).getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("dialog", { name: /Share Old receiver notes/ }, { timeout: 4000 })).toBeTruthy();
  });

  it("defaults to the first space, your personal one, and says when the trash is empty", async () => {
    s.addSpace("AAA", "Admin docs");
    mount();
    await waitFor(() => expect((screen.getByRole("combobox", { name: "Space" }) as HTMLSelectElement).value).toBe("~ada"));
    expect(await screen.findByText("Nothing in the trash.")).toBeTruthy();
    expect(screen.getByRole("option", { name: "Your personal space" })).toBeTruthy();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
