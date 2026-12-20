// @vitest-environment jsdom
// The page's action row and its dialogs against the fake server: what each access level sees in "More actions",
// width changes, export downloads, trash, the icon picker, and moving and copying a page.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocsServer } from "../../../data/fake";
import { ConnectError } from "../../../host/connect";
import { usePage } from "../../../data/hooks";
import { paths } from "../../../data/client";
import { cache, docs, setDocsTransport } from "../../../data/store";
import type { Page } from "../../../data/types";
import { docsRef } from "../../../shell/nav";
import { installPageRoutes } from "../rail/fakePage";
import { installViewRoutes } from "../../home/fakeViews";
import type { RailTab } from "../rail/railState";
import { PageHeader, roomWord, type RoomWord } from "../PageHeader";
import type { LiveState } from "../../../data/live";
import type { Level } from "../../../data/types";
import { consequence, MoveCopyDialog } from "./MoveCopyDialog";
import { PermissionsProvider } from "../../../../../ui";
import { unmarkedFields } from "../../../../../ui/form/testing";
import { installSpacesRoutes } from "../../../shell/sidebar/fakeSpaces";
import { exportFileName, isCutExport } from "./exportPage";
import { PageActions } from "./PageActions";

let s: FakeDocsServer;

function Row({ id, open = () => {}, onFind }: { id: string; open?(ref: unknown): void; onFind?(): void }) {
  const page = usePage(id).data;
  const [rail, setRail] = useState<RailTab | null>(null);
  if (!page) return null;
  return (
    <div className={`dx-page w-${page.width}`} data-testid="page" data-rail={rail ?? ""}>
      <div className="dx-page-main">
        <PageActions page={page} me={s.me} rail={rail} setRail={setRail} onShare={() => {}} open={open} onFind={onFind} />
      </div>
    </div>
  );
}

const more = () => fireEvent.click(screen.getByRole("button", { name: "More actions" }));
const item = (name: RegExp) => screen.getByRole("menuitem", { name });

beforeEach(() => {
  sessionStorage.clear();
  s = new FakeDocsServer();
  setDocsTransport(s);
  installPageRoutes(s);
});

afterEach(() => {
  cleanup();
  setDocsTransport(null);
  vi.restoreAllMocks();
});

