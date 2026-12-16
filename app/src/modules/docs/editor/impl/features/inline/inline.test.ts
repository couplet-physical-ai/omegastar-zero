// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { runCommand } from "../commands";
import { currentPop } from "./state";
import { todayIso } from "./dates";
import { loadEmoji } from "./emoji";
import { inlineTypes, makeEditor, openMenu, para, press, settle, typeText } from "./testkit";

let editor: Editor | null = null;
const make = (...a: Parameters<typeof makeEditor>) => (editor = makeEditor(...a));
afterEach(() => {
  editor?.destroy();
  editor = null;
  localStorage.clear();
});

const atEnd = (e: Editor) => e.commands.setTextSelection(e.state.doc.content.size - 1);

describe("trigger rules", () => {
  it("opens the people menu after a space, never inside an email or a word", () => {
    const e = make();
    typeText(e, "mail grace@exo");
    expect(openMenu()).toBeNull();
    typeText(e, " and @gr");
    expect(openMenu()).toBe("mention");
  });

  it("inserts the picked person as a mention with a trailing space", async () => {
    const e = make();
    typeText(e, "hi @gra");
    await settle(200);
    expect(press(e, "Enter")).toBe(true);
    expect(inlineTypes(e)).toEqual(["text:hi ", "mention", "text: "]);
    expect(e.state.doc.firstChild!.child(1).attrs).toMatchObject({ id: "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a71", email: null, label: "Grace Hopper" });
    expect(e.getText()).toBe("hi @Grace Hopper ");
  });

  it("gives up on a mention once the words typed match nobody", async () => {
    const e = make();
    typeText(e, "@zz");
    await settle(200);
    typeText(e, " top");
    expect(openMenu()).toBeNull();
  });

  it("never opens [[ inside inline code or a code block", () => {
    const e = make(para({ type: "text", text: "x", marks: [{ type: "code" }] }));
    e.commands.setTextSelection(2);
    typeText(e, " [[pa");
    expect(openMenu()).toBeNull();
    const c = make({ type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: "a" }] }] });
    c.commands.setTextSelection(2);
    typeText(c, " [[pa");
    expect(openMenu()).toBeNull();
  });

  it("opens [[ in prose and `:` only after two shortcode characters", () => {
    const e = make();
    typeText(e, "see [[Docs");
    expect(openMenu()).toBe("pageLink");
    typeText(e, "]] then :");
    expect(openMenu()).toBeNull();
    typeText(e, ")");
    expect(openMenu()).toBeNull();
  });
});

describe("emoji", () => {
  it("opens after two shortcode characters, inserts the pick, and completes :shortcode:", async () => {
    await loadEmoji();
    const e = make();
    typeText(e, "go :r");
    expect(openMenu()).toBeNull();
    typeText(e, "ocke");
    expect(openMenu()).toBe("emoji");
    await settle();
    expect(press(e, "Enter")).toBe(true);
    typeText(e, " and :tada:");
    expect(inlineTypes(e)).toEqual(["text:go ", "emoji", "text: and ", "emoji"]);
    expect(e.getText()).toBe("go 🚀 and 🎉");
  });
});

