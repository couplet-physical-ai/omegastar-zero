// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { CATALOG } from "./catalog";
import { offeredItems, slashEntries, slashResults } from "./menu";
import { pickItem } from "./run";
import { fakeCommands, makeEditor, memoryRecent, press, settle, slashState, typeText } from "./testkit";
import type { OsCommand } from "../commands";

const item = (id: string) => CATALOG.find((entry) => entry.id === id)!;

/** A stand-in editor that records the chain and command calls the slash menu makes. */
function fakeEditor(cmds: Partial<Record<OsCommand, boolean>>, text = "/pa") {
  const log: unknown[][] = [];
  const chain = (): unknown => {
    const proxy: unknown = new Proxy({}, {
      get: (_t, name: string) => (name === "run" ? () => (log.push(["run"]), true) : (...args: unknown[]) => (log.push([name, ...args]), proxy)),
    });
    return proxy;
  };
  const commands = Object.fromEntries(Object.entries(cmds).map(([k, ok]) => [k, (...a: unknown[]) => (log.push([k, ...a]), ok)]));
  const editor = { state: { doc: { textBetween: () => text } }, commands, chain, isActive: () => false };
  return { editor: editor as unknown as Editor, log };
}

describe("dispatch to feature commands (fake editor)", () => {
  const range = { from: 1, to: 4 };

  it("deletes /query, then runs the owner's command with the agreed arguments", () => {
    const cases: [string, OsCommand, unknown[]][] = [
      ["panel-warning", "osInsertPanel", ["warning"]],
      ["columns3", "osInsertColumns", [3]],
      ["embed-figma", "osInsertEmbed", [undefined, { provider: "figma" }]],
      ["table", "osInsertTable", []],
      ["codeBlock", "osInsertCodeBlock", []],
      ["image", "osInsertImage", []],
      ["mention", "osInsertMention", []],
      ["toc", "osInsertToc", []],
    ];
    for (const [id, cmd, args] of cases) {
      const { editor, log } = fakeEditor({ [cmd]: true });
      expect(pickItem(editor, range, item(id))).toBe(true);
      expect(log).toEqual([["focus"], ["deleteRange", range], ["run"], [cmd, ...args]]);
    }
  });

  it("puts /query back when the command refuses", () => {
    const { editor, log } = fakeEditor({ osInsertPanel: false }, "/pa");
    expect(pickItem(editor, range, item("panel-info"))).toBe(false);
    expect(log.slice(3)).toEqual([["osInsertPanel", "info"], ["insertContentAt", 1, { type: "text", text: "/pa" }], ["run"]]);
  });

  it("uses the built-in chain when the owner's command is not registered", () => {
    const { editor, log } = fakeEditor({});
    expect(pickItem(editor, range, item("table"))).toBe(true);
    expect(log).toEqual([["focus"], ["deleteRange", range], ["insertTable", { rows: 3, cols: 3, withHeaderRow: true }], ["run"]]);
  });
});

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

const para = (text?: string) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const doc = (...content: unknown[]) => ({ type: "doc", content }) as never;
const names = (ed: Editor) => offeredItems(ed).map((entry) => entry.id);