describe("More actions", () => {
  it("shows view access only what it allows", async () => {
    s.addSpace("ENG", "Engineering", "view");
    const p = s.addPage("ENG", "Runbook");
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    for (const name of [/^Copy link/, /^Copy short link/, /^Watch/, /^Copy…/, /^Export/, /^Page history/, /^Page info/]) expect(item(name)).toBeTruthy();
    for (const name of [/^Move…/, /^Move to trash/, /^Page width/, /^Mark as verified/]) expect(screen.queryByRole("menuitem", { name })).toBeNull();
  });

  it("Save as template…: only with edit here and a place to put it; says first when the page's text would reach more people", async () => {
    installViewRoutes(s);
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Incident review");
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Save as template…/ }));
    const dialog = await screen.findByRole("dialog", { name: "Save as template" });
    expect((within(dialog).getByLabelText(/^Name/) as HTMLInputElement).value).toBe("Incident review");
    await waitFor(() => expect(s.calls).toContain("POST /templates"));
    expect(within(dialog).queryByText(/becomes readable by/)).toBeNull();
    s.pages.get(p.id)!.meta.restricted = true;
    cleanup();
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Save as template…/ }));
    const again = await screen.findByRole("dialog", { name: "Save as template" });
    expect((await within(again).findByText(/becomes readable by/)).textContent).toBe("This page's text becomes readable by everyone who can see Engineering, including people the page doesn't show it to.");
    fireEvent.click(within(again).getByRole("button", { name: "Publish anyway" }));
    await waitFor(() => expect(s.templates.map((t) => t.name)).toEqual(["Incident review"]));
    expect(await screen.findByText("Saved as a template")).toBeTruthy();
    document.querySelectorAll(".link-toast").forEach((t) => t.remove());
  });

  it("Save as template… of a page you can edit but don't admin: a wider template can't be published, and it says why", async () => {
    installViewRoutes(s);
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Pay bands", null, { my_level: "edit" });
    s.pages.get(p.id)!.meta.restricted = true;
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Save as template…/ }));
    const dialog = await screen.findByRole("dialog", { name: "Save as template" });
    expect((await within(dialog).findByText(/^A template here would make/)).textContent).toBe(
      "A template here would make this page's text readable by everyone who can see Engineering, including people the page doesn't show it to, so it can't be saved there. Pick a space whose readers can already see the page, or ask an admin of the page.",
    );
    expect(within(dialog).queryByRole("button", { name: "Create template" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Publish anyway" })).toBeNull();
  });

  it("a refused rename keeps the typed title with the reason under it, and keeps it over a reload", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    s.failNext = { match: /^PATCH \/pages\//, error: new ConnectError({ status: 400, code: "docs_text_too_long", message: "title is at most 500 characters", hint: "", fields: { title: "Title is at most 500 characters" } }) };
    const head = render(<PageHeader page={page} live={null} state={null} me={me} />);
    let title = screen.getByLabelText("Page title") as HTMLTextAreaElement;
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Runbook for the north field" } });
    await act(async () => fireEvent.blur(title));
    await waitFor(() => expect(title.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(title.getAttribute("aria-describedby")!)?.textContent).toBe("Title is at most 500 characters.");
    expect(title.value).toBe("Runbook for the north field");
    expect(s.stored(p.id).meta.title).toBe("Runbook");
    head.unmount();
    render(<PageHeader page={await docs().page(p.id)} live={null} state={null} me={me} />);
    title = screen.getByLabelText("Page title") as HTMLTextAreaElement;
    expect(title.value).toBe("Runbook for the north field");
    fireEvent.focus(title);
    await act(async () => fireEvent.blur(title));
    await waitFor(() => expect(s.stored(p.id).meta.title).toBe("Runbook for the north field"));
    expect(title.getAttribute("aria-invalid")).toBeNull();
  });

  it("a page over the read limits: one line under the title says so; Copy… and Save as template… are off; an export says it is the readable part", async () => {
    installViewRoutes(s);
    s.addSpace("ENG", "Engineering", "admin");
    const p = s.addPage("ENG", "Huge runbook");
    s.pages.get(p.id)!.meta.cut = true;
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    expect(page.cut).toBe(true);
    const head = render(<PageHeader page={page} live={null} state={null} me={me} />);
    expect(head.container.querySelector(".dx-cut-line")?.textContent).toMatch(/^This page is larger than Docs can read whole: it can't be copied, versioned, restored or made into a template/);
    head.unmount();
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:fake"), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    for (const name of [/^Copy…/, /^Save as template…/]) {
      // oxlint-disable-next-line eslint/no-shadow -- the inner name is the same thing, as in the Folio source
      const it = await screen.findByRole("menuitem", { name });
      expect((it as HTMLButtonElement).disabled).toBe(true);
      expect(it.textContent).toContain("Page too large");
    }
    fireEvent.click(item(/^Export/));
    fireEvent.click(item(/^Markdown/));
    expect(await screen.findByText("Exported the readable part")).toBeTruthy();
    document.querySelectorAll(".link-toast").forEach((t) => t.remove());
  });

  it("Save as template… isn't offered without a place to put one (no space admin)", async () => {
    installViewRoutes(s);
    // A person admins their personal space; an agent (no personal space) may admin nothing.
    s.personalOnMe = false;
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    await waitFor(() => expect(s.calls.some((c) => c.startsWith("GET /spaces"))).toBe(true));
    more();
    expect(item(/^Move…/)).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /^Save as template…/ })).toBeNull();
  });

  it("changes the width at once, saves it, and the page lays out again", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    expect(screen.getByTestId("page").className).toContain("w-narrow");
    more();
    fireEvent.click(item(/^Page width/));
    fireEvent.click(item(/^Wide/));
    expect(cache.peek<Page>(paths.page(p.id))?.width).toBe("wide");
    expect(screen.getByTestId("page").className).toContain("w-wide");
    await waitFor(() => expect(s.calls).toContain(`PATCH /pages/${p.id}`));
    await waitFor(() => expect(s.pages.get(p.id)!.meta.width).toBe("wide"));
  });

  it("puts the width back and says so when the server refuses", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });

    s.failNext = { match: /^PATCH /, error: new ConnectError({ status: 500, code: "server_error", message: "boom", hint: "Try again in a minute." }) };
    more();
    fireEvent.click(item(/^Page width/));
    fireEvent.click(item(/^Full width/));
    expect(screen.getByTestId("page").className).toContain("w-full");
    await waitFor(() => expect(screen.getByTestId("page").className).toContain("w-narrow"));
    expect(screen.getByRole("status").textContent).toBe("Couldn't change the width. Try again in a minute.");
  });

  it("exports Markdown as a download named after the title", async () => {
    s.addSpace("ENG", "Engineering", "view");
    const p = s.addPage("ENG", "Q3 plan: power / cooling");
    const blobs: Blob[] = [];
    const clicked: HTMLAnchorElement[] = [];
    Object.assign(URL, { createObjectURL: vi.fn((b: Blob) => (blobs.push(b), "blob:fake")), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(item(/^Export/));
    fireEvent.click(item(/^Markdown/));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(s.calls).toContain(`GET /pages/${p.id}/export?format=markdown`);
    expect(clicked[0]!.download).toBe("Q3 plan power cooling.md");
    expect(clicked[0]!.getAttribute("href")).toBe("blob:fake");
    expect(blobs[0]!.type).toBe("text/markdown;charset=utf-8");
    expect(blobs[0]!.size).toBeGreaterThan(0);
    expect(clicked[0]!.isConnected).toBe(false);
    expect(exportFileName("", "html")).toBe("Untitled.html");
    expect([isCutExport("# T\n\nText\n"), isCutExport("# T\n\n<!-- os-cut: the page continues beyond the server's read limits -->\n")]).toEqual([false, true]);
    expect(isCutExport('<div class="os-cut">The page continues beyond the server\'s read limits</div>')).toBe(true);
  });

  it("asks before the trash, names what goes with it, then opens the space", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    s.addPage("ENG", "Step 1", p.id);
    s.addPage("ENG", "Step 2", p.id);
    await cache.fetch(paths.tree("ENG"), () => docs().tree("ENG"));
    const open = vi.fn();
    render(<Row id={p.id} open={open} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(item(/^Move to trash/));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Move “Runbook” to the trash?");
    expect(dialog.textContent).toContain("The 2 pages under it go too.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to trash" }));
    expect(open).toHaveBeenCalledWith(docsRef.space("ENG"));
    await waitFor(() => expect(s.calls).toContain(`DELETE /pages/${p.id}`));
  });

  it("Find in page… opens the editor's find bar (phones have no Ctrl-F); not offered without an editor", async () => {
    s.addSpace("ENG", "Engineering", "view");
    const p = s.addPage("ENG", "Runbook");
    const onFind = vi.fn();
    const first = render(<Row id={p.id} onFind={onFind} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(item(/^Find in page…/));
    expect(onFind).toHaveBeenCalledOnce();
    first.unmount();
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    expect(screen.queryByRole("menuitem", { name: /^Find in page/ })).toBeNull();
  });

  it("opens the side panel on History and Info from the menu", async () => {
    s.addSpace("ENG", "Engineering", "view");
    const p = s.addPage("ENG", "Runbook");
    render(<Row id={p.id} />);
    await screen.findByRole("button", { name: "More actions" });
    more();
    fireEvent.click(item(/^Page history/));
    expect(screen.getByTestId("page").dataset.rail).toBe("history");
    const toggle = screen.getByRole("button", { name: "Close side panel" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(screen.getByTestId("page").dataset.rail).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    expect(screen.getByTestId("page").dataset.rail).toBe("comments");
    expect(screen.getByRole("button", { name: "Comments" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("the page's icon", () => {
  it("adds one from the grid with edit access, and view access can't", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    s.addSpace("OPS", "Operations", "view");
    const p = s.addPage("ENG", "Runbook");
    const q = s.addPage("OPS", "Read me", null, { icon: "📄" });
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const Head = ({ id }: { id: string }) => {
      const page = usePage(id).data;
      return page ? <PageHeader page={page} live={null} state={null} me={me} notice={id === q.id ? "Docs is updating. This page is read-only for a few minutes." : undefined} /> : null;
    };
    const view = render(<Head id={p.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add icon" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Choose an icon" })).getByRole("button", { name: "Rocket" }));
    expect(cache.peek<Page>(paths.page(p.id))?.icon).toBe("🚀");
    await waitFor(() => expect(s.pages.get(p.id)!.meta.icon).toBe("🚀"));
    expect(screen.getByRole("button", { name: "Change icon" }).textContent).toBe("🚀");
    view.unmount();
    render(<Head id={q.id} />);
    await screen.findByText("Read me");
    expect(screen.queryByRole("button", { name: /icon/i })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Docs is updating");
  });
});

describe("the editor's toolbar slot", () => {
  it("is drawn under the meta only when asked for, held open for edit access", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    const got: (HTMLDivElement | null)[] = [];
    const view = render(<PageHeader page={page} live={null} state={null} me={me} toolbarSlotRef={(el) => got.push(el)} />);
    const slot = view.container.querySelector(".dx-toolbar-slot")!;
    expect(got[0]).toBe(slot);
    expect(slot.previousElementSibling?.tagName).toBe("HEADER");
    expect(slot.classList.contains("is-edit")).toBe(true);
    view.rerender(<PageHeader page={page} live={null} state={null} me={me} />);
    expect(view.container.querySelector(".dx-toolbar-slot")).toBeNull();
  });
});

describe("the meta row's room word", () => {
  it("precedence: level and read-only, a shut room (4401/4403/4404), too many tabs, then Not saved, then the save word, then offline", () => {
    const base = { status: "live", synced: true, readOnly: false, unsent: true, gone: null, attempt: 0, resyncing: false } as const;
    const lost = { ...base, saving: "lost" } as const;
    const cases: [Partial<LiveState>, Level, RoomWord][] = [
      [lost, "view", "level"],
      [{ ...lost, readOnly: true }, "edit", "level"],
      [{ ...lost, status: "gone", gone: 4401 }, "edit", "gone"],
      [{ ...lost, status: "gone", gone: 4403 }, "edit", "gone"],
      [{ ...lost, status: "gone", gone: 4404 }, "edit", "gone"],
      [{ ...lost, status: "offline", busy: true }, "edit", "busy"],
      [{ ...lost, status: "offline", readOnly: true, refused: "room_too_deep" }, "edit", "notSaved"],
      [{ ...lost, status: "offline" }, "edit", "notSaved"],
      [{ ...base, saving: "behind", status: "connecting" }, "edit", "notSaved"],
      [{ ...base, saving: "pending" }, "edit", "saving"],
      [{ ...base, saving: "pending", status: "offline" }, "edit", "offline"],
    ];
    for (const [state, level, word] of cases) expect([state, roomWord({ ...base, ...state } as LiveState, level)]).toEqual([state, word]);
  });

  it("Not saved with no network says so on hover; the word stays", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    const lost = { status: "offline", synced: true, readOnly: false, unsent: true, gone: null, attempt: 2, resyncing: false, saving: "lost" } as const;
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    render(<PageHeader page={page} live={null} state={lost} me={me} />);
    const word = screen.getByRole("status");
    expect(word.textContent!.trim()).toBe("Not saved");
    expect(word.getAttribute("title")).toMatch(/^No connection; kept on this computer\./);
    online.mockRestore();
  });

  it("Not saved holds while a retry is between sockets: no Offline flash; the hover says it keeps sending", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    const lost = { status: "offline", synced: true, readOnly: false, unsent: true, gone: null, attempt: 1, resyncing: false, saving: "lost" } as const;
    render(<PageHeader page={page} live={null} state={lost} me={me} />);
    const word = screen.getByRole("status");
    expect(word.textContent!.trim()).toBe("Not saved");
    expect(word.getAttribute("title")).toMatch(/keeps sending them/);
    expect(screen.queryByText(/^Offline/)).toBeNull();
  });

  it("a 17th tab says the page is open in too many tabs, that it comes back by itself, and keeps edits", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    const busy = { status: "offline", synced: false, readOnly: false, unsent: true, gone: null, attempt: 1, resyncing: false, busy: true } as const;
    render(<PageHeader page={page} live={null} state={busy} me={me} />);
    const word = screen.getByText(/^Open in too many tabs/);
    expect(word.textContent!.trim()).toBe("Open in too many tabs, edits kept here");
    expect(word.getAttribute("title")).toMatch(/^This page is open in 16 of your tabs or windows/);
  });

  it("a refused update (1008) reads Not saved, offline or rejoined, never Offline or Saved", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    const me = { id: s.me.id, name: s.me.name, email: s.me.email, color: "#000" };
    const page = await docs().page(p.id);
    const refused = { status: "offline", synced: true, readOnly: true, unsent: false, gone: null, attempt: 1, resyncing: false, saving: "lost", refused: "room_too_deep" } as const;
    const view = render(<PageHeader page={page} live={null} state={refused} me={me} />);
    expect(screen.getByRole("status").textContent!.trim()).toBe("Not saved");
    view.rerender(<PageHeader page={page} live={null} state={{ ...refused, status: "live" }} me={me} />);
    expect(screen.getByRole("status").textContent!.trim()).toBe("Not saved");
  });
});

describe("Move and copy", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  async function setup() {
    s.addSpace("ENG", "Engineering", "edit");
    s.addSpace("OPS", "Operations", "edit");
    s.addSpace("HR", "People team", "view");
    const a = s.addPage("ENG", "Runbook");
    const b = s.addPage("ENG", "Guides");
    const kid = s.addPage("ENG", "Step 1", a.id);
    const page = await docs().page(a.id);
    return { a, b, kid, page };
  }

  it("moves a page under another one, never into itself", async () => {
    const { a, b, page } = await setup();
    const onDone = vi.fn();
    render(<MoveCopyDialog page={page} mode="move" onClose={() => {}} onDone={onDone} />);
    const pages = await screen.findByRole("listbox", { name: "Pages" });
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(screen.getByRole("group", { name: /^Space/ }).querySelector("legend")?.textContent).toBe("SpaceRequired");
    expect(screen.getByRole("listbox", { name: "Spaces" }).getAttribute("aria-required")).toBe("true");
    expect(screen.getByRole("group", { name: /^Put it under/ }).querySelector("legend")?.textContent).toBe("Put it underOptional");
    expect(within(pages).queryByRole("option", { name: /Step 1/ })).toBeNull();
    expect(within(pages).queryByRole("option", { name: /Runbook/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Move here" }).hasAttribute("disabled")).toBe(true);
    const spaces = screen.getByRole("listbox", { name: "Spaces" });
    expect(within(spaces).queryByRole("option", { name: /People team/ })).toBeNull();
    fireEvent.click(within(pages).getByRole("option", { name: /Guides/ }));
    fireEvent.click(screen.getByRole("button", { name: "Move here" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(docsRef.page("ENG", a.id)));
    expect(s.pages.get(a.id)!.meta.parent_id).toBe(b.id);
  });

  it("to another space that widens nothing: says who will see it there, and moves it", async () => {
    const { a, kid, page } = await setup();
    const onDone = vi.fn();
    render(<MoveCopyDialog page={page} mode="move" onClose={() => {}} onDone={onDone} />);
    fireEvent.click(within(await screen.findByRole("listbox", { name: "Spaces" })).getByRole("option", { name: /Operations/ }));
    await screen.findByRole("option", { name: /Top level of Operations/ });
    await waitFor(() => expect(s.calls.filter((c) => c === `POST /pages/${a.id}/move`)).toHaveLength(1));
    expect(screen.getByText("People who can see Operations will see it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move here" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(docsRef.page("OPS", a.id)));
    expect(s.pages.get(a.id)!.meta.space_key).toBe("OPS");
    expect(s.pages.get(kid.id)!.meta.space_key).toBe("OPS");
  });

  it("a move that would let more people see it: the dry run says so first; a page admin sees the count and may move anyway, others get no move button", async () => {
    const { a, page } = await setup();
    s.widerSpaces.add("OPS");
    const view = render(<MoveCopyDialog page={{ ...page, my_level: "edit" }} mode="move" onClose={() => {}} onDone={() => {}} />);
    fireEvent.click(within(await screen.findByRole("listbox", { name: "Spaces" })).getByRole("option", { name: /Operations/ }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "Moving it there would let more people see it, so only an admin of the page can move it there. Pick a place whose readers can already see it, or ask an admin of the page.",
    );
    expect(screen.queryByRole("button", { name: /^Move (here|anyway)$/ })).toBeNull();
    view.unmount();
    // Someone else, without the first one's draft.
    sessionStorage.clear();
    s.pages.get(a.id)!.meta.my_level = "admin";
    const onDone = vi.fn();
    render(<MoveCopyDialog page={{ ...page, my_level: "admin" }} mode="move" onClose={() => {}} onDone={onDone} />);
    fireEvent.click(within(await screen.findByRole("listbox", { name: "Spaces" })).getByRole("option", { name: /Operations/ }));
    expect((await screen.findByRole("status")).textContent).toBe("Moving here lets 12 more people see this page.");
    expect(s.pages.get(a.id)!.meta.space_key).toBe("ENG");
    const sent: unknown[] = [];
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => (path.endsWith("/move") && sent.push(body), send(m, path, body))) as typeof s.request;
    fireEvent.click(screen.getByRole("button", { name: "Move anyway" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(docsRef.page("OPS", a.id)));
    expect(sent).toEqual([expect.objectContaining({ space_key: "OPS", widen: true })]);
  });

  it("copies with its child pages and opens the copy", async () => {
    const { a, page } = await setup();
    const onDone = vi.fn();
    render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={onDone} />);
    await screen.findByRole("listbox", { name: "Pages" });
    expect(unmarkedFields(document.body)).toEqual([]);
    const title = screen.getByLabelText(/^Title of the copy/) as HTMLInputElement;
    expect(title.getAttribute("aria-required")).toBe("true");
    expect((screen.getByLabelText(/^Labels/) as HTMLInputElement).labels?.[0]?.textContent).toBe("LabelsOptional");
    expect(title.value).toBe("Copy of Runbook");
    fireEvent.change(title, { target: { value: "Runbook (2027)" } });
    fireEvent.click(screen.getByLabelText(/^Pages under it \(1\)/));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy here" })));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const copy = [...s.pages.values()].find((x) => x.meta.title === "Runbook (2027)")!;
    expect(onDone).toHaveBeenCalledWith(docsRef.page("ENG", copy.meta.id));
    expect([...s.pages.values()].filter((x) => x.meta.parent_id === copy.meta.id).map((x) => x.meta.title)).toEqual(["Step 1"]);
    expect(s.pages.get(a.id)!.meta.parent_id).toBeNull();
  });

  it("a copy others could read: the dry run says so before trying; page admins may copy anyway, others get no copy button and why", async () => {
    const { a } = await setup();
    s.pages.get(a.id)!.meta.restricted = true;
    const onDone = vi.fn();
    const page = { ...(await docs().page(a.id)), my_level: "edit" as const };
    const view = render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={onDone} />);
    await screen.findByRole("listbox", { name: "Pages" });
    expect((await screen.findByText(/^The copy would be readable by more people/)).textContent).toBe(
      "The copy would be readable by more people than this page is, so it can't go here. Pick a place whose readers can already see the page, or ask an admin of the page.",
    );
    expect(screen.queryByRole("button", { name: /^Copy (here|anyway)$/ })).toBeNull();
    expect(s.pages.size).toBe(3);
    view.unmount();
    s.pages.get(a.id)!.meta.my_level = "admin";
    render(<MoveCopyDialog page={{ ...page, my_level: "admin" }} mode="copy" onClose={() => {}} onDone={onDone} />);
    await screen.findByRole("listbox", { name: "Pages" });
    const anyway = await screen.findByRole("button", { name: "Copy anyway" });
    expect(screen.getByText("More people will be able to read the copy than can read this page.")).toBeTruthy();
    await act(async () => fireEvent.click(anyway));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(s.pages.size).toBe(4);
  });

  it("an admin's Copy anyway sends widen: true; refused 403 (a page it copies has readers they don't admin): said, and no button", async () => {
    const { a } = await setup();
    s.pages.get(a.id)!.meta.restricted = true;
    s.pages.get(a.id)!.meta.my_level = "admin";
    const sent: Record<string, unknown>[] = [];
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => {
      if (path.endsWith("/copy")) sent.push(body as Record<string, unknown>);
      const b = body as { widen?: boolean } | undefined;
      if (path.endsWith("/copy") && b?.widen) throw new ConnectError({ status: 403, code: "docs_level_required", message: "admin required", hint: "" });
      return send(m, path, body);
    }) as typeof s.request;
    const page = { ...(await docs().page(a.id)), my_level: "admin" as const };
    render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={() => {}} />);
    await screen.findByRole("listbox", { name: "Pages" });
    // The dry run (after its 200 ms pause) says it widens: the admin is asked to go ahead.
    const anyway = await screen.findByRole("button", { name: "Copy anyway" }, { timeout: 3000 });
    expect(screen.getByText("More people will be able to read the copy than can read this page.")).toBeTruthy();
    await act(async () => fireEvent.click(anyway));
    // The dry run first, then the go-ahead.
    expect(sent.map((b) => [b.dry_run === true, b.widen === true])).toEqual([[true, false], [false, true]]);
    expect((await screen.findByText(/^The copy would be readable by more people/)).textContent).toBe(
      "The copy would be readable by more people than this page is, and you're not an admin of every page it copies that more people would read. Pick a place whose readers can already see the page, or ask an admin of the page.",
    );
    expect(screen.queryByRole("button", { name: /^Copy (here|anyway)$/ })).toBeNull();
    expect(s.pages.size).toBe(3);
  });

  it("a copy refused 413 docs_too_large says it holds too many pages, never that the page is too large to write", async () => {
    const { a } = await setup();
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => {
      const go = path.endsWith("/copy") && !(body as { dry_run?: boolean } | undefined)?.dry_run;
      if (go) throw new ConnectError({ status: 413, code: "docs_too_large", message: "a copy holds at most 500 pages", hint: "" });
      return send(m, path, body);
    }) as typeof s.request;
    const page = { ...(await docs().page(a.id)), my_level: "edit" as const };
    render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={() => {}} />);
    await screen.findByRole("listbox", { name: "Pages" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy here" })));
    expect((await screen.findByText(/^That's more pages than one copy can take/)).textContent).toMatch(/nothing was copied/);
    expect(s.pages.size).toBe(3);
  });

  it("a copy refused 409 docs_copy_widens without a dry run first (an older server) says the same", async () => {
    const { a } = await setup();
    s.pages.get(a.id)!.meta.restricted = true;
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => ((body as { dry_run?: boolean } | undefined)?.dry_run ? {} : send(m, path, body))) as typeof s.request;
    const page = { ...(await docs().page(a.id)), my_level: "edit" as const };
    render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={() => {}} />);
    await screen.findByRole("listbox", { name: "Pages" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy here" })));
    expect((await screen.findByText(/^The copy would be readable by more people/)).textContent).toMatch(/so it can't go here/);
    expect(screen.queryByRole("button", { name: "Copy here" })).toBeNull();
  });

  it("a destination past the server's depth limit: said before trying, and the button is off", async () => {
    s.maxDepth = 2;
    const { page } = await setup();
    render(<MoveCopyDialog page={page} mode="move" onClose={() => {}} onDone={() => {}} />);
    const pages = await screen.findByRole("listbox", { name: "Pages" });
    await waitFor(() => expect(s.calls).toContain("GET /me"));
    fireEvent.click(within(pages).getByRole("option", { name: /Guides/ }));
    expect(await screen.findByText("That would put pages more than 2 levels deep, the most Docs allows. Choose a place higher up.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Move here" }) as HTMLButtonElement).disabled).toBe(true);
    expect(s.calls.some((c) => c.endsWith("/move"))).toBe(false);
  });

  it("a refused copy keeps the title and choices, with the reason under the title, and fills in again when reopened", async () => {
    const { a } = await setup();
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => {
      const go = path.endsWith("/copy") && !(body as { dry_run?: boolean } | undefined)?.dry_run;
      if (go) throw new ConnectError({ status: 400, code: "docs_text_too_long", message: "title is at most 500 characters", hint: "", fields: { title: "Title is at most 500 characters" } });
      return send(m, path, body);
    }) as typeof s.request;
    const page = { ...(await docs().page(a.id)), my_level: "edit" as const };
    const view = render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={() => {}} />);
    await screen.findByRole("listbox", { name: "Pages" });
    const title = screen.getByLabelText(/^Title of the copy/) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "Runbook, the long one" } });
    fireEvent.click(screen.getByLabelText(/^Labels/));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy here" })));
    await waitFor(() => expect(title.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(title.getAttribute("aria-describedby")!)?.textContent).toBe("Title is at most 500 characters.");
    expect(title.value).toBe("Runbook, the long one");
    expect((screen.getByLabelText(/^Labels/) as HTMLInputElement).checked).toBe(false);
    view.unmount();
    render(<MoveCopyDialog page={page} mode="copy" onClose={() => {}} onDone={() => {}} />);
    await screen.findByRole("listbox", { name: "Pages" });
    expect((screen.getByLabelText(/^Title of the copy/) as HTMLInputElement).value).toBe("Runbook, the long one");
    fireEvent.change(screen.getByLabelText(/^Title of the copy/), { target: { value: " " } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy here" })));
    expect(screen.getByLabelText(/^Title of the copy/).getAttribute("aria-invalid")).toBe("true");
    expect(s.pages.size).toBe(3);
  });

  it("the spaces end with Add new space for people who may create one; the new space is picked", async () => {
    installSpacesRoutes(s);
    const { page } = await setup();
    render(
      <PermissionsProvider can={(p) => p === "docs:write"}>
        <MoveCopyDialog page={page} mode="move" onClose={() => {}} onDone={() => {}} />
      </PermissionsProvider>,
    );
    const spaces = await screen.findByRole("listbox", { name: "Spaces" });
    fireEvent.change(screen.getByPlaceholderText("Find a space"), { target: { value: "Pump lab" } });
    fireEvent.click(within(spaces).getByRole("option", { name: "Add new space…" }));
    const dlg = await screen.findByRole("dialog", { name: "Create a space" });
    expect((within(dlg).getByLabelText(/^Name/) as HTMLInputElement).value).toBe("Pump lab");
    await act(async () => fireEvent.click(within(dlg).getByRole("button", { name: "Create space" })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create a space" })).toBeNull());
    expect(s.spaces.get("PL")).toMatchObject({ name: "Pump lab" });
    await screen.findByRole("option", { name: /Top level of Pump lab/ });
  });

  it("names a restricted destination in one line", () => {
    const ix = { byId: new Map([["r", { id: "r", parent_id: null, position: "V", title: "Payroll", icon: null, child_count: 0, restricted: true }]]), children: new Map() };
    const page = { id: "p", title: "Notes", icon: null, space_key: "ENG", parent_id: null, restricted: false, child_count: 0 };
    expect(consequence("move", page, "ENG", "Engineering", "r", ix)).toBe("Only people who can see “Payroll” will see it.");
    expect(consequence("copy", { ...page, restricted: true }, "ENG", "Engineering", null, ix)).toBe("The copy isn't restricted: people who can see Engineering will see it.");
    expect(consequence("move", page, "ENG", "Engineering", null, ix)).toBeNull();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