describe("input rules", () => {
  it("turns $x^2$ into inline math but leaves prices alone", () => {
    const e = make();
    typeText(e, "costs $5 and $6 for $x^2$");
    expect(inlineTypes(e)).toEqual(["text:costs $5 and $6 for ", "math"]);
    expect(e.state.doc.firstChild!.lastChild!.attrs.latex).toBe("x^2");
  });

  it("turns // into today's date with the passive picker, not in URLs", () => {
    const e = make();
    typeText(e, "https://x ");
    expect(e.state.doc.textContent).toBe("https://x ");
    typeText(e, "//");
    expect(e.state.doc.firstChild!.lastChild!.type.name).toBe("date");
    expect(e.state.doc.firstChild!.lastChild!.attrs.date).toBe(todayIso());
    expect(currentPop(e.state)).toMatchObject({ kind: "date", passive: true });
  });

  it("leaves // as text in paths, comments and prices the reader meant as text", () => {
    const cases: [string, string[]][] = [
      ["use //x", ["text:use //x"]],
      ["//server/share", ["text://server/share"]],
      ["see ///", ["text:see ///"]],
      ["pricing is $5/$10 or $5+$ or $a$5", ["text:pricing is $5/$10 or $5+$ or $a$5"]],
      ["due //. ok", ["text:due ", "date", "text:. ok"]],
      ["due // ok", ["text:due ", "date", "text: ok"]],
    ];
    for (const [typed, want] of cases) {
      const e = make();
      typeText(e, typed);
      expect(inlineTypes(e), typed).toEqual(want);
      e.destroy();
    }
    const e = make();
    typeText(e, "a srv");
    e.commands.setTextSelection(3);
    typeText(e, "//");
    expect(inlineTypes(e)).toEqual(["text:a //srv"]);
  });

  it("moves the date with arrow keys while passive; typing closes the picker and keeps the text", () => {
    const e = make();
    typeText(e, "on //");
    press(e, "ArrowRight");
    press(e, "PageDown");
    const d = e.state.doc.firstChild!.lastChild!.attrs.date as string;
    expect(d > todayIso()).toBe(true);
    expect(press(e, "x")).toBe(false);
    expect(currentPop(e.state)).toBeNull();
    typeText(e, "x");
    expect(inlineTypes(e)).toEqual(["text:on ", "date", "text:x"]);
  });

  it("undoes // back to text with Backspace", () => {
    const e = make();
    typeText(e, "a //");
    press(e, "Escape");
    expect(press(e, "Backspace")).toBe(true);
    expect(e.state.doc.textContent).toBe("a //");
  });
});

describe("commands", () => {
  it("osInsertMention types the trigger, or inserts a person directly", () => {
    const e = make(para({ type: "text", text: "word" }));
    atEnd(e);
    expect(runCommand(e, "osInsertMention")).toBe(true);
    expect(e.state.doc.textContent).toBe("word @");
    expect(openMenu()).toBe("mention");
    e.commands.osInsertMention({ email: "a@example.com", label: "A" });
    expect(inlineTypes(e)).toContain("mention");
  });

  it("osInsertPageLink and osInsertEmoji insert atoms; pickers open without arguments", () => {
    const e = make();
    e.commands.osInsertPageLink("019a8f2e-7c1d-7a3b-9c2e-0123456789ab");
    e.commands.osInsertEmoji({ char: "🚀", name: "rocket" });
    expect(inlineTypes(e)).toEqual(["pageLink", "text: ", "emoji"]);
    expect(runCommand(e, "osInsertEmoji")).toBe(true);
    expect(currentPop(e.state)?.kind).toBe("emoji");
  });

  it("osInsertDate inserts a given date, or today with the picker", () => {
    const e = make();
    e.commands.osInsertDate("2026-01-02");
    expect(currentPop(e.state)).toBeNull();
    runCommand(e, "osInsertDate");
    const dates: string[] = [];
    e.state.doc.descendants((n) => void (n.type.name === "date" && dates.push(n.attrs.date)));
    expect(dates).toEqual(["2026-01-02", todayIso()]);
    expect(currentPop(e.state)?.passive).toBe(true);
  });

  it("osInsertStatus and osInsertInlineMath select the new atom and open its editor", () => {
    const e = make();
    runCommand(e, "osInsertStatus");
    expect(e.state.selection).toBeInstanceOf(NodeSelection);
    expect(currentPop(e.state)).toMatchObject({ kind: "status", isNew: true });
    e.commands.osInsertStatus({ text: "Done", tone: "success" });
    expect(e.state.doc.firstChild!.lastChild!.attrs).toEqual({ text: "Done", tone: "success" });
    runCommand(e, "osInsertInlineMath");
    expect(currentPop(e.state)?.kind).toBe("math");
  });

  it("osInsertInlineMath turns the selected text into math", () => {
    const e = make(para({ type: "text", text: "a x^2 b" }));
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 3, 6)));
    e.commands.osInsertInlineMath();
    expect(inlineTypes(e)).toEqual(["text:a ", "math", "text: b"]);
    expect(currentPop(e.state)).toBeNull();
  });

  it("osInsertEntityLink is unavailable without searchEntities, and refuses code", () => {
    const e = make();
    expect(e.can().osInsertEntityLink()).toBe(false);
    const f = make(undefined, { searchEntities: async () => [] });
    expect(f.can().osInsertEntityLink()).toBe(true);
    f.commands.osInsertEntityLink({ kind: "part", id: "P-1", label: "Pump" });
    expect(inlineTypes(f)).toEqual(["entityLink", "text: "]);
    const c = make({ type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: "a" }] }] });
    c.commands.setTextSelection(2);
    expect(c.can().osInsertDate()).toBe(false);
  });
});

