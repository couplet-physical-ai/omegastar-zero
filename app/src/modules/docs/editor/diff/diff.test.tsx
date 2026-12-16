// @vitest-environment jsdom
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { diffDocs, myers, wordDiff } from "./diff";
import { DocDiff, foldRows } from "./DocDiff";

const p = (id: string | null, text: string) => ({ type: "paragraph", attrs: id ? { blockId: id } : {}, content: [{ type: "text", text }] });
const doc = (...content: unknown[]) => ({ type: "doc", content }) as { type: string; content: never[] };

describe("myers", () => {
  it("finds the shortest edit script", () => {
    const ops = myers("abcabba".split(""), "cbabac".split(""))!;
    expect(ops.filter((o) => o.op !== "eq").length).toBe(5);
    const eq = ops.filter((o) => o.op === "eq").map((o) => "abcabba"[(o as { a: number }).a]).join("");
    expect(eq.length).toBe(4);
  });
  it("handles empty sides", () => {
    expect(myers([], ["x"])).toEqual([{ op: "ins", b: 0 }]);
    expect(myers(["x"], [])).toEqual([{ op: "del", a: 0 }]);
  });
});

describe("diffDocs", () => {
  it("pairs blocks by blockId: changed (word diff), added, removed, moved", () => {
    const before = doc(p("aaaaaa1", "one two three"), p("bbbbbb2", "keep"), p("cccccc3", "gone"), p("dddddd4", "mover"));
    const after = doc(p("dddddd4", "mover"), p("aaaaaa1", "one 2 three"), p("bbbbbb2", "keep"), p("eeeeee5", "new"));
    const { doc: d, summary } = diffDocs(before, after);
    expect(summary).toEqual({ added: 1, removed: 1, changed: 1, moved: 1 });
    expect(d.content!.map((n) => n.diff ?? "same")).toEqual(["moved", "changed", "same", "removed", "added"]);
    const words = d.content![1]!.content!;
    expect(words.map((w) => [w.text, (w.marks ?? []).map((m) => m.type).join()])).toEqual([
      ["one ", ""],
      ["two", "diffDel"],
      ["2", "diffIns"],
      [" three", ""],
    ]);
  });

  it("recurses into lists and pairs id-less edits in place", () => {
    const list = (...items: string[]) => ({ type: "bulletList", attrs: { blockId: "list0001" }, content: items.map((t, i) => ({ type: "listItem", attrs: { blockId: `li00000${i}` }, content: [p(null, t)] })) });
    const { doc: d, summary } = diffDocs(doc(list("a", "b")), doc(list("a", "b!")));
    expect(d.content![0]!.diff).toBeUndefined();
    expect(summary.changed).toBe(1);
    expect(d.content![0]!.content![1]!.content![0]!.diff).toBe("changed");
  });

  it("word diff keeps marks and refuses huge inputs", () => {
    const w = wordDiff([{ type: "text", text: "a b", marks: [{ type: "bold" }] }], [{ type: "text", text: "a c", marks: [{ type: "bold" }] }])!;
    expect(w.every((n) => n.marks?.some((m) => m.type === "bold"))).toBe(true);
    expect(wordDiff([{ type: "text", text: "x ".repeat(2000) }], [{ type: "text", text: "y" }])).toBeNull();
  });
});

describe("DocDiff", () => {
  it("renders markers, ins/del and folds unchanged runs", () => {
    const many = Array.from({ length: 10 }, (_, i) => p(`same0${i}xx`, `s${i}`));
    const before = doc(...many, p("chg00001", "old text"));
    const after = doc(...many, p("chg00001", "new text"));
    const r = render(<DocDiff before={before} after={after} width="narrow" />);
    expect(r.container.querySelector('[data-diff="changed"]')?.textContent).toBe("oldnew text");
    expect(r.container.querySelector("del")?.textContent).toBe("old");
    expect(r.container.querySelector("ins")?.textContent).toBe("new");
    expect(r.container.querySelector(".os-diff-gap")?.textContent).toBe("9 unchanged blocks");
    expect(r.container.querySelector(".os-diff-summary")?.textContent).toContain("1 changed");
    fireEvent.click(r.getByText("9 unchanged blocks"));
    expect(r.container.querySelector(".os-diff-gap")).toBeNull();
  });

  it("folds nothing when changesOnly is off", () => {
    expect(foldRows([p("a", "x"), p("b", "y"), p("c", "z")] as never, new Set(), false).length).toBe(3);
  });
});