describe("what the menu offers (real editor)", () => {
  it("hides items until their command is registered, then lights them up", () => {
    editor = makeEditor();
    expect(names(editor)).toEqual(expect.arrayContaining(["paragraph", "heading1", "heading6", "bulletList", "taskList", "quote", "codeBlock", "divider", "table"]));
    expect(names(editor)).not.toContain("panel-info");
    expect(names(editor)).not.toContain("embed-youtube");
    editor.destroy();
    editor = makeEditor({ extra: [fakeCommands(["osInsertPanel", "osInsertEmbed", "osInsertDecision"], [])] });
    expect(names(editor)).toEqual(expect.arrayContaining(["panel-info", "panel-success", "embed-youtube", "embed-figma", "decision"]));
    expect(names(editor)).not.toContain("mention");
  });

  it("offers columns only at the top level and no table inside a table", () => {
    editor = makeEditor({ extra: [fakeCommands(["osInsertColumns"], [])], content: doc({ type: "bulletList", content: [{ type: "listItem", content: [para("a")] }] }) });
    editor.commands.setTextSelection(3);
    expect(names(editor)).not.toContain("columns2");
    editor.destroy();
    editor = makeEditor({ extra: [fakeCommands(["osInsertColumns"], [])] });
    expect(names(editor)).toContain("columns2");
    editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: false });
    expect(editor.isActive("table")).toBe(true);
    expect(names(editor)).not.toContain("table");
  });

  it("says why a named block can't go here, and no keyword match stands in for it", async () => {
    editor = makeEditor({ extra: [fakeCommands(["osInsertColumns"], [])], content: doc({ type: "bulletList", content: [{ type: "listItem", content: [para("a ")] }] }) });
    editor.commands.setTextSelection(5);
    typeText(editor, "/columns");
    await settle();
    expect(slashState()?.items.map((r) => r.key)).toEqual([]);
    expect(slashState()?.empty).toBe("Columns can't go inside a list");
    expect(slashState()?.footer).toBeUndefined();
    editor.destroy();
    editor = makeEditor();
    editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: false });
    const inTable = slashResults("table", editor, memoryRecent());
    expect(inTable.note).toBe("Tables can't go inside a table");
    expect(inTable.items.map((r) => r.key)).not.toContain("table");
    expect(slashResults("heading", editor, memoryRecent()).note).toBeNull();
  });

  it("shows Recent first for an empty query, then every group in order", () => {
    editor = makeEditor();
    const rows = slashEntries("", editor, memoryRecent(["divider", "panel-info", "heading2"]));
    expect(rows.slice(0, 2).map((r) => [r.group, r.key])).toEqual([["Recent", "recent:divider"], ["Recent", "recent:heading2"]]);
    const groups = [...new Set(rows.map((r) => r.group))];
    expect(groups).toEqual(["Recent", "Basic", "Lists"]);
    expect(slashEntries("head", editor, memoryRecent()).every((r) => r.group === undefined)).toBe(true);
  });
});

describe("picking (real editor)", () => {
  it("Enter turns the line into the block and remembers the pick", async () => {
    const recent = memoryRecent();
    editor = makeEditor({ recent, content: doc(para("Intro")) });
    editor.commands.setTextSelection(6);
    typeText(editor, " /h2");
    await settle();
    expect(slashState()?.items[0]!.key).toBe("heading2");
    press(editor, "Enter");
    await settle();
    expect(editor.state.doc.firstChild?.type.name).toBe("heading");
    expect(editor.state.doc.firstChild?.attrs.level).toBe(2);
    expect(editor.state.doc.firstChild?.textContent).toBe("Intro ");
    expect(recent.ids).toEqual(["heading2"]);
    expect(slashState()).toBeNull();
  });

  it("built-ins: lists, divider, code block and the table fallback", async () => {
    const pick = async (q: string, id: string) => {
      editor?.destroy();
      editor = makeEditor();
      typeText(editor, `/${q}`);
      await settle();
      const row = slashState()!.items.find((r) => r.key === id)!;
      slashState()!.pick(row);
      await settle();
      return editor.state.doc;
    };
    expect((await pick("bul", "bulletList")).firstChild?.type.name).toBe("bulletList");
    expect((await pick("todo", "taskList")).firstChild?.type.name).toBe("taskList");
    expect((await pick("div", "divider")).firstChild?.type.name).toBe("horizontalRule");
    expect((await pick("code", "codeBlock")).firstChild?.type.name).toBe("codeBlock");
    const table = (await pick("table", "table")).firstChild!;
    expect([table.type.name, table.childCount, table.firstChild?.firstChild?.type.name]).toEqual(["table", 3, "tableHeader"]);
    expect(editor!.state.doc.textContent).toBe("");
  });

  it("runs the owner's command once, after /query is gone", async () => {
    const calls: unknown[][] = [];
    editor = makeEditor({ extra: [fakeCommands(["osInsertPanel"], calls)] });
    typeText(editor, "/warn");
    await settle();
    expect(slashState()?.items[0]!.key).toBe("panel-warning");
    press(editor, "Tab");
    expect(calls).toEqual([["osInsertPanel", "warning"]]);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("is one undo step: undo brings /query back", async () => {
    const ydoc = new Y.Doc();
    editor = makeEditor({ ydoc });
    typeText(editor, "/hea");
    await settle();
    press(editor, "Enter");
    expect(editor.state.doc.firstChild?.type.name).toBe("heading");
    editor.commands.undo();
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(editor.state.doc.textContent).toBe("/hea");
  });
});
