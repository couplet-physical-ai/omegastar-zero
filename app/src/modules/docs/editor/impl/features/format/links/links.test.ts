// @vitest-environment jsdom
import "../../../../testing/setup";
import { setOwnHosts } from "../../../../../host/site";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { doc, flush, link, makeEditor, marksOf, para, text } from "../testkit";
import { linkifySegments } from "./linkify";
import { pendingEntries } from "./smart";
import { isBareLinkText, linkLabel, normalizeHref, pageRefOf } from "./url";

const noop = () => {};

const PAGE = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((fn) => fn());
  cleanup = [];
});

function setup(o: Parameters<typeof makeEditor>[0]) {
  const made = makeEditor(o);
  cleanup.push(made.destroy);
  return made;
}

const hrefOf = (marks: Record<string, unknown>[]) => (marks.find((m) => m.type === "link")?.attrs as { href?: string } | undefined)?.href;

describe("url helpers", () => {
  it("normalizes what people type", () => {
    expect(normalizeHref("example.com/x")).toBe("https://example.com/x");
    expect(normalizeHref("https://a.example/b")).toBe("https://a.example/b");
    expect(normalizeHref("ada@example.com")).toBe("mailto:ada@example.com");
    expect(normalizeHref("hello")).toBeNull();
    expect(normalizeHref("javascript:alert(1)")).toBeNull();
  });
  it("labels and bare text", () => {
    expect(linkLabel("https://www.github.com/acme/rocket/?x=1#y")).toBe("github.com/acme/rocket");
    expect(isBareLinkText("https://a.example/x/", "https://a.example/x")).toBe(true);
    expect(isBareLinkText("the deck", "https://a.example/x")).toBe(false);
  });
  it("recognizes Docs page URLs on this server (and their block anchors)", () => {
    setOwnHosts(["docs.example.com"]);
    expect(pageRefOf(`https://docs.example.com/app/docs/ENG/${PAGE}#h-abcdef1234`)).toEqual({ pageId: PAGE, targetBlockId: "abcdef1234", anchor: "h-abcdef1234" });
    expect(pageRefOf(`https://docs.example.com/d/${PAGE}`)?.pageId).toBe(PAGE);
    expect(pageRefOf(`https://docs.example.com/docs/pages/${PAGE}#b-abcdef1234`)?.targetBlockId).toBe("abcdef1234");
    expect(pageRefOf(`https://docs.example.com/docs/d/${PAGE}`)?.pageId).toBe(PAGE);
    expect(pageRefOf(`https://elsewhere.example.org/docs/pages/${PAGE}`)).toBeNull();
    expect(pageRefOf(`omegastar://docs/ENG/${PAGE}`)?.pageId).toBe(PAGE);
    expect(pageRefOf(`https://evil.example/d/${PAGE}`)).toBeNull();
  });
  it("keeps sentence punctuation out of URLs", () => {
    expect(linkifySegments("see https://x.example/z.").map((s) => s.text)).toEqual(["see ", "https://x.example/z", "."]);
  });
});

