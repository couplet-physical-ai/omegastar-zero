// @vitest-environment jsdom
// The page's side panel against the fake server: the outline scrolls the editor, history shows and restores a
// version, labels change at once and come back on failure, files upload, backlinks open, and access reads right.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError } from "../../../host/connect";
import { FakeDocsServer } from "../../../data/fake";
import { usePage } from "../../../data/hooks";
import { paths } from "../../../data/client";
import { cache, setDocsTransport } from "../../../data/store";
import { writeStored, type OpsAnswer, type Page, type PageAccess } from "../../../data/types";
import { storing } from "./storing";
import type { DocEditorApi, OutlineItem } from "../../../shell/editorApi";
import { docsRef } from "../../../shell/nav";
import { accessSentence } from "./access";
import { installPageRoutes, type PageFixtures } from "./fakePage";
import { PageRail } from "./PageRail";
import { railId, rememberedRail, resetRailState, useRailState, type RailTab } from "./railState";
import { setDocsOwner } from "../../../host/docsHost";
import { resetDocsOwner, watchDocsOwner } from "../../../data/person";

// The editor's light entry: DocStatic always, DocDiff only when a test turns it on (else History falls back).
const editor = vi.hoisted(() => ({ diff: false, persons: [] as (string | undefined)[] }));
vi.mock("../../../shell/editorApi", () => {
  type Doc = { content?: { content?: { text?: string }[] }[] };
  const words = (doc: Doc) => (doc?.content ?? []).map((b) => (b.content ?? []).map((t) => t.text ?? "").join("")).join(" | ");
  const DocStatic = ({ doc, person }: { doc: Doc; person?: string }) => (editor.persons.push(person), <div data-testid="static">{words(doc)}</div>);
  const DocDiff = ({ before, after }: { before: Doc; after: Doc }) => <div data-testid="docdiff">{`${words(before)} → ${words(after)}`}</div>;
  return { loadStatic: async () => ({ DocStatic }), loadEditor: async () => ({ DocStatic, DocEditor: () => null, ...(editor.diff ? { DocDiff } : {}) }) };
});

let s: FakeDocsServer;
let fx: PageFixtures;

type Extra = Partial<ComponentProps<typeof PageRail>>;

function Rail({ id, tab, ...extra }: { id: string; tab: RailTab } & Extra) {
  const page = usePage(id).data;
  const [rail, setRail] = useState<RailTab | null>(tab);
  if (!page) return null;
  return (
    <div className="dx-page" data-testid="page" data-rail={rail ?? ""}>
      <div className="dx-page-main" data-testid="main" />
      <PageRail page={page} api={null} outline={[]} rail={rail} setRail={setRail} {...extra} />
    </div>
  );
}

// The shared confirm is a native <dialog>, which jsdom opens only by attribute.
function openDialog(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

const para = (id: string, text: string) => ({ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] });

beforeEach(() => {
  sessionStorage.clear();
  s = new FakeDocsServer();
  setDocsTransport(s);
  fx = installPageRoutes(s);
  s.addSpace("ENG", "Engineering", "edit");
});

afterEach(() => {
  cleanup();
  setDocsTransport(null);
  editor.diff = false;
});

