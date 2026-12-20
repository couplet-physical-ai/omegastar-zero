// A stored embed whose attrs needed repair is reported against its own block.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { FRAGMENT, readFull } from "../index.ts";

function embedPage(url: string): Y.Doc {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const e = new Y.XmlElement("embed");
    frag.insert(frag.length, [e]);
    e.setAttribute("blockId", "eprobe0001");
    e.setAttribute("url", url);
    e.setAttribute("height", "tall;position:fixed");
  });
  return y;
}

describe("embed_fix", () => {
  test("a_repaired_embed_names_its_block", () => {
    const y = embedPage("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    const frag = y.getXmlFragment(FRAGMENT);
    const read = readFull(frag);
    const kind = read.doc.findBlock("eprobe0001")?.type;
    expect(kind).toBe("embed");
    const d = read.damage;
    expect(d.attrsReset, JSON.stringify(d)).toBe(1);
    expect(d.attrFixes.get("eprobe0001")).toBe("attr `height` reset");
  });
});
