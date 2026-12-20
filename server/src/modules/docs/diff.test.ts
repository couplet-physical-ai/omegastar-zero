import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { jsonText, parseJson } from "../../core/index.ts";
import { type Json, json, toText } from "../../lib/docmodel/index.ts";
import { MAX_EDITS, MAX_TOKENS, changes, script, storedDoc, tokens, words } from "./diff.ts";

function runs(list: [string, string][]): [string, string][] {
  return list.map(([kind, text]) => [kind, text]);
}

function para(id: string, text: string): Json {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] };
}

function longestCommon(x: string[], y: string[]): number {
  const table: number[][] = Array.from({ length: x.length + 1 }, () => Array.from({ length: y.length + 1 }, () => 0));
  for (let i = 0; i < x.length; i += 1) {
    for (let j = 0; j < y.length; j += 1) {
      const row = table[i + 1] as number[];
      row[j + 1] =
        x[i] === y[j]
          ? (table[i] as number[])[j]! + 1
          : Math.max((table[i] as number[])[j + 1]!, row[j]!);
    }
  }
  return (table[x.length] as number[])[y.length]!;
}

/** `n` distinct words `prefix0 prefix1 …` joined by spaces. */
function numbered(prefix: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ");
}

function sequences(): string[][] {
  const all: string[][] = [[]];
  let last: string[][] = [[]];
  for (let n = 0; n < 4; n += 1) {
    last = last.flatMap((seq) => ["a", "b", "c"].map((token) => [...seq, token]));
    all.push(...last);
  }
  return all;
}

