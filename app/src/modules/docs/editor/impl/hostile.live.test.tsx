// @vitest-environment jsdom
// The live editor renders a peer's raw Yjs attrs (y-prosemirror copies them onto nodes without validation): toDOM,
// React node views and DOM views must paint no injected CSS, fetch no third party, never crash and stay bounded.
import "../testing/setup";
import { Component, type ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import { DocEditor, preloadDocEditor } from "../DocEditor";
import { pmSchema } from "../../schema/pm";
import { markAttrs, nodeAttrs } from "../../schema/check";
import { MAX_COLUMNS } from "../tableDom";
import { COLUMN, fetches, injectionDoc, LEAK, LOOKUP_KEYS, lookupDoc, OBJ, OVERLAY, positioned, thirdParty, wrongTypesDoc } from "../static/hostile";
import type { DocServices } from "../types";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async () => ({ svg: "<svg></svg>" }) } }));

const services = {
  unfurl: async () => null,
  fileUrl: (ref: { src?: string | null }) => (ref.src ? `/proxy?u=${encodeURIComponent(ref.src)}` : null),
  resolvePage: async () => ({ noAccess: true }),
  openLink: () => {},
} as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const start = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p0aaaaaaaa" }, content: [{ type: "text", text: "start" }] }] };

class Boundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { error: e.message };
  }
  render() {
    return this.state.error ? <p data-crashed="">{this.state.error}</p> : this.props.children;
  }
}

const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 10000): Promise<boolean> {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(25);
  return ok();
}

type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string };

/** JSON written straight into Yjs with no schema check, as any client or script with edit access can. */
function toY(n: J): Y.XmlElement {
  const el = new Y.XmlElement(n.type);
  for (const [k, v] of Object.entries(n.attrs ?? {})) if (v !== null && v !== undefined) el.setAttribute(k, v as string);
  el.insert(0, (n.content ?? []).map((c) => (c.type === "text" ? textY(c) : toY(c))));
  return el;
}

function textY(n: J): Y.XmlText {
  const t = new Y.XmlText();
  t.insert(0, n.text ?? "", Object.fromEntries((n.marks ?? []).map((m) => [m.type, m.attrs ?? {}])));
  return t;
}

const peerBlocks = (doc: J): Y.XmlElement[] => (doc.content ?? []).map(toY);

/** Raw attrs a peer sets with setAttribute / format, bypassing prosemirrorJSONToYXmlFragment's own handling. */
function rawAttrs(frag: Y.XmlFragment) {
  const el = (i: number) => frag.get(i) as Y.XmlElement;
  el(1).setAttribute("textAlign", OVERLAY);
  (el(3).get(0) as Y.XmlElement).setAttribute("width", COLUMN);
  const cell = (el(4).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  cell.setAttribute("colspan", 200000 as unknown as string);
  (el(9).get(0) as Y.XmlText).format(0, 3, { highlight: { color: "red; background: url(https://evil.example/f)" } });
}

async function mount(onLock?: () => void) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), start, ydoc.getXmlFragment("default"));
  const r = render(
    <Boundary>
      <DocEditor ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbar={false} onSchemaMismatch={onLock} />
    </Boundary>,
  );
  const live = () => r.container.querySelector<HTMLElement & { editor?: Editor }>(".os-doc-live:not(.os-doc-pending) .ProseMirror");
  expect(await until(() => !!live())).toBe(true);
  return { ydoc, frag: ydoc.getXmlFragment("default"), r, live: () => live()! };
}

function expectClean(root: Element) {
  expect(root.querySelector("[data-crashed]")?.textContent ?? null).toBeNull();
  expect(thirdParty(fetches(root))).toEqual([]);
  expect(positioned(root)).toEqual([]);
  expect(root.innerHTML).not.toMatch(/evil\.example|position|os-doc--full|onmouseover/);
}

afterEach(cleanup);

