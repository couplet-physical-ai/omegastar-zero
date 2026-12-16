// @vitest-environment jsdom
// A link with a username or password is never a link target or an attribute (url-cases.json userinfo rows): the
// link form refuses it without echoing it, a paste over a selection opens that refusal, and text stays the person's.
import "../../../../testing/setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "../../../DocEditorImpl";
import { pmSchema } from "../../../../../schema/pm";
import type { DocServices } from "../../../../types";
import { LinkForm, USERINFO_ERROR, type LinkFormProps } from "./LinkForm";
import { hasUserinfo } from "./userinfo";
import { cleanPastedHtml } from "../../../paste/clean";
import { unmarkedFields } from "../../../../../../../ui/form/testing";

const SECRET = "s3cretPw";
const CRED = `https://alice:${SECRET}@host.example.com/x`;
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 8000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(20);
  return ok();
}

let logs: unknown[][] = [];
let cleanup: (() => void)[] = [];
beforeEach(() => {
  logs = [];
  for (const k of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a));
});
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  vi.restoreAllMocks();
});

/** Where the secret must never be: an attribute, a field value, the console. */
function echoes(): string[] {
  const out: string[] = [];
  for (const el of Array.from(document.querySelectorAll("*"))) {
    for (const a of Array.from(el.attributes)) if (a.value.includes(SECRET)) out.push(`${el.tagName}[${a.name}]`);
    if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.value.includes(SECRET)) out.push(`${el.tagName}.value`);
  }
  if (logs.some((a) => a.map(String).join(" ").includes(SECRET))) out.push("console");
  return out;
}

describe("hasUserinfo", () => {
  it("reads the parsed authority, with or without a scheme", () => {
    const yes = [CRED, "https://alice@h.example.com", "HTTPS://A:B@H.COM", "https:u@h.com", "https:/u:p@h.com", "u:p@host.com/x", "user@host.com/path", "postgres://user:pw@host/db", "omegastar://u@x", "//u@h.com"];
    const no = ["https://host.com/@user", "https://h.com/?u=a@b.c", "https://h.com/#@x", "mailto:a@b.c", "alice@example.com", "www.x.com/@user", "tel:+15551234", "omegastar:x@y", "", "plain words"];
    expect(yes.filter((s) => !hasUserinfo(s))).toEqual([]);
    expect(no.filter(hasUserinfo)).toEqual([]);
  });
});

it("cleaned HTML keeps a refused link's text and no hrefless <a> (the content check would refuse the paste)", () => {
  const out = cleanPastedHtml(`<p>a <a href="${CRED}">${CRED}</a> b <a name="x">c</a> <a href="https://ok.example.com">d</a></p>`);
  expect(out).toBe(`<p>a ${CRED} b c <a href="https://ok.example.com">d</a></p>`);
});

const set = (el: HTMLInputElement, v: string) => fireEvent.change(el, { target: { value: v } });

function form(over: Omit<Partial<LinkFormProps>, "value"> & { value?: Partial<LinkFormProps["value"]> } = {}) {
  const p = {
    services: { searchPages: vi.fn(async () => []) } as unknown as DocServices,
    onApply: vi.fn(),
    onCancel: vi.fn(),
    onRemove: vi.fn(),
    fetchTitle: vi.fn(async () => null),
    ...over,
    value: { text: "", href: "", existing: false, bare: false, ...over.value },
  };
  const r = render(<LinkForm {...p} />);
  cleanup.push(() => r.unmount());
  const [url, text] = Array.from(r.container.querySelectorAll("input"));
  const add = () => fireEvent.click(r.getByText("Add link"));
  return { r, p, url, text, set, add };
}

const mark = (el: HTMLInputElement) => el.labels?.[0]?.querySelector(".ui-field__mark")?.textContent;