describe("atoms", () => {
  it("delete as one unit with Backspace and Delete", () => {
    const e = make(para({ type: "text", text: "a" }, { type: "emoji", attrs: { char: "🚀", name: "rocket" } }, { type: "text", text: "b" }));
    e.commands.setTextSelection(3);
    expect(press(e, "Backspace")).toBe(true);
    expect(e.state.doc.textContent).toBe("ab");
    const f = make(para({ type: "text", text: "a" }, { type: "mention", attrs: { email: "x@example.com", label: "X" } }));
    f.commands.setTextSelection(2);
    expect(press(f, "Delete")).toBe(true);
    expect(inlineTypes(f)).toEqual(["text:a"]);
  });

  it("Enter on a selected date opens its picker", () => {
    const e = make(para({ type: "text", text: "a" }, { type: "date", attrs: { date: "2026-11-13" } }));
    e.view.dispatch(e.state.tr.setSelection(NodeSelection.create(e.state.doc, 2)));
    expect(press(e, "Enter")).toBe(true);
    expect(currentPop(e.state)).toMatchObject({ kind: "date" });
    e.commands.setTextSelection(1);
    expect(currentPop(e.state)).toBeNull();
  });

  it("Enter acts on a link or mention only when that atom is selected; next to one, or in link text, it splits the line", () => {
    const opened: string[] = [];
    const svc = { openPage: (id: string) => opened.push(id), openEntity: (k: string) => opened.push(k), openLink: (u: string) => opened.push(u) };
    const link = { type: "text", text: "site", marks: [{ type: "link", attrs: { href: "https://example.com" } }] };
    const atoms = [{ type: "pageLink", attrs: { pageId: "p1" } }, { type: "entityLink", attrs: { kind: "order", id: "o1", label: "O" } }, { type: "mention", attrs: { email: "x@example.com", label: "X" } }];
    for (const atom of atoms) {
      const e = make(para({ type: "text", text: "a" }, atom, link), svc);
      for (const at of [2, 3, 5]) {
        e.commands.setContent(para({ type: "text", text: "a" }, atom, link));
        expect(e.state.doc.firstChild!.child(1).type.name).toBe(atom.type);
        e.commands.setTextSelection(at);
        expect(press(e, "Enter")).toBe(true);
        expect(e.state.doc.childCount).toBe(2);
        expect(currentPop(e.state)).toBeNull();
      }
    }
    expect(opened).toEqual([]);
  });

  it("serialise to plain text", () => {
    const e = make(
      para(
        { type: "status", attrs: { text: "Done", tone: "success" } },
        { type: "text", text: " " },
        { type: "math", attrs: { latex: "x" } },
        { type: "emoji", attrs: { char: "🚀", name: "rocket" } },
      ),
    );
    expect(e.getText()).toBe("[Done] $x$🚀");
  });
});
