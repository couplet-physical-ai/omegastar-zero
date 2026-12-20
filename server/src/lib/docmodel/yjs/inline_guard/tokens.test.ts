// Compare marker counts on a shared synthetic reader with the corresponding Rust `tokens::count` output.
import { describe, expect, test } from "bun:test";
import { cmpStr } from "../../json.ts";
import { Node } from "../../model.ts";
import { count } from "./tokens.ts";

const MARK = "<!-- os-unknown -->";

/**
 * A shared synthetic reader uses one line per paragraph, `>` per quote, and `id|` for paragraph ids.
 * Every other quote has an id. Outside backticks, markers vanish and `@` becomes an atom.
 * Inside backticks, all input stays text.
 */
function parse(md: string): Node {
  const blocks: Node[] = [];
  md.split("\n").forEach((line, li) => {
    let rest = line;
    let quotes = 0;
    while (rest.startsWith(">")) {
      rest = rest.slice(1);
      quotes++;
    }
    let id: string | undefined;
    let body = rest;
    const bar = rest.indexOf("|");
    if (bar >= 0) {
      const head = rest.slice(0, bar);
      id = head === "" ? undefined : head;
      body = rest.slice(bar + 1);
    }
    const content: Node[] = [];
    let buf = "";
    body.split("`").forEach((seg, k) => {
      if (k % 2 === 1) {
        buf += seg;
        return;
      }
      seg
        .replaceAll(MARK, "")
        .split("@")
        .forEach((piece, j) => {
          if (j > 0) {
            if (buf !== "") content.push(Node.text(buf));
            buf = "";
            content.push(Node.element("atom", {}, []));
          }
          buf += piece;
        });
    });
    if (buf !== "") content.push(Node.text(buf));
    let node = Node.element("paragraph", id === undefined ? {} : { blockId: id }, content);
    for (let q = 0; q < quotes; q++) {
      node = Node.element("quote", q % 2 === 0 ? { blockId: `q${li}x${q}` } : {}, [node]);
    }
    blocks.push(node);
  });
  return Node.element("doc", {}, blocks);
}

interface Expected {
  md: string;
  per_id: Record<string, number>;
  ids: string[];
  failed: boolean;
  at: Record<string, number[]>;
  /** `-1`: `usize::MAX` (a textblock whose tokens could not be read). */
  len: Record<string, number>;
}