describe("the panel's tabs", () => {
  it("are tabs (the shared strip): the open one is selected, another opens its part, the comment count rides on Comments", async () => {
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="outline" commentCount={3} />);
    const strip = await screen.findByRole("tablist", { name: "Show in the side panel" });
    const tabs = within(strip).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Outline", "Comments 3", "History", "Info"]);
    expect(within(strip).getByRole("tab", { name: "Outline" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(strip).getByRole("tab", { name: "History" }));
    expect(screen.getByTestId("page").dataset.rail).toBe("history");
    expect(within(strip).getByRole("tab", { name: "History" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("remembering the panel", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  function Remembering({ id }: { id: string }) {
    const page = usePage(id).data;
    const [rail, setRail] = useRailState("person-1");
    if (!page) return null;
    return (
      <div className="dx-page">
        <div className="dx-page-main">
          <button type="button" aria-controls={railId(id)} onClick={() => setRail("info")}>Open info</button>
        </div>
        <PageRail page={page} api={null} outline={[]} rail={rail} setRail={setRail} />
      </div>
    );
  }

  it("opens where this person left it; a narrow page keeps a remembered drawer shut until asked", async () => {
    localStorage.clear();
    resetRailState();
    const p = s.addPage("ENG", "Runbook");
    const first = render(<Remembering id={p.id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open info" }));
    expect(screen.getByRole("complementary", { name: "Page details" })).toBeTruthy();
    expect(rememberedRail("person-1")).toBe("info");
    first.unmount();
    const again = render(<Remembering id={p.id} />);
    await screen.findByRole("button", { name: "Open info" });
    expect(screen.getByRole("complementary").className).toBe("dx-rail");
    again.unmount();
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("dx-page") ? 900 : 0;
    });
    try {
      render(<Remembering id={p.id} />);
      await screen.findByRole("button", { name: "Open info" });
      expect(screen.queryByRole("complementary")).toBeNull();
      expect(rememberedRail("person-1")).toBe("info");
      fireEvent.click(screen.getByRole("button", { name: "Open info" }));
      expect(screen.getByRole("complementary").className).toBe("dx-rail is-drawer");
    } finally {
      width.mockRestore();
    }
  });
});

describe("Outline", () => {
  const outline: OutlineItem[] = [
    { id: "h1", level: 2, text: "Intro" },
    { id: "h2", level: 3, text: "Wiring" },
    { id: "h3", level: 2, text: "" },
  ];

  it("lists the headings by level and scrolls the editor to one", async () => {
    const p = s.addPage("ENG", "Runbook");
    const api = { scrollToBlock: vi.fn(() => true) } as unknown as DocEditorApi;
    render(<Rail id={p.id} tab="outline" api={api} outline={outline} />);
    const list = await screen.findByRole("list", { name: "Headings on this page" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((r) => r.style.paddingLeft)).toEqual(["0px", "14px", "0px"]);
    expect(within(list).getByRole("button", { name: "Untitled heading" })).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Wiring" }));
    expect(api.scrollToBlock).toHaveBeenCalledWith("h2", { heading: true });
    expect(within(list).getByRole("button", { name: "Copy link to “Wiring”" })).toBeTruthy();
  });

  it("says how to get one, and Escape closes the panel", async () => {
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="outline" />);
    expect(await screen.findByText("Add headings to see an outline.")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("complementary", { name: "Page details" }), { key: "Escape" });
    expect(screen.getByTestId("page").dataset.rail).toBe("");
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});

describe("History", () => {
  it("a version is drawn for the signed-in person (DocStatic `person`: what it keeps for painting is theirs alone)", async () => {
    const PERSON = "0190a000-0000-7000-8000-0000000000e1";
    resetDocsOwner();
    setDocsOwner(() => PERSON);
    watchDocsOwner();
    const p = s.addPage("ENG", "Runbook");
    s.stored(p.id).content = { type: "doc", content: [para("b1", "First draft")] };
    fx.addVersion(p.id);
    editor.persons.length = 0;
    render(<Rail id={p.id} tab="history" />);
    fireEvent.click(within(await screen.findByRole("list", { name: "Versions, newest first" })).getAllByRole("button")[0]!);
    await screen.findByTestId("static");
    expect(new Set(editor.persons)).toEqual(new Set([PERSON]));
    resetDocsOwner();
    setDocsOwner(() => null);
  });

  it("lists versions newest first, shows one over the body, and restores it", async () => {
    const p = s.addPage("ENG", "Runbook");
    s.stored(p.id).content = { type: "doc", content: [para("b1", "First draft")] };
    fx.addVersion(p.id);
    s.stored(p.id).content = { type: "doc", content: [para("b1", "Second draft"), para("b2", "New part")] };
    fx.addVersion(p.id, { kind: "named", label: "Before launch" });
    fx.addVersion(p.id, { kind: "agent", agent: { id: "a1", name: "Scribe" } });
    render(<Rail id={p.id} tab="history" />);
    const list = await screen.findByRole("list", { name: "Versions, newest first" });
    const rows = within(list).getAllByRole("button");
    expect(rows.map((r) => r.querySelector(".dx-version-title")!.textContent)).toEqual(["Version 3", "Before launch", "Version 1"]);
    expect(rows[0]!.textContent).toContain("Agent edit · Scribe for Ada Lovelace");
    expect(rows[1]!.textContent).toContain("Named · Ada Lovelace");

    fireEvent.click(rows[2]!);
    const view = await screen.findByRole("region", { name: "Version 1" });
    expect(screen.getByTestId("main").contains(view)).toBe(true);
    expect((await within(view).findByTestId("static")).textContent).toBe("First draft");

    fireEvent.click(within(view).getByRole("button", { name: "Compare with current" }));
    await within(view).findByText("2 blocks differ from the page now.");
    expect(view.querySelector("del")!.textContent).toBe("First");
    expect([...view.querySelectorAll("ins")].map((x) => x.textContent)).toEqual(["Second", "New part"]);

    fireEvent.click(within(view).getByRole("button", { name: "Restore this version" }));
    const confirm = screen.getByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(s.calls).toContain(`POST /pages/${p.id}/versions/1/restore`));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Version 1" })).toBeNull());
    await within(list).findByText("Saved before restoring version 1 · Ada Lovelace ·", { exact: false });
  });

  it("a restore the server holds live but hasn't stored (202 stored:false) says so until the page's content_rev moves", async () => {
    const p = s.addPage("ENG", "Runbook");
    s.stored(p.id).content = { type: "doc", content: [para("b1", "First draft")] };
    fx.addVersion(p.id);
    fx.storeLater = true;
    render(<Rail id={p.id} tab="history" />);
    fireEvent.click(within(await screen.findByRole("list", { name: "Versions, newest first" })).getAllByRole("button")[0]!);
    const view = await screen.findByRole("region", { name: "Version 1" });
    fireEvent.click(within(view).getByRole("button", { name: "Restore this version" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Restored. Omega Star is still saving it.")).toBeTruthy();
    // Stored: the page event moves content_rev, the page is read again, the line goes.
    // A content event without a stored rev changes nothing; one with a rev says it's stored.
    act(() => s.emit("page", { page_id: p.id, op: "content", content_rev: null }));
    expect(screen.getByText("Restored. Omega Star is still saving it.")).toBeTruthy();
    act(() => s.emit("page", { page_id: p.id, op: "content", content_rev: 7 }));
    await waitFor(() => expect(screen.queryByText("Restored. Omega Star is still saving it.")).toBeNull());
  });

  it("a 202 restore whose stored event never comes: past the bound the stored state is asked for once (never content_rev)", async () => {
    const was = storing.boundMs;
    storing.boundMs = 60;
    const restore = async (title: string) => {
      const p = s.addPage("ENG", title);
      s.stored(p.id).content = { type: "doc", content: [para("b1", "First draft")] };
      fx.addVersion(p.id);
      fx.storeLater = true;
      const view = render(<Rail id={p.id} tab="history" />);
      fireEvent.click(within(await screen.findByRole("list", { name: "Versions, newest first" })).getAllByRole("button")[0]!);
      const v = await screen.findByRole("region", { name: "Version 1" });
      fireEvent.click(within(v).getByRole("button", { name: "Restore this version" }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restore" }));
      await screen.findByText("Restored. Omega Star is still saving it.");
      return { p, view };
    };
    // Stored meanwhile with no event in this tab, and content_rev unchanged (a derive that changed nothing keeps it):
    // the stored-state read says stored, and the line goes.
    const a = await restore("Quiet store");
    const rev = s.stored(a.p.id).rev;
    fx.storeLater = false;
    await waitFor(() => expect(screen.queryByText(/Omega Star is still saving it|hasn't saved it yet/)).toBeNull());
    expect(s.stored(a.p.id).rev).toBe(rev);
    expect(s.calls.some((c) => c.startsWith(`GET /pages/${a.p.id}/state`))).toBe(true);
    a.view.unmount();
    // Still not stored: what to do instead of "saving" forever; Check again settles once it is.
    const b = await restore("Stuck store");
    const stuck = await screen.findByText(/^Restored, but Omega Star hasn't saved it yet\. Check the page\. If it doesn't show the version you restored, restore it again\./);
    expect(screen.queryByText("Restored. Omega Star is still saving it.")).toBeNull();
    const asks = () => s.calls.filter((c) => c.startsWith(`GET /pages/${b.p.id}/state`)).length;
    const reads = asks();
    expect(reads).toBe(2); // the stored-state read, and its one silent repeat after Retry-After
    await new Promise((r) => setTimeout(r, 150));
    expect(asks()).toBe(reads); // no polling: the person checks
    expect(s.calls.filter((c) => c.endsWith("/restore"))).toHaveLength(2); // never restored again by itself
    fx.storeLater = false;
    fireEvent.click(within(stuck).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByText(/hasn't saved it yet/)).toBeNull());
    storing.boundMs = was;
  });

  it("stored vs applied (§6, §15): an ops answer that applied nothing but is stored is stored; applied ops not stored yet are not", () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const ops = (a: OpsAnswer) => writeStored(a);
    expect(ops({ applied: 0, stored: true, content_rev: 4 })).toBe(true);
    expect(ops({ applied: 3, stored: false, content_rev: null })).toBe(false);
    expect(writeStored({})).toBe(true);
  });

  it("a restore the server refuses says why and changes nothing: the page moved on meanwhile, or it's too large", async () => {
    const p = s.addPage("ENG", "Runbook");
    s.stored(p.id).content = { type: "doc", content: [para("b1", "First draft")] };
    fx.addVersion(p.id);
    let code = "docs_stale_rev";
    s.on("POST", /^\/pages\/[^/]+\/versions\/\d+\/restore$/, () => {
      throw new ConnectError({ status: code === "docs_too_large" ? 413 : 409, code, message: "refused", hint: "" });
    });
    s.on("GET", /^\/pages\/[^/]+\/versions\/\d+\/diff$/, () => ({ from: 1, to: "head", changes: [], title_changed: false, cut: true }));
    render(<Rail id={p.id} tab="history" />);
    const list = await screen.findByRole("list", { name: "Versions, newest first" });
    fireEvent.click(within(list).getAllByRole("button")[0]!);
    const view = await screen.findByRole("region", { name: "Version 1" });
    const restore = async () => {
      fireEvent.click(within(view).getByRole("button", { name: "Restore this version" }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restore" }));
      return (await within(view).findByRole("alert")).textContent;
    };
    expect(await restore()).toBe("The page changed while you were looking, so nothing was restored. Compare again, then restore if you still want to.");
    code = "docs_page_cut";
    await waitFor(async () => expect(await restore()).toMatch(/^This page is larger than Docs can read whole/));
    code = "docs_too_large";
    await waitFor(async () => expect(await restore()).toBe("This page is too large to replace in one write, so nothing was changed. Put this on a new page, or change it in smaller edits."));
    expect(screen.getByRole("region", { name: "Version 1" })).toBeTruthy();
  });

  it("compares with the page now through the editor's DocDiff when it has one", async () => {
    editor.diff = true;
    const p = s.addPage("ENG", "Runbook");
    s.stored(p.id).content = { type: "doc", content: [para("b1", "Old")] };
    fx.addVersion(p.id);
    s.stored(p.id).content = { type: "doc", content: [para("b1", "New")] };
    render(<Rail id={p.id} tab="history" />);
    fireEvent.click(await screen.findByRole("button", { name: /Version 1/ }));
    const view = await screen.findByRole("region", { name: "Version 1" });
    fireEvent.click(within(view).getByRole("button", { name: "Compare with current" }));
    expect((await within(view).findByTestId("docdiff")).textContent).toBe("Old → New");
    expect(s.calls.some((c) => c.startsWith(`GET /pages/${p.id}/versions/1/diff`))).toBe(false);
    fireEvent.keyDown(view, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Version 1" })).toBeNull());
    expect(document.activeElement?.textContent).toContain("Version 1");
  });

  it("names the current version", async () => {
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="history" />);
    expect(await screen.findByText(/No versions yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Name this version" }));
    // An inline name box with no visible label: required is told by the attribute alone.
    expect(screen.getByRole("textbox", { name: "Version name" }).getAttribute("aria-required")).toBe("true");
    fireEvent.change(screen.getByRole("textbox", { name: "Version name" }), { target: { value: "Signed off" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved as “Signed off”");
    expect(s.calls).toContain(`POST /pages/${p.id}/versions`);
    await screen.findByRole("button", { name: /Signed off/ });
  });

  it("a refused version name stays typed with the reason under it, and comes back after the form closes", async () => {
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="history" />);
    fireEvent.click(await screen.findByRole("button", { name: "Name this version" }));
    let box = screen.getByRole("textbox", { name: "Version name" }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Signed off" } });
    s.failNext = { match: /^POST \/pages\/.*\/versions$/, error: new ConnectError({ status: 400, code: "docs_label_invalid", message: "label is too long", hint: "", fields: { label: "Label is 1 to 200 characters" } }) };
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    await waitFor(() => expect(box.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(box.getAttribute("aria-describedby")!)?.textContent).toBe("Label is 1 to 200 characters.");
    expect(box.value).toBe("Signed off");
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Name this version" }));
    box = screen.getByRole("textbox", { name: "Version name" }) as HTMLInputElement;
    expect(box.value).toBe("Signed off");
    fireEvent.change(box, { target: { value: "x".repeat(201) } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(s.calls.filter((c) => c === `POST /pages/${p.id}/versions`)).toHaveLength(1);
  });

  it("a page over the read limits: naming and restoring are off, and say why", async () => {
    const p = s.addPage("ENG", "Huge runbook");
    s.pages.get(p.id)!.meta.cut = true;
    fx.addVersion(p.id);
    render(<Rail id={p.id} tab="history" />);
    const name = await screen.findByRole("button", { name: "Name this version" });
    expect((name as HTMLButtonElement).disabled).toBe(true);
    expect(name.getAttribute("title")).toBe("This page is larger than Docs can read whole, so it can't be versioned.");
    fireEvent.click(await screen.findByRole("button", { name: /Version 1/ }));
    const restore = within(await screen.findByRole("region", { name: "Version 1" })).getByRole("button", { name: "Restore this version" });
    expect((restore as HTMLButtonElement).disabled).toBe(true);
  });

  it("takes the name off a named version after asking, and the version stays", async () => {
    HTMLDialogElement.prototype.showModal ??= openDialog;
    HTMLDialogElement.prototype.close ??= closeDialog;
    const p = s.addPage("ENG", "Runbook");
    fx.addVersion(p.id);
    fx.addVersion(p.id, { kind: "named", label: "Signed off" });
    render(<Rail id={p.id} tab="history" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Version 1/ }));
    const plain = await screen.findByRole("region", { name: "Version 1" });
    expect(within(plain).queryByRole("button", { name: "Remove name" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Signed off/ }));
    const named = await screen.findByRole("region", { name: "Signed off" });
    fireEvent.click(within(named).getByRole("button", { name: "Remove name" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Remove the name “Signed off”?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove name" }));
    await waitFor(() => expect(s.calls).toContain(`DELETE /pages/${p.id}/versions/2/label`));
    const kept = await screen.findByRole("region", { name: "Version 2" });
    expect(within(kept).queryByRole("button", { name: "Remove name" })).toBeNull();
    await screen.findByRole("button", { name: /^Version 2/ });
    expect(fx.versions.get(p.id)?.map((v) => v.number)).toEqual([2, 1]);
  });

  it("view access can't restore or name versions", async () => {
    s.addSpace("OPS", "Operations", "view");
    const p = s.addPage("OPS", "Runbook");
    fx.addVersion(p.id);
    fx.addVersion(p.id, { kind: "named", label: "Signed off" });
    render(<Rail id={p.id} tab="history" />);
    fireEvent.click(await screen.findByRole("button", { name: /Version 1/ }));
    await screen.findByRole("region", { name: "Version 1" });
    expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Name this version" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Signed off/ }));
    const named = await screen.findByRole("region", { name: "Signed off" });
    expect(within(named).queryByRole("button", { name: "Remove name" })).toBeNull();
  });
});

describe("Info", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const boom = () => new ConnectError({ status: 500, code: "server_error", message: "boom", hint: "Try again in a minute." });
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const chips = () => within(screen.getByRole("list", { name: "Labels" })).queryAllByRole("listitem").map((li) => li.textContent);

  it("a page last edited by an agent writing for no person (candidate A): 'by Scribe', never 'Someone'", async () => {
    const p = s.addPage("ENG", "Runbook");
    Object.assign(s.stored(p.id).meta, { updatedBy: null, updatedByAgent: { id: "0190a000-0000-7000-8000-00000000a9e1", name: "Scribe" } });
    render(<Rail id={p.id} tab="info" />);
    const row = (await screen.findByText("Last edited")).parentElement!;
    expect(row.textContent).toMatch(/ by Scribe$/);
    expect(row.textContent).not.toMatch(/Someone|undefined/);
  });

  it("adds and removes labels at once, and puts them back when the server refuses", async () => {
    const p = s.addPage("ENG", "Runbook", null, { labels: ["ops"] });
    render(<Rail id={p.id} tab="info" />);
    const input = await screen.findByRole("combobox", { name: "Add a label" });
    s.latency = 20;
    fireEvent.change(input, { target: { value: "Design" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(chips()).toEqual(["ops", "design"]);
    await waitFor(() => expect(s.stored(p.id).meta.labels).toEqual(["ops", "design"]));

    s.failNext = { match: /^DELETE \/pages\/.*\/labels\/design$/, error: boom() };
    fireEvent.click(screen.getByRole("button", { name: "Remove label design" }));
    expect(chips()).toEqual(["ops"]);
    await waitFor(() => expect(chips()).toEqual(["ops", "design"]));
    expect(screen.getByRole("alert").textContent).toBe("Couldn't remove “design”. Try again in a minute.");

    s.failNext = { match: /^POST \/pages\/.*\/labels$/, error: boom() };
    fireEvent.change(input, { target: { value: "launch" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(chips()).toEqual(["ops", "design", "launch"]);
    await waitFor(() => expect(chips()).toEqual(["ops", "design"]));
    expect(cache.peek<Page>(paths.page(p.id))?.labels).toEqual(["ops", "design"]);

    fireEvent.change(input, { target: { value: "two words" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toContain("one word");
  });

  it("a page read without labels (GET /pages/{id} carries none) shows the panel with none and the field to add one", async () => {
    const p = s.addPage("ENG", "Runbook", null, { labels: undefined as unknown as string[] });
    render(<Rail id={p.id} tab="info" />);
    expect(await screen.findByRole("combobox", { name: "Add a label" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Labels" })).toBeNull();
  });

  it("a page read without labels (v0.2.5 servers) opens Info, and the labels a write answers with stay", async () => {
    s.pageLabels = false;
    const p = s.addPage("ENG", "Runbook", null, { labels: ["ops"] });
    const view = render(<Rail id={p.id} tab="info" />);
    const input = await screen.findByRole("combobox", { name: "Add a label" });
    expect(screen.queryByRole("list", { name: "Labels" })).toBeNull();
    fireEvent.change(input, { target: { value: "design" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(chips()).toEqual(["ops", "design"]));
    // The page is read again (an edit's event): the answer has no labels, and the ones known stay.
    const reads = s.calls.filter((c) => c === `GET /pages/${p.id}`).length;
    act(() => cache.invalidate(paths.page(p.id)));
    await waitFor(() => expect(s.calls.filter((c) => c === `GET /pages/${p.id}`).length).toBe(reads + 1));
    await waitFor(() => expect(cache.entry(paths.page(p.id))?.inflight).toBeUndefined());
    expect(chips()).toEqual(["ops", "design"]);
    view.unmount();

    const read = s.addPage("ENG", "Notes", null, { labels: ["ops"], my_level: "view" });
    render(<Rail id={read.id} tab="info" />);
    expect(await screen.findByText("No labels.")).toBeTruthy();
  });

  it("suggests labels already in use", async () => {
    s.addPage("ENG", "Other", null, { labels: ["power", "pump"] });
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="info" />);
    const input = await screen.findByRole("combobox", { name: "Add a label" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "po" } });
    const list = await screen.findByRole("listbox", { name: "Labels in use" });
    await waitFor(() => expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["power1"]));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(chips()).toEqual(["power"]);
  });

  it("label suggestions page through empty answers with a cursor, offer Show more labels, and start over on a stale cursor", async () => {
    let stale = true;
    const pages: Record<string, { items: { name: string; count: number }[]; next_cursor: string | null }> = {
      "": { items: [], next_cursor: "a" }, a: { items: [], next_cursor: "b" }, b: { items: [], next_cursor: "c" }, c: { items: [{ name: "pump", count: 2 }], next_cursor: null },
    };
    s.on("GET", /^\/labels$/, (_m, _b, q) => {
      const c = q.get("cursor") ?? "";
      if (c === "c" && stale) throw ((stale = false), new ConnectError({ status: 400, code: "docs_cursor_stale", message: "stale", hint: "" }));
      return c === "" && !stale ? pages.c : pages[c];
    });
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="info" />);
    const input = await screen.findByRole("combobox", { name: "Add a label" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "pu" } });
    await waitFor(() => expect(s.calls).toContain("GET /labels?cursor=b&q=pu"));
    const list = await screen.findByRole("listbox", { name: "Labels in use" });
    await waitFor(() => expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["Show more labels"]));
    expect(s.calls).not.toContain("GET /labels?cursor=c&q=pu");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["pump2"]));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(s.calls.filter((c) => c.startsWith("GET /labels")).at(-1)).toBe("GET /labels?q=pu");
  });

  it("label suggestions match the start of the name, by name, and say 100+ past the server's count cap", async () => {
    for (let i = 0; i < 101; i++) s.addPage("ENG", `Pump ${i}`, null, { labels: ["pumps"] });
    s.addPage("ENG", "Spare", null, { labels: ["pump", "sump"] });
    const p = s.addPage("ENG", "Runbook");
    render(<Rail id={p.id} tab="info" />);
    const input = await screen.findByRole("combobox", { name: "Add a label" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "pu" } });
    const list = await screen.findByRole("listbox", { name: "Labels in use" });
    await waitFor(() => expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["pump1", "pumps100+"]));
  });

  it("uploads a file and lists it; view access sees files but can't add or delete", async () => {
    const p = s.addPage("ENG", "Runbook");
    const view = render(<Rail id={p.id} tab="info" />);
    expect(await screen.findByText("No files attached.")).toBeTruthy();
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] } });
    await screen.findByRole("link", { name: "notes.txt" });
    expect(s.calls).toContain(`UPLOAD ${p.id} notes.txt 5`);
    expect(screen.getByRole("status").textContent).toBe("Uploaded notes.txt");
    expect(screen.getByRole("link", { name: "Download notes.txt" }).getAttribute("href")).toMatch(/\/attachments\/.+\/content\?download=true$/);

    fireEvent.click(screen.getByRole("button", { name: "Delete notes.txt" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "notes.txt" })).toBeNull());
    expect(fx.attachments.get(p.id)).toEqual([]);
  });

  it("opens a page that links here and says who can see this one", async () => {
    const p = s.addPage("ENG", "Runbook");
    const from = s.addPage("ENG", "Index");
    fx.backlinks.set(p.id, [from.id]);
    fx.access.set(p.id, {
      restricted: true,
      grants: [
        { principal: "person:a@x", kind: "person", label: "Ada", level: "admin" },
        { principal: "person:b@x", kind: "person", label: "Grace", level: "edit" },
        { principal: "person:c@x", kind: "person", label: "Linus", level: "view" },
        { principal: "department:software", kind: "department", label: "Software", level: "view" },
      ],
    });
    const open = vi.fn();
    const onShare = vi.fn();
    render(<Rail id={p.id} tab="info" open={open} onShare={onShare} />);
    fireEvent.click(await screen.findByRole("link", { name: /Index/ }));
    expect(open).toHaveBeenCalledWith(docsRef.page("ENG", from.id));
    expect(await screen.findByText("Restricted: 3 people and Software.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "See who has access" }));
    expect(onShare).toHaveBeenCalled();
    expect(screen.getByText(p.id)).toBeTruthy();
  });

  it("a server without the history, attachments or backlinks routes (404) shows no section for them, not an error", async () => {
    const p = s.addPage("ENG", "Runbook");
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const missing = (route: string) => () => {
      throw new ConnectError({ status: 404, code: "not_found", message: `no route for /api/v1/docs${route}` });
    };
    s.on("GET", /^\/pages\/[0-9a-f-]{36}\/attachments$/, missing("/attachments"));
    s.on("GET", /^\/pages\/[0-9a-f-]{36}\/backlinks$/, missing("/backlinks"));
    s.on("GET", /^\/pages\/[0-9a-f-]{36}\/versions$/, missing("/versions"));
    const { unmount } = render(<Rail id={p.id} tab="info" />);
    expect(await screen.findByRole("region", { name: "Access" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Attachments" })).toBeNull());
    expect(screen.queryByRole("region", { name: "Linked from" })).toBeNull();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
    unmount();
    render(<Rail id={p.id} tab="history" />);
    expect(await screen.findByText("History isn't available here yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Name this version/ })).toBeNull();
  });

  it("words access the way people say it", () => {
    const space = { id: "s", key: "ENG", name: "Engineering", icon: null };
    const base: PageAccess = { restricted: false, inherits_from: { kind: "space", page: null, space }, grants: [], space_admins: [], my_level: "view", can_manage: false };
    const dept = { principal: "department:eng", kind: "department" as const, label: "Engineering", level: "view" as const };
    expect(accessSentence({ ...base, grants: [dept] })).toBe("Everyone in Engineering can see this page.");
    expect(accessSentence({ ...base, grants: [{ principal: "everyone", kind: "everyone", label: "Everyone", level: "view" }] })).toBe("Everyone in your organization can see this page.");
    const page = { id: "x", title: "Payroll", icon: null, space_key: "ENG" };
    expect(accessSentence({ ...base, inherits_from: { kind: "page", page, space }, grants: [{ principal: "person:g", kind: "person", label: "Grace Hopper", level: "edit" }] })).toBe("Restricted by Payroll: Grace Hopper.");
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
