import { describe, expect, it } from "vitest";

import { rank, score } from "./commands";

const titles = (list: { title: string }[]) => list.map((item) => item.title);

describe("score", () => {
  it.each([
    ["", "People", undefined, 1],
    ["peo", "People", undefined, 4],
    ["keys", "API keys", undefined, 3],
    ["token", "API keys", "token cli", 3],
    ["pi k", "API keys", undefined, 2],
    ["ppl", "People", undefined, 1],
    ["xyz", "People", undefined, 0],
    ["elpoe", "People", undefined, 0],
  ])("%j in %j (%j) scores %d", (query, title, keywords, expected) => {
    expect(score(query, { title, keywords })).toBe(expected);
  });
});

describe("rank", () => {
  const commands = [{ title: "Chat" }, { title: "Connections" }, { title: "Docs", keywords: "wiki" }, { title: "Access" }];

  it("keeps the given order for an empty query", () => {
    expect(titles(rank("  ", commands))).toEqual(["Chat", "Connections", "Docs", "Access"]);
  });

  it("puts better matches first and drops misses", () => {
    expect(titles(rank("a", commands))).toEqual(["Access", "Chat"]);
    expect(titles(rank("cess", commands))).toEqual(["Access"]);
    expect(titles(rank("wiki", commands))).toEqual(["Docs"]);
  });
});