const CASES: Expected[] = [{"md": "", "at": {}, "failed": false, "ids": [], "len": {}, "per_id": {}}, {"md": "para0001|Hello world", "at": {}, "failed": false, "ids": ["para0001"], "len": {}, "per_id": {}}, {"md": "para0001|Hello <!-- os-unknown --> world", "at": {"para0001": [6]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 12}, "per_id": {"para0001": 1}}, {"md": "para0001|Hello <!-- os-unknown --> brave <!-- os-unknown --> world\npara0002|x<!-- os-unknown -->", "at": {"para0001": [6, 13], "para0002": [1]}, "failed": false, "ids": ["para0001", "para0002"], "len": {"para0001": 19, "para0002": 1}, "per_id": {"para0001": 2, "para0002": 1}}, {"md": "para0001|a `<!-- os-unknown -->` b <!-- os-unknown -->", "at": {"para0001": [5]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 5}, "per_id": {"para0001": 1}}, {"md": "`<!-- os-unknown -->` <!-- os-unknown -->", "at": {}, "failed": false, "ids": [], "len": {}, "per_id": {"": 1}}, {"md": ">para0001|quoted <!-- os-unknown --> text\n>>p2|deep<!-- os-unknown -->\n<!-- os-unknown -->", "at": {"p2": [4], "para0001": [7]}, "failed": false, "ids": ["p2", "para0001", "q0x0", "q1x0"], "len": {"p2": 4, "para0001": 12}, "per_id": {"": 1, "p2": 1, "para0001": 1}}, {"md": "para0001|@ atoms @<!-- os-unknown -->@ count", "at": {"para0001": [9]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 16}, "per_id": {"para0001": 1}}, {"md": "para0001|text with \udbff\udff0\udbff\udff3\udbff\udff10\udbff\udff2 fake <!-- os-unknown -->", "at": {"para0001": [21]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 21}, "per_id": {"para0001": 1}}, {"md": "\udbff\udff0\udbff\udff3\udbff\udff1\udbff\udff0\udbff\udff4\udbff\udff1\udbff\udff0\udbff\udff5\udbff\udff1\udbff\udff0\udbff\udff6\udbff\udff1\udbff\udff0\udbff\udff7\udbff\udff1\udbff\udff0\udbff\udff8\udbff\udff1\udbff\udff0\udbff\udff9\udbff\udff1\udbff\udff0\udbff\udffa\udbff\udff1\udbff\udff0\udbff\udffb\udbff\udff1\udbff\udff0\udbff\udffc\udbff\udff1para0001|<!-- os-unknown --> x <!-- os-unknown -->", "at": {"\udbff\udff0\udbff\udff3\udbff\udff1\udbff\udff0\udbff\udff4\udbff\udff1\udbff\udff0\udbff\udff5\udbff\udff1\udbff\udff0\udbff\udff6\udbff\udff1\udbff\udff0\udbff\udff7\udbff\udff1\udbff\udff0\udbff\udff8\udbff\udff1\udbff\udff0\udbff\udff9\udbff\udff1\udbff\udff0\udbff\udffa\udbff\udff1\udbff\udff0\udbff\udffb\udbff\udff1\udbff\udff0\udbff\udffc\udbff\udff1para0001": [0, 3]}, "failed": false, "ids": ["\udbff\udff0\udbff\udff3\udbff\udff1\udbff\udff0\udbff\udff4\udbff\udff1\udbff\udff0\udbff\udff5\udbff\udff1\udbff\udff0\udbff\udff6\udbff\udff1\udbff\udff0\udbff\udff7\udbff\udff1\udbff\udff0\udbff\udff8\udbff\udff1\udbff\udff0\udbff\udff9\udbff\udff1\udbff\udff0\udbff\udffa\udbff\udff1\udbff\udff0\udbff\udffb\udbff\udff1\udbff\udff0\udbff\udffc\udbff\udff1para0001"], "len": {"\udbff\udff0\udbff\udff3\udbff\udff1\udbff\udff0\udbff\udff4\udbff\udff1\udbff\udff0\udbff\udff5\udbff\udff1\udbff\udff0\udbff\udff6\udbff\udff1\udbff\udff0\udbff\udff7\udbff\udff1\udbff\udff0\udbff\udff8\udbff\udff1\udbff\udff0\udbff\udff9\udbff\udff1\udbff\udff0\udbff\udffa\udbff\udff1\udbff\udff0\udbff\udffb\udbff\udff1\udbff\udff0\udbff\udffc\udbff\udff1para0001": 3}, "per_id": {"\udbff\udff0\udbff\udff3\udbff\udff1\udbff\udff0\udbff\udff4\udbff\udff1\udbff\udff0\udbff\udff5\udbff\udff1\udbff\udff0\udbff\udff6\udbff\udff1\udbff\udff0\udbff\udff7\udbff\udff1\udbff\udff0\udbff\udff8\udbff\udff1\udbff\udff0\udbff\udff9\udbff\udff1\udbff\udff0\udbff\udffa\udbff\udff1\udbff\udff0\udbff\udffb\udbff\udff1\udbff\udff0\udbff\udffc\udbff\udff1para0001": 2}}, {"md": "para0001|<!-- os-unknown -->\npara0001|again <!-- os-unknown -->", "at": {"para0001": [0, 6]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 0}, "per_id": {"para0001": 2}}, {"md": "para0001|\udbff\udff0\udbff\udff4\udbff\udff1 <!-- os-unknown --> \u00e9 \ud83d\ude00 <!-- os-unknown -->", "at": {"para0001": [4, 9]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 9}, "per_id": {"para0001": 2}}, {"md": "id0001|`code <!-- os-unknown -->`\nid0002|<!-- os-unknown --><!-- os-unknown --><!-- os-unknown -->", "at": {"id0002": [0, 0, 0]}, "failed": false, "ids": ["id0001", "id0002"], "len": {"id0001": 5, "id0002": 0}, "per_id": {"id0002": 3}}, {"md": "para0001|Hello <!-- os-unknown --> world<!-- os-unknown --", "at": {"para0001": [6]}, "failed": false, "ids": ["para0001"], "len": {"para0001": 30}, "per_id": {"para0001": 1}}];

function sorted<V>(m: ReadonlyMap<string, V>, f: (v: V) => V = (v) => v): Record<string, V> {
  const out: Record<string, V> = {};
  for (const k of [...m.keys()].toSorted(cmpStr)) out[k] = f(m.get(k) as V);
  return out;
}

describe("count", () => {
  test("markers, offsets and lengths equal the Rust crate's", () => {
    for (const c of CASES) {
      const m = count(c.md, MARK, parse);
      expect({
        md: c.md,
        per_id: sorted(m.perId),
        ids: [...m.ids].toSorted(cmpStr),
        failed: m.failed,
        at: sorted(m.at),
        len: sorted(m.len, (v) => (v > Number.MAX_SAFE_INTEGER ? -1 : v)),
      }).toEqual(c);
    }
  });
});