describe("the link form's fields", () => {
  it("Link says Required and Text Optional; with the URL in Text, Link turns Optional; an empty Link is refused", () => {
    const f = form();
    expect(unmarkedFields(f.r.container)).toEqual([]);
    expect([mark(f.url!), mark(f.text!)]).toEqual(["Required", "Optional"]);
    expect(f.url!.getAttribute("aria-required")).toBe("true");
    f.add();
    expect(f.p.onApply).not.toHaveBeenCalled();
    expect(f.r.getByRole("alert").textContent).toBe("Enter a link or search for a page");
    f.set(f.text!, "https://example.com/a");
    expect(mark(f.url!)).toBe("Optional");
    expect(f.url!.hasAttribute("aria-required")).toBe(false);
    expect(f.r.queryByRole("alert")).toBeNull();
    f.add();
    expect(f.p.onApply).toHaveBeenCalledWith(expect.objectContaining({ kind: "link", text: "" }));
  });
});

describe("the link form refuses credentials without echoing them", () => {
  it.each([CRED, `alice:${SECRET}@host.example.com/x`, `alice:${SECRET}@intranet`])("typed in Link: %s", async (typed) => {
    const f = form({ value: { text: "Quarterly report" } });
    f.set(f.url!, typed);
    f.add();
    expect(f.p.onApply).not.toHaveBeenCalled();
    expect(f.r.getByRole("alert").textContent).toBe(USERINFO_ERROR);
    expect(f.url!.value).toBe("");
    expect(f.url!.getAttribute("aria-invalid")).toBe("true");
    expect(f.text!.value).toBe("Quarterly report");
    await wait(200);
    expect(f.p.services.searchPages).not.toHaveBeenCalled();
    expect(echoes()).toEqual([]);
  });

  it("a URL typed into Text with Link empty is refused and leaves Text", () => {
    const f = form();
    f.set(f.text!, CRED);
    f.add();
    expect(f.r.getByRole("alert").textContent).toBe(USERINFO_ERROR);
    expect([f.url!.value, f.text!.value]).toEqual(["", ""]);
    expect(echoes()).toEqual([]);
  });

  it("Use page title never fetches it", () => {
    const f = form();
    f.set(f.url!, CRED);
    fireEvent.click(f.r.getByText("Use page title"));
    expect(f.p.fetchTitle).not.toHaveBeenCalled();
    expect(f.r.getByRole("alert").textContent).toBe(USERINFO_ERROR);
    expect(echoes()).toEqual([]);
  });

  it("opened refused: the error is up, Link is empty; '@' in a path or query is still a link", () => {
    const f = form({ value: { refused: true, text: "brave" } });
    expect(f.r.getByRole("alert").textContent).toBe(USERINFO_ERROR);
    expect(f.url!.value).toBe("");
    f.set(f.url!, "https://host.example.com/@alice?u=a@b.c");
    f.add();
    expect(f.p.onApply).toHaveBeenCalledWith({ kind: "link", text: "brave", href: "https://host.example.com/@alice?u=a@b.c" });
  });
});

async function mount(content: Record<string, unknown>[]) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content }, ydoc.getXmlFragment("default"));
  const services = { openLink() {}, searchPages: async () => [], unfurl: async () => null } as unknown as DocServices;
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  cleanup.push(() => r.unmount());
  await until(() => !!r.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")?.editor);
  const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  await wait(50);
  return { r, editor, ydoc };
}
const para = (id: string, text: string, marks?: unknown[]) => ({ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });
async function paste(editor: Editor, data: Record<string, string>) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [], items: [] } });
  await act(async () => void editor.view.dom.dispatchEvent(e));
  await wait(120);
}
const links = (editor: Editor) => {
  const out: string[] = [];
  editor.state.doc.descendants((n) => void n.marks.forEach((m) => m.type.name === "link" && out.push(String(m.attrs.href))));
  return out;
};
const formOpen = () => !!document.querySelector(".os-fmt-formpop");

