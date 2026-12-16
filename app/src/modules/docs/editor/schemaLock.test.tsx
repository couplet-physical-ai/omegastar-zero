// @vitest-environment jsdom
// Content a newer client wrote that this schema cannot build: DocEditor stops writing, shows the page through
// DocStatic from the live Y.Doc (the unknown parts as placeholders, others' edits arriving live), tells the host
// what it met, and goes live again once the content fits, without reverting anything.
import "./testing/setup";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment, ySyncPluginKey } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import { DocEditor, preloadDocEditor } from "./DocEditor";
import { pmSchema } from "../schema/pm";
import type { DocServices, SchemaMismatchInfo } from "./types";

const PEER = "peer";
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const start = {
  type: "doc",
  content: [
    { type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "one" }] },
    { type: "paragraph", attrs: { blockId: "p2aaaaaaaa" }, content: [{ type: "text", text: "two" }] },
  ],
};
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function until(ok: () => boolean, ms = 10000) {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await wait(25);
  return ok();
}

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
});

function mount(seed: (ydoc: Y.Doc) => void = () => {}) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), start, ydoc.getXmlFragment("default"));
  seed(ydoc);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  ydoc.on("update", (u: Uint8Array, origin: unknown) => origin !== PEER && Y.applyUpdate(peer, u, PEER));
  const calls: { info: SchemaMismatchInfo }[] = [];
  let recovered = 0;
  let own = 0;
  ydoc.on("update", (_u: Uint8Array, origin: unknown) => void (origin === ySyncPluginKey && (own += 1)));
  const r = render(
    <DocEditor ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={{} as DocServices} toolbar={false}
      onSchemaMismatch={(_e, info) => void calls.push({ info })} onSchemaRecovered={() => void (recovered += 1)} />,
  );
  cleanup.push(() => r.unmount());
  const fromPeer = (f: (frag: Y.XmlFragment) => void) => {
    f(peer.getXmlFragment("default"));
    act(() => Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc)), PEER));
  };
  const editor = () => (r.container.querySelector(".os-doc-live .ProseMirror") as unknown as { editor?: Editor } | null)?.editor ?? null;
  return { ydoc, r, calls, fromPeer, editor, recovered: () => recovered, writes: () => own };
}

const widget = () => {
  const el = new Y.XmlElement("futureWidget");
  el.setAttribute("blockId", "fw1aaaaaaa");
  el.insert(0, [new Y.XmlText("HIDDEN")]);
  return el;
};
const para = (frag: Y.XmlFragment, i: number) => (frag.get(i) as Y.XmlElement).get(0) as Y.XmlText;

describe("schema lock in DocEditor", { timeout: 30000 }, () => {
  beforeAll(() => preloadDocEditor(), 30000);

  it("mid-session: static and live while locked, the host told what and how much, live again when it fits", async () => {
    const m = mount();
    expect(await until(() => !!m.editor()?.isEditable)).toBe(true);
    m.fromPeer((f) => f.insert(1, [widget()]));
    expect(await until(() => m.calls.length > 0 && !m.r.container.querySelector(".os-doc-live"))).toBe(true);
    expect(m.calls[0]!.info).toEqual({ nodes: ["futureWidget"], marks: [], count: 1 });
    const body = () => m.r.container.querySelector("[data-static] .os-doc-body")!;
    expect(await until(() => !!body().querySelector("div.os-unknown"))).toBe(true);
    expect(body().textContent).not.toContain("HIDDEN");

    m.fromPeer((f) => para(f, 2).insert(3, " (peer)"));
    expect(await until(() => body().textContent!.includes("two (peer)"))).toBe(true);
    m.fromPeer((f) => para(f, 0).format(0, 3, { futureMark: { v: 1 } }));
    expect(await until(() => m.calls.length > 1)).toBe(true);
    expect(m.calls.at(-1)!.info).toEqual({ nodes: ["futureWidget"], marks: ["futureMark"], count: 2 });

    m.fromPeer((f) => (f.delete(1, 1), para(f, 0).format(0, 3, { futureMark: null })));
    expect(await until(() => m.recovered() === 1 && !!m.editor()?.isEditable)).toBe(true);
    const ed = m.editor()!;
    expect(ed.state.doc.textContent).toBe("onetwo (peer)");
    expect(m.writes()).toBe(0);
    act(() => {
      ed.commands.focus("end");
      ed.view.dispatch(ed.state.tr.insertText("!"));
    });
    await wait(50);
    expect(m.ydoc.getXmlFragment("default").toJSON()).toContain("two (peer)!");
  });

  it("on load: content that does not fit never gets an editable editor and nothing is written", async () => {
    const m = mount((ydoc) => ydoc.getXmlFragment("default").insert(1, [widget()]));
    expect(await until(() => m.calls.length > 0)).toBe(true);
    expect(await until(() => !m.r.container.querySelector(".os-doc-live") && !!m.r.container.querySelector("div.os-unknown"))).toBe(true);
    await wait(300);
    expect(m.writes()).toBe(0);
    expect(m.ydoc.getXmlFragment("default").toArray().map((x) => (x as Y.XmlElement).nodeName)).toEqual(["paragraph", "futureWidget", "paragraph"]);
  });
});

