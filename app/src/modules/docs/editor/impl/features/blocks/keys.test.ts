// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { doc, makeEditor, p, press, shape, type } from "./testkit";
import { sheetRows } from "./ShortcutSheet";
import { TURN_INTO } from "./BlockMenu";
import { CATALOG } from "../slash/catalog";
import { rank } from "../slash/rank";
import { BLOCKS } from "../format/toolbar/specs";
import { shortcut } from "../../../ui/shortcuts";

let editor: Editor;
afterEach(() => editor?.destroy());

const top = (e: Editor) => (shape(e) as { content: { type: string }[] }).content.map((n) => n.type);
const row = (id: string, canComment = true) => sheetRows({ canComment }).find((s) => s.id === id);

describe("keys the sheet promises", () => {
  it("Mod-Shift-B makes a bulleted list (Confluence), never a quote", async () => {
    ({ editor } = await makeEditor(doc(p("one"))));
    editor.commands.focus("end");
    expect(press(editor, "b", "Mod-Shift")).toBe(true);
    expect(top(editor)[0]).toBe("bulletList");
    expect(press(editor, "b", "Mod-Shift")).toBe(true);
    expect(top(editor)[0]).toBe("paragraph");
  });

  it("makes a quote the way the sheet says: > and a space", async () => {
    ({ editor } = await makeEditor(doc(p())));
    editor.commands.focus("start");
    type(editor, "> ");
    expect(top(editor)[0]).toBe("blockquote");
  });

  it("lists every bound key, says why a familiar one is missing, and lists comments only when the host takes them", () => {
    expect(row("bullets")?.keys).toContain("Mod-Shift-b");
    expect(row("quote")?.keys).not.toContain("Mod-Shift-b");
    expect(row("quote")?.note).toBeTruthy();
    expect(row("alignCenter")?.note).toBeTruthy();
    expect(row("alignJustify")?.keys).toEqual(["Mod-Shift-j"]);
    expect(row("comment", false)).toBeUndefined();
    expect(row("comment", true)?.keys).toEqual(["Mod-Alt-m"]);
  });
});

describe("block names", () => {
  it("calls the plain block Normal text everywhere, and /paragraph and /text still find it", () => {
    const names = [CATALOG.find((i) => i.id === "paragraph")?.label, TURN_INTO.find((o) => o.key === "paragraph")?.label, BLOCKS.find((b) => b.id === "p")?.label, shortcut("p")?.label];
    expect(new Set(names)).toEqual(new Set(["Normal text"]));
    expect(rank("paragraph", CATALOG, [])[0]?.id).toBe("paragraph");
    expect(rank("text", CATALOG, [])[0]?.id).toBe("paragraph");
  });
});