describe("diff", () => {
  test("word runs join back into each side", () => {
    expect(tokens("a  bc d")).toEqual(["a", "  ", "bc", " ", "d"]);
    expect(tokens("")).toEqual([]);
    expect(words("the quick fox", "the slow fox")).toEqual(
      runs([
        ["=", "the "],
        ["-", "quick"],
        ["+", "slow"],
        ["=", " fox"],
      ]),
    );
    expect(words("a b", "a b")).toEqual(runs([["=", "a b"]]));
    expect(words("", "new")).toEqual(runs([["+", "new"]]));
    expect(words("old", "")).toEqual(runs([["-", "old"]]));
    // release notes: equal-cost edits may be grouped differently (diff's Myers walk breaks ties another way than
    // the old LCS table): the Rust server answered `["=","a "],["-","b "],["=","c"],["+"," b"],["="," d"]`.
    expect(words("a b c d", "a c b d")).toEqual(
      runs([
        ["=", "a "],
        ["-", "b "],
        ["=", "c "],
        ["+", "b "],
        ["=", "d"],
      ]),
    );
    expect(words("x y", "y x")).toEqual(
      runs([
        ["-", "x "],
        ["=", "y"],
        ["+", " x"],
      ]),
    );
    expect(words("é b", "é c")).toEqual(
      runs([
        ["=", "é "],
        ["-", "b"],
        ["+", "c"],
      ]),
    );
  });

  test("long texts are one run per side", () => {
    const long = "w ".repeat(MAX_TOKENS);
    const edge = "w ".repeat(MAX_TOKENS / 2);
    expect(words(long, "x")).toEqual(
      runs([
        ["-", long],
        ["+", "x"],
      ]),
    );
    expect(words("x", long)).toEqual(
      runs([
        ["-", "x"],
        ["+", long],
      ]),
    );
    expect(words(long, "")).toEqual(runs([["-", long]]));
    expect(words(long, "w")).toEqual(
      runs([
        ["-", long],
        ["+", "w"],
      ]),
    );
    expect(words("w", long)).toEqual(
      runs([
        ["-", "w"],
        ["+", long],
      ]),
    );
    expect(words(edge, edge)).toEqual(runs([["=", edge]]));
  });

  test("blocks are matched by id and changed text gets word runs", () => {
    const before = storedDoc({ type: "doc", content: [para("block-a", "one two"), para("block-b", "gone")] });
    const after = storedDoc({ type: "doc", content: [para("block-a", "one three"), para("block-c", "new")] });
    const found = changes(before, after);
    const kinds = found.map((change) => [change.kind, change.block_id]);
    expect(kinds).toEqual([
      ["changed", "block-a"],
      ["added", "block-c"],
      ["removed", "block-b"],
    ]);
    const changed = found[0]!;
    expect(changed.text).toEqual(
      runs([
        ["=", "one "],
        ["-", "two"],
        ["+", "three"],
      ]),
    );
    expect((changed.after as { attrs: Record<string, unknown> }).attrs["blockId"]).toBe("block-a");
    const removed = found[2]!;
    expect([removed.text, removed.after]).toEqual([null, null]);
    const moved = changes(
      storedDoc({ type: "doc", content: [para("block-a", "1"), para("block-b", "2"), para("block-c", "3")] }),
      storedDoc({ type: "doc", content: [para("block-c", "3"), para("block-a", "1"), para("block-b", "2")] }),
    );
    expect(moved.every((change) => change.kind === "moved" && change.text === null)).toBe(true);
    expect(moved.length).toBe(1);
  });

  test("stored json is read leniently", () => {
    const repaired = storedDoc({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "kept" }] }],
    });
    expect(toText(repaired).trim()).toBe("kept");
    const junk = storedDoc("not a doc");
    expect(junk.blocks().length).toBe(1);
  });

  // `before` / `after` are `serde_json::Value`s (keys in byte order); `text` is a plain Option (null, never absent).
  test("block changes serialize as serde writes them", () => {
    const found = changes(
      storedDoc({ type: "doc", content: [para("block-a", "one two")] }),
      storedDoc({ type: "doc", content: [para("block-a", "one three"), para("block-c", "new")] }),
    );
    const added = found.find((change) => change.kind === "added")!;
    expect(Object.keys(added)).toEqual(["kind", "block_id", "before", "after", "text"]);
    expect(jsonText(added)).toBe(
      '{"kind":"added","block_id":"block-c","before":null,' +
        `"after":${json.stringify(added.after as Json)},"text":null}`,
    );
    expect(Object.keys(added.after as object)).toEqual(["attrs", "content", "type"]);
    expect(JSON.stringify((added.after as { content: Json }).content)).toBe('[{"text":"new","type":"text"}]');
  });

  // A content_json read back from the database holds `1.0` as a core F64 float.
  // It validates as the integer-like float Rust accepts. It stays a float when the document is written back.
  test("a stored float attr is read and kept as a float", () => {
    const doc = storedDoc(
      parseJson(
        '{"type":"doc","content":[{"type":"heading","attrs":{"level":1.0,"blockId":"blk-head"},' +
          '"content":[{"type":"text","text":"Plan"}]}]}',
      ) as Json,
    );
    expect(doc.blocks().map((b) => b.attrs["blockId"])).toEqual(["blk-head"]);
    expect(toText(doc)).toBe("Plan");
    expect(json.stringify(doc.toJson())).toContain('"level":1.0');
  });

  test("scripts are minimal and rebuild both sides", () => {
    const all = sequences();
    for (const x of all) {
      for (const y of all) {
        const found = script(x, y);
        const side = (keep: string): string[] =>
          found.filter(([kind]) => kind === "=" || kind === keep).map(([, token]) => token);
        expect(side("-")).toEqual(x);
        expect(side("+")).toEqual(y);
        const kept = found.filter(([kind]) => kind === "=").length;
        expect(kept).toBe(longestCommon(x, y));
      }
    }
    expect(script(["a", "b"], ["b", "a"])).toEqual([
      ["-", "a"],
      ["=", "b"],
      ["+", "a"],
    ]);
  });

  // Not a Rust test. On random token lists, the library's scripts rebuild both sides.
  // They keep a minimal longest common subsequence, as the old LCS table did.
  // The merged word runs rebuild both texts.
  test("library scripts are valid and minimal on random input", () => {
    const token = fc.constantFrom("a", "b", "c", "d", " ", "  ", "é", "😀");
    fc.assert(
      fc.property(fc.array(token, { maxLength: 40 }), fc.array(token, { maxLength: 40 }), (x, y) => {
        const found = script(x, y);
        const side = (keep: string): string[] =>
          found.filter(([kind]) => kind === "=" || kind === keep).map(([, text]) => text);
        expect(side("-")).toEqual(x);
        expect(side("+")).toEqual(y);
        expect(found.filter(([kind]) => kind === "=").length).toBe(longestCommon(x, y));
        const [a, b] = [x.join(""), y.join("")];
        const merged = words(a, b);
        const text = (keep: string): string =>
          merged.filter(([kind]) => kind === "=" || kind === keep).map(([, t]) => t).join("");
        expect([text("-"), text("+")]).toEqual([a, b]);
        expect(merged.every(([, t], i) => t.length > 0 && merged[i - 1]?.[0] !== merged[i]?.[0])).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  // Not a Rust test. release notes: a block whose word diff needs more than 500 edits shows as one removal
  // plus one addition. The Rust server diffed every block up to MAX_TOKENS tokens a side.
  test("past the edit cap a block is one run per side", () => {
    // 250 words a side, every word replaced: 500 edits, still diffed word by word.
    const [a, b] = [numbered("a", 250), numbered("b", 250)];
    const runsAtCap = words(a, b);
    expect(runsAtCap.filter(([kind]) => kind !== "=").length).toBe(500);
    expect(runsAtCap.some(([kind]) => kind === "=")).toBe(true);
    // 251 words: 502 edits, past MAX_EDITS.
    const [c, d] = [numbered("a", 251), numbered("b", 251)];
    expect(MAX_EDITS).toBe(500);
    expect(words(c, d)).toEqual(
      runs([
        ["-", c],
        ["+", d],
      ]),
    );
    expect(words(c, "")).toEqual(runs([["-", c]]));
  });

  // Not a Rust test: the worst case below MAX_TOKENS stays cheap (the cap bounds Myers' work).
  test("the worst case word diff is fast", () => {
    const [a, b] = [numbered("a", MAX_TOKENS / 2), numbered("b", MAX_TOKENS / 2)];
    const half = a
      .split(" ")
      .map((word, i) => (i % 2 === 0 ? `c${i}` : word))
      .join(" ");
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      words(a, b);
      words(a, half);
      best = Math.min(best, (performance.now() - started) / 2);
    }
    expect(best).toBeLessThan(150);
  });

  // Not a Rust test. release notes: tokens split on JavaScript's `\s`.
  // It differs from Rust's White_Space at two code points. U+0085 is not a separator. U+FEFF is one.
  test("tokens split on javascript whitespace", () => {
    expect(tokens("a\u00a0b\u3000c")).toEqual(["a", "\u00a0", "b", "\u3000", "c"]);
    expect(tokens("a\u0085b")).toEqual(["a\u0085b"]);
    expect(tokens("a\ufeffb")).toEqual(["a", "\ufeff", "b"]);
    expect(tokens("😀 é")).toEqual(["😀", " ", "é"]);
  });
});