describe("link text/href sync", () => {
  it("a URL-text link follows its text when edited locally", () => {
    const { editor } = setup({ content: doc(para(link("https://a.example.com/x", "https://a.example.com/x"))) });
    editor.view.dispatch(editor.state.tr.insertText("y", 1 + "https://a.example.com/".length));
    expect(hrefOf(marksOf(editor, "/yx"))).toBe("https://a.example.com/yx");
  });
  it("a link with custom text keeps its href", () => {
    const { editor } = setup({ content: doc(para(link("the deck", "https://a.example.com/x"))) });
    editor.view.dispatch(editor.state.tr.insertText("Z", 3));
    expect(hrefOf(marksOf(editor, "thZe"))).toBe("https://a.example.com/x");
  });
  it("collaborators' (Yjs-origin) edits are never re-fitted", () => {
    const { editor } = setup({ content: doc(para(link("https://a.example.com/x", "https://a.example.com/x"))) });
    editor.view.dispatch(editor.state.tr.insertText("y", 1 + "https://a.example.com/".length).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
    expect(hrefOf(marksOf(editor, "/yx"))).toBe("https://a.example.com/x");
  });
});

function collab(unfurl: (url: string) => Promise<unknown>) {
  const ydoc = new Y.Doc();
  const made = setup({ ydoc, content: doc(para()), services: { unfurl: unfurl as never } });
  made.editor.commands.setTextSelection(1);
  return { ...made, ydoc };
}

const plain = (e: ReturnType<typeof makeEditor>["editor"]) => e.state.doc.textContent;

describe("smart links", () => {
  it("label → title is one undo step of its own; undo/redo never start a lookup", async () => {
    let answer: (v: unknown) => void = noop;
    const unfurl = vi.fn(() => new Promise((r) => (answer = r)));
    const { editor } = collab(unfurl);
    editor.view.pasteText("https://github.com/acme/rocket");
    expect(plain(editor)).toBe("github.com/acme/rocket");
    expect(hrefOf(marksOf(editor, "github"))).toBe("https://github.com/acme/rocket");
    expect(pendingEntries(editor.state)).toHaveLength(1);
    expect(unfurl).toHaveBeenCalledTimes(1);
    answer({ title: "Rocket: fast things" });
    await flush();
    await flush();
    expect(plain(editor)).toBe("Rocket: fast things");
    expect(hrefOf(marksOf(editor, "Rocket"))).toBe("https://github.com/acme/rocket");
    editor.commands.undo();
    expect(plain(editor)).toBe("github.com/acme/rocket");
    editor.commands.undo();
    expect(plain(editor)).toBe("");
    editor.commands.redo();
    expect(plain(editor)).toBe("github.com/acme/rocket");
    editor.commands.redo();
    expect(plain(editor)).toBe("Rocket: fast things");
    expect(unfurl).toHaveBeenCalledTimes(1);
  });

  it("titles at most 20 links per paste, at most 5 lookups in flight", async () => {
    const unfurl = vi.fn(() => new Promise(() => {}));
    const { editor } = collab(unfurl);
    editor.view.pasteText(Array.from({ length: 25 }, (_, i) => `https://site${i}.example.com/p`).join(" "));
    expect(pendingEntries(editor.state)).toHaveLength(20);
    expect(plain(editor)).toContain("https://site24.example.com/p");
    expect(unfurl).toHaveBeenCalledTimes(5);
  });

  it("a Docs page URL becomes a page link chip; other links to this server stay bare (no lookup)", () => {
    setOwnHosts(["docs.example.com"]);
    const unfurl = vi.fn(async () => ({ title: "Secret" }));
    const { editor } = collab(unfurl);
    editor.view.pasteText(`https://docs.example.com/app/docs/ENG/${PAGE}#b-blockid123 and https://tasks.docs.example.com/board/1`);
    const json = JSON.stringify(editor.getJSON());
    expect(json).toContain(`"pageId":"${PAGE}"`);
    expect(json).toContain(`"targetBlockId":"blockid123"`);
    expect(plain(editor)).toContain("https://tasks.docs.example.com/board/1");
    expect(unfurl).not.toHaveBeenCalled();
  });

  it("a collaborator's bare URL is neither titled nor autolinked here", async () => {
    const unfurl = vi.fn(async () => ({ title: "Remote" }));
    const { editor, ydoc } = collab(unfurl);
    const frag = ydoc.getXmlFragment("default");
    ydoc.transact(() => {
      const p = new Y.XmlElement("paragraph");
      const t = new Y.XmlText();
      t.insert(0, "https://remote.example.com/x", { link: { href: "https://remote.example.com/x" } });
      t.insert(t.length, " typed https://other.example.com/y ");
      p.insert(0, [t]);
      frag.push([p]);
    }, "remote");
    await flush();
    expect(plain(editor)).toContain("https://remote.example.com/x");
    expect(marksOf(editor, "other.example")).toEqual([]);
    expect(unfurl).not.toHaveBeenCalled();
  });

  it("typing a URL then a space makes a smart link", async () => {
    const unfurl = vi.fn(async () => ({ title: "Example page" }));
    const { editor } = collab(unfurl);
    editor.commands.insertContent("see https://example.com/page");
    editor.commands.insertContent(" ");
    await flush();
    await flush();
    expect(plain(editor)).toBe("see Example page ");
    expect(marksOf(editor, " ").length).toBe(0);
  });
});

describe("plain text helper", () => {
  it("text() builds marks", () => expect(text("a", [{ type: "bold" }]).marks).toHaveLength(1));
});