describe("live editor with a peer's hostile attrs", { timeout: 60000 }, () => {
  beforeAll(() => preloadDocEditor(), 30000);

  it("paints no injected style, clamps a colspan of 200000 to 1000 columns and stays editable", async () => {
    const m = await mount();
    act(() => m.frag.insert(1, peerBlocks(injectionDoc())));
    act(() => rawAttrs(m.frag));
    await wait(100);
    expectClean(m.r.container);
    const view = m.live();
    expect(view.querySelector("p[data-block-id=p1aaaaaaaa]")?.getAttribute("style")).toBeNull();
    expect([...view.querySelectorAll("p")].find((p) => p.textContent === "control")?.getAttribute("style")).toBe("text-align: center;");
    expect(view.querySelector("[data-type=column]")?.getAttribute("style")).toBeNull();
    expect(view.querySelectorAll("col")).toHaveLength(MAX_COLUMNS);
    expect(view.querySelector("td")?.getAttribute("colspan")).toBe("1000");
    expect(view.editor?.getHTML()).not.toMatch(/evil\.example|position/);
    expect(view.editor?.isEditable).toBe(true);
  });

  it("wrong-typed attrs (React children, String(), Number()) crash neither the page nor the sync observer", async () => {
    const m = await mount();
    expect(() => act(() => m.frag.insert(1, peerBlocks(wrongTypesDoc())))).not.toThrow();
    expect(() => act(() => (m.frag.get(0) as Y.XmlElement).setAttribute("indent", OBJ))).not.toThrow();
    expect(() => act(() => ((m.frag.get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 3, { textColor: { color: OBJ } }))).not.toThrow();
    await wait(100);
    expectClean(m.r.container);
    expect(m.live().textContent).toContain("panel2");
    expect(() => m.live().editor?.getHTML()).not.toThrow();
  });

  it("y-sync boundary: the ProseMirror doc never holds a peer's invalid value, nothing is written back, editing works", async () => {
    const m = await mount();
    const editor = m.live().editor!;
    const origins: unknown[] = [];
    m.ydoc.on("update", (_u: Uint8Array, origin: unknown) => void origins.push(origin));
    act(() => m.ydoc.transact(() => m.frag.insert(1, [...peerBlocks(injectionDoc()), ...peerBlocks(wrongTypesDoc())]), "peer"));
    act(() => m.ydoc.transact(() => rawAttrs(m.frag), "peer"));
    await wait(150);
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.every((o) => o === "peer")).toBe(true);
    const bad: string[] = [];
    editor.state.doc.descendants((n) => {
      if (nodeAttrs(n.type.name, n.attrs) !== n.attrs) bad.push(`${n.type.name} ${JSON.stringify(n.attrs)}`);
      for (const mk of n.marks) if (Object.entries(markAttrs(mk.type.name, mk.attrs)).some(([k, v]) => mk.attrs[k] !== v)) bad.push(mk.type.name);
    });
    expect(bad).toEqual([]);
    const code = (m.frag.toArray() as Y.XmlElement[]).find((el) => el.getAttribute("blockId") === "cb2aaaaaaa")!;
    expect(code.getAttribute("language")).toEqual(OBJ);
    act(() => void editor.commands.insertContentAt(1, "typed "));
    await wait(50);
    expect(m.live().textContent).toContain("typed start");
    expect(((m.frag.get(0) as Y.XmlElement).get(0) as Y.XmlText).toString()).toBe("typed start");
    expectClean(m.r.container);
  });

  it("local typing in a node never writes its sanitized attr to Yjs; editing that attr does", async () => {
    const m = await mount();
    const editor = m.live().editor!;
    const code = toY({ type: "codeBlock", attrs: { blockId: "cb9aaaaaaa", language: OBJ, title: { a: 1 }, wrap: "yes" }, content: [{ type: "text", text: "code" }] });
    act(() => m.ydoc.transact(() => m.frag.insert(1, [code]), "peer"));
    await wait(50);
    const origins: unknown[] = [];
    m.ydoc.on("update", (_u: Uint8Array, origin: unknown) => void origins.push(origin));
    let end = 0;
    editor.state.doc.forEach((n, off) => void (n.type.name === "codeBlock" && (end = off + n.nodeSize - 1)));
    act(() => void editor.view.dispatch(editor.state.tr.insertText("X", end)));
    await wait(50);
    expect(origins).toHaveLength(1);
    expect((code.get(0) as Y.XmlText).toString()).toBe("codeX");
    expect([code.getAttribute("language"), code.getAttribute("title"), code.getAttribute("wrap")]).toEqual([OBJ, { a: 1 }, "yes"]);
    act(() => void editor.view.dispatch(editor.state.tr.setNodeAttribute(end - 5, "language", "rust")));
    await wait(50);
    expect(code.getAttribute("language")).toBe("rust");
    expect(code.getAttribute("title")).toEqual({ a: 1 });
    const cell = { type: "tableCell", attrs: { colwidth: [0], background: "url(x)" }, content: [{ type: "paragraph", content: [{ type: "text", text: "c" }] }] };
    act(() => m.ydoc.transact(() => m.frag.insert(1, [toY({ type: "table", attrs: { layout: "wide; x" }, content: [{ type: "tableRow", content: [cell] }] })]), "peer"));
    await wait(50);
    const cellY = ((m.frag.get(1) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    origins.length = 0;
    let inCell = 0;
    editor.state.doc.descendants((n, pos, parent) => void (n.isTextblock && parent?.type.name === "tableCell" && (inCell = pos + n.nodeSize - 1)));
    act(() => void editor.view.dispatch(editor.state.tr.insertText("Y", inCell)));
    await wait(50);
    expect(origins).toHaveLength(1);
    expect([cellY.getAttribute("colwidth"), cellY.getAttribute("background"), (m.frag.get(1) as Y.XmlElement).getAttribute("layout")]).toEqual([[0], "url(x)", "wide; x"]);
  });

  it("lookup-key attrs set to Object.prototype member names never reach a prototype", async () => {
    const m = await mount();
    for (const v of LOOKUP_KEYS) act(() => m.ydoc.transact(() => m.frag.insert(m.frag.length, peerBlocks(lookupDoc(v))), "peer"));
    await wait(150);
    expect(m.r.container.querySelector("[data-crashed]")?.textContent ?? null).toBeNull();
    expect(m.live().innerHTML).not.toMatch(LEAK);
    expect(m.live().querySelectorAll("[data-language=constructor]")).toHaveLength(1);
    act(() => void m.live().editor!.commands.insertContentAt(1, "typed "));
    await wait(50);
    expect(m.live().textContent).toContain("typed start");
  });

  it("an element named like a JS built-in locks the editor and paints the unknown placeholder", async () => {
    const locked: unknown[] = [];
    const m = await mount(() => void locked.push(1));
    act(() => m.frag.insert(1, [new Y.XmlElement("constructor")]));
    await wait(300);
    expect(locked.length).toBeGreaterThan(0);
    expect(m.r.container.querySelector("[data-crashed]")?.textContent ?? null).toBeNull();
  });

  it("paste with data-pm-slice (skips the cleaner) clamps colspan and drops a bad language", async () => {
    const m = await mount();
    const html = '<meta data-pm-slice="0 0 []"><table><tbody><tr><td colspan="50000"><p>x</p></td></tr></tbody></table><pre data-language="x os-doc--full &quot; onmouseover"><code>code</code></pre>';
    act(() => void m.live().editor!.view.pasteHTML(html));
    await wait(50);
    const json = JSON.stringify(m.live().editor!.getJSON());
    expect(json).toContain('"colspan":1000');
    expect(json).toContain('"language":null');
    expect(m.live().querySelectorAll("col").length).toBeLessThanOrEqual(1000);
    expectClean(m.r.container);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
