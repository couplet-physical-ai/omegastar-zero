import { describe, expect, it } from "vitest";
import { applyPageMoves, buildPageTree, planPageMove } from "./tree";
import type { Page } from "./types";

const page = (id: string, parent_id: string | null, position: number): Page => ({
  id,
  space_id: "space",
  parent_id,
  position,
  title: id,
  content: { type: "doc", content: [] },
  plain_text: "",
  created_by: "person",
  updated_by: "person",
  updated_at: "2026-01-01T00:00:00Z",
  version: 1,
  deleted_at: null,
});

const pages = [page("a", null, 1024), page("b", null, 2048), page("c", null, 3072), page("child", "b", 1024)];

describe("Docs page tree", () => {
  it("builds an ordered nested tree from flat pages", () => {
    const tree = buildPageTree(pages);
    expect(tree.map((node) => node.id)).toEqual(["a", "b", "c"]);
    expect(tree[1]?.children.map((node) => node.id)).toEqual(["child"]);
  });

  it("reorders pages before and after a sibling with stable spaced positions", () => {
    const before = applyPageMoves(pages, planPageMove(pages, "c", "a", "before"));
    expect(before.filter((node) => node.parent_id === null).toSorted((a, b) => a.position - b.position).map((node) => node.id)).toEqual(["c", "a", "b"]);
    const after = applyPageMoves(pages, planPageMove(pages, "a", "b", "after"));
    expect(after.filter((node) => node.parent_id === null).toSorted((a, b) => a.position - b.position).map((node) => node.id)).toEqual(["b", "a", "c"]);
  });

  it("moves into a page and rejects self-descendant cycles", () => {
    const moves = planPageMove(pages, "a", "b", "inside");
    const moved = applyPageMoves(pages, moves).find((node) => node.id === "a");
    expect(moved?.parent_id).toBe("b");
    expect(planPageMove(pages, "b", "child", "inside")).toEqual([]);
  });

  it("moves a page to the root without affecting other parents", () => {
    const moved = applyPageMoves(pages, planPageMove(pages, "child", null, "root"));
    expect(moved.find((node) => node.id === "child")?.parent_id).toBeNull();
    expect(moved.find((node) => node.id === "b")?.parent_id).toBeNull();
  });
});