describe("pasting and typing in the editor", () => {
  it.each([CRED, `postgres://alice:${SECRET}@db.internal:5432/app`])("with no selection a paste is text, verbatim and unlinked: %s", async (url) => {
    const { editor } = await mount([para("p1aaaaaaaa", "see ")]);
    editor.commands.setTextSelection(5);
    await paste(editor, { "text/plain": url });
    expect(editor.state.doc.textContent).toBe(`see ${url}`);
    expect([links(editor), formOpen(), echoes()]).toEqual([[], false, []]);
  });

  it("in a code block and in inline code a paste is verbatim", async () => {
    const { editor } = await mount([
      { type: "codeBlock", attrs: { blockId: "c1aaaaaaaa", language: null }, content: [{ type: "text", text: "url = " }] },
      para("p2aaaaaaaa", "run x", [{ type: "code" }]),
    ]);
    editor.commands.setTextSelection(7);
    await paste(editor, { "text/plain": CRED });
    const start = editor.state.doc.child(0).nodeSize + 1;
    editor.commands.setTextSelection({ from: start + 4, to: start + 5 });
    await paste(editor, { "text/plain": CRED });
    expect(editor.state.doc.child(0).textContent).toBe(`url = ${CRED}`);
    expect(editor.state.doc.child(1).textContent).toBe(`run ${CRED}`);
    expect([links(editor), formOpen(), echoes()]).toEqual([[], false, []]);
  });

  it("over a selection it keeps the words and opens the form refused, with nothing to echo", async () => {
    const { editor, ydoc } = await mount([para("p1aaaaaaaa", "hello brave new world")]);
    const before = Y.encodeStateVector(ydoc).toString();
    editor.commands.setTextSelection({ from: 7, to: 12 });
    await paste(editor, { "text/plain": CRED });
    expect(await until(formOpen)).toBe(true);
    expect(editor.state.doc.textContent).toBe("hello brave new world");
    expect([editor.state.selection.from, editor.state.selection.to]).toEqual([7, 12]);
    expect(Y.encodeStateVector(ydoc).toString()).toBe(before);
    expect(document.querySelector(".os-fmt-formpop [role=alert]")?.textContent).toBe(USERINFO_ERROR);
    expect(document.querySelector<HTMLInputElement>(".os-fmt-formpop input")?.value).toBe("");
    expect(echoes()).toEqual([]);
  });

  it("over a selection, a non-link URL with credentials is text as before", async () => {
    const { editor } = await mount([para("p1aaaaaaaa", "dsn: HERE")]);
    editor.commands.setTextSelection({ from: 6, to: 10 });
    await paste(editor, { "text/plain": `postgres://alice:${SECRET}@db/app` });
    expect(editor.state.doc.textContent).toBe(`dsn: postgres://alice:${SECRET}@db/app`);
    expect([links(editor), formOpen()]).toEqual([[], false]);
  });

  it.each(["Quarterly report", CRED])("pasted HTML <a> with credentials keeps its visible text exactly: %s", async (visible) => {
    const { editor } = await mount([para("p1aaaaaaaa", "x")]);
    editor.commands.setTextSelection(2);
    await paste(editor, { "text/html": `<p>See <a href="${CRED}">${visible}</a> now</p>`, "text/plain": `See ${visible} now` });
    await until(() => editor.state.doc.textContent.includes("now"));
    expect(editor.state.doc.textContent).toContain(`See ${visible} now`);
    expect([links(editor), echoes()]).toEqual([[], []]);
  });

  it("pasted markdown with such a link keeps its text and formatting (the content check never drops the paste)", async () => {
    const { editor } = await mount([para("p1aaaaaaaa", "x")]);
    editor.commands.setTextSelection(2);
    await paste(editor, { "text/plain": `see [the docs](${CRED}) and **this**\n\n- one\n- two` });
    await until(() => editor.state.doc.textContent.includes("two"));
    expect(editor.state.doc.textContent).toBe("xsee the docs and thisonetwo");
    expect([links(editor), echoes()]).toEqual([[], []]);
  });

  it("typing it never autolinks it, and keeps every character", async () => {
    const { editor } = await mount([para("p1aaaaaaaa", "x")]);
    editor.commands.setTextSelection(2);
    for (const ch of ` ${CRED} done`) editor.view.dispatch(editor.state.tr.insertText(ch));
    expect(editor.state.doc.textContent).toBe(`x ${CRED} done`);
    expect([links(editor), echoes()]).toEqual([[], []]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