/** `levels` blockquotes, one inside the next, around a paragraph: built one level per insert (no deep prelim). */
function deepChain(frag: Y.XmlFragment, levels: number, at = frag.length) {
  frag.doc!.transact(() => chain(frag, levels, at));
}
function chain(frag: Y.XmlFragment, levels: number, at: number) {
  const top = new Y.XmlElement("blockquote");
  frag.insert(at, [top]);
  let cur = top;
  for (let i = 1; i < levels; i += 1) {
    const next = new Y.XmlElement("blockquote");
    cur.insert(0, [next]);
    cur = next;
  }
  const p = new Y.XmlElement("paragraph");
  cur.insert(0, [p]);
  p.insert(0, [new Y.XmlText("DEEP")]);
}

describe("content nested too deeply (a client floor under the server's 64-level bound)", { timeout: 60000 }, () => {
  beforeAll(() => preloadDocEditor(), 30000);

  it("reading it never recurses past MAX_Y_DEPTH: JSON and the problem check return, the check names it", async () => {
    const ydoc = new Y.Doc();
    deepChain(ydoc.getXmlFragment("default"), 3000);
    const { yFragmentToJSON, MAX_Y_DEPTH, TOO_DEEP } = await import("../schema/yjson");
    const { fragmentProblem } = await import("./impl/schemaCheck");
    const t0 = performance.now();
    let n = yFragmentToJSON(ydoc.getXmlFragment("default")) as { type: string; content?: unknown[] };
    let depth = 0;
    while (n.content?.length) [n, depth] = [n.content[0] as typeof n, depth + 1];
    expect([n.type, depth]).toEqual([TOO_DEEP, MAX_Y_DEPTH + 1]);
    expect(fragmentProblem(ydoc.getXmlFragment("default"))).toEqual({ nodes: [TOO_DEEP], marks: [], count: 1 });
    expect(performance.now() - t0).toBeLessThan(2000);
    const ok = new Y.Doc();
    deepChain(ok.getXmlFragment("default"), 60);
    expect(fragmentProblem(ok.getXmlFragment("default"))).toBeNull();
  });

  it("on load: locked, shown as too deep, nothing written, the rest of the page shown", async () => {
    const m = mount((ydoc) => deepChain(ydoc.getXmlFragment("default"), 2500, 1));
    expect(await until(() => m.calls.length > 0)).toBe(true);
    expect(m.calls[0]!.info.nodes).toEqual(["nestedTooDeep"]);
    const body = () => m.r.container.querySelector("[data-static] .os-doc-body");
    expect(await until(() => !m.r.container.querySelector(".os-doc-live") && !!body()?.textContent?.includes("Content nested too deeply to show"))).toBe(true);
    expect(body()!.textContent).toMatch(/one.*two/s);
    await wait(200);
    expect(m.writes()).toBe(0);
  });

  it("from a peer while live: locked the same way, the tab keeps working, live again once it is gone", async () => {
    const m = mount();
    expect(await until(() => !!m.editor()?.isEditable)).toBe(true);
    // 2500 levels: past y-sync's own recursion limit in this runtime, under Yjs's (its gc of a deleted chain recurses).
    m.fromPeer((f) => deepChain(f, 2500, 1));
    expect(await until(() => m.calls.length > 0 && !m.r.container.querySelector(".os-doc-live"))).toBe(true);
    expect(m.calls.at(-1)!.info.nodes).toEqual(["nestedTooDeep"]);
    m.fromPeer((f) => para(f, 0).insert(3, " (peer)"));
    expect(await until(() => !!m.r.container.querySelector("[data-static] .os-doc-body")?.textContent?.includes("one (peer)"))).toBe(true);
    m.fromPeer((f) => f.delete(1, 1));
    expect(await until(() => m.recovered() === 1 && !!m.editor()?.isEditable)).toBe(true);
    expect(m.editor()!.state.doc.textContent).toBe("one (peer)two");
    expect(m.writes()).toBe(0);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
