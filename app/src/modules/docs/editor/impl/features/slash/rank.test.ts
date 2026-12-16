// @vitest-environment jsdom
import "../../../testing/setup";
import { describe, expect, it } from "vitest";
import { CATALOG } from "./catalog";
import { rank, recentItems, recentStore, RECENT_KEY, scoreItem } from "./rank";

const ids = (q: string, recent: string[] = []) => rank(q, CATALOG, recent).map((item) => item.id);
const first = (q: string, recent: string[] = []) => ids(q, recent)[0];

describe("slash ranking", () => {
  it("puts a prefix match before a subsequence match", () => {
    const items = [
      { id: "sub", label: "Clean desk" },
      { id: "pre", label: "Cde reference" },
    ];
    expect(rank("cde", items, []).map((x) => x.id)).toEqual(["pre", "sub"]);
    expect(scoreItem("cde", items[0]!)).toBeLessThan(scoreItem("cde", items[1]!));
    expect(ids("tab").slice(0, 2)).toEqual(["table", "toc"]);
  });

  it("prefers the label, then an alias, then a keyword, for equally good matches", () => {
    const items = [
      { id: "kw", label: "Zeta", keywords: ["panel"] },
      { id: "alias", label: "Eta", aliases: ["panel"] },
      { id: "label", label: "Panel" },
    ];
    expect(rank("panel", items, []).map((x) => x.id)).toEqual(["label", "alias", "kw"]);
  });

  it("finds blocks by alias, Confluence name and markdown", () => {
    expect(first("h2")).toBe("heading2");
    expect(first("#")).toBe("heading1");
    expect(first("##")).toBe("heading2");
    expect(first("###")).toBe("heading3");
    expect(first("info panel")).toBe("panel-info");
    expect(first("callout")).toBe("panel-info");
    expect(ids("callout").filter((id) => id.startsWith("panel-"))).toHaveLength(6);
    expect(first("toc")).toBe("toc");
    expect(first("excerpt include")).toBe("include");
    expect(first("children display")).toBe("childPages");
    expect(first("code snippet")).toBe("codeBlock");
    expect(first("latex")).toBe("mathBlock");
    expect(first("mermaid")).toBe("diagram");
    expect(first("divider")).toBe("divider");
    expect(first("hr")).toBe("divider");
    expect(first("---")).toBe("divider");
    expect(first("todo")).toBe("taskList");
    expect(first("expand")).toBe("expand");
    expect(first("toggle")).toBe("expand");
    expect(first("youtube")).toBe("embed-youtube");
    expect(first("heading2")).toBe("heading2");
    expect(ids("li").slice(0, 4)).toEqual(expect.arrayContaining(["bulletList", "orderedList", "taskList"]));
    expect(ids("jira")).toEqual([]);
  });

  it("matches aliases and keywords only from a word start, labels also by subsequence", () => {
    expect(ids("men")).toEqual(["mention"]);
    expect(first("tbl")).toBe("table");
    expect(ids("spread")).toEqual(["embed-gsheets", "table"]);
  });

  it("breaks ties with recent picks", () => {
    expect(ids("heading").slice(0, 3)).toEqual(["heading1", "heading2", "heading3"]);
    expect(ids("heading", ["heading3", "quote"]).slice(0, 3)).toEqual(["heading3", "heading1", "heading2"]);
    expect(first("callout", ["panel-warning"])).toBe("panel-warning");
    expect(first("h2", ["heading1"])).toBe("heading2");
  });

  it("lists recent picks in pick order, skipping ones not offered here", () => {
    const offered = CATALOG.filter((item) => item.id !== "table");
    expect(recentItems(offered, ["quote", "table", "heading1"]).map((item) => item.id)).toEqual(["quote", "heading1"]);
  });
});

const memory = () => {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data } as unknown as Storage & { data: Map<string, string> };
};

describe("recent store", () => {
  it("keeps the last six distinct picks, most recent first", () => {
    const s = memory();
    const r = recentStore(s);
    for (const id of ["a", "b", "c", "d", "e", "f", "g", "c"]) r.push(id);
    expect(r.get()).toEqual(["c", "g", "f", "e", "d", "b"]);
    expect(JSON.parse(s.data.get(RECENT_KEY)!)).toEqual(r.get());
  });

  it("survives bad data, a full quota and no storage", () => {
    const s = memory();
    s.data.set(RECENT_KEY, "{not json");
    expect(recentStore(s).get()).toEqual([]);
    s.data.set(RECENT_KEY, JSON.stringify(["a", 3, null, "b"]));
    expect(recentStore(s).get()).toEqual(["a", "b"]);
    const full = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } } as unknown as Storage;
    expect(() => recentStore(full).push("a")).not.toThrow();
    const none = recentStore(null);
    none.push("a");
    expect(none.get()).toEqual([]);
  });
});
