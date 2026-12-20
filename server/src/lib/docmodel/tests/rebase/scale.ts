// The cost bound: a 60 000-block page with a hundred edits on each side rebases in bounded CPU time.
import { expect, test } from "bun:test";
import { Node, RebaseConflict, rebaseOnto, repair } from "../../index.ts";
import { Clock } from "../cpu_time/mod.ts";

const BLOCKS = 60_000;

function pad7(i: number): string {
  return String(i).padStart(7, "0");
}

function para(i: number, text: string): Node {
  return Node.element("paragraph", { blockId: `blk${pad7(i)}` }, [Node.text(text, [])]);
}

function list(i: number): Node {
  const item = (k: number): Node =>
    Node.element("listItem", { blockId: `itm${pad7(i)}${k}` }, [para(i * 10 + k + 1_000_000_000, "item")]);
  return Node.element("bulletList", { blockId: `blk${pad7(i)}` }, [item(0), item(1)]);
}

function page(): Node {
  const blocks: Node[] = [];
  for (let i = 0; i < BLOCKS; i++) blocks.push(i % 50 === 7 ? list(i) : para(i, "some words of text"));
  return Node.element("doc", {}, blocks);
}

/**
 * Every 600th paragraph from `from` gets `text`; every 997th block from `from + 1` is deleted, except the blocks
 * either side edits. Returns the page and how many blocks went.
 */
function edit(base: Node, from: number, text: string): [Node, number] {
  const n = base.clone();
  for (let i = from; i < BLOCKS; i += 600) {
    if (i % 50 !== 7) n.content[i] = para(i, text);
  }
  const gone: number[] = [];
  for (let i = from + 1; i < BLOCKS; i += 997) {
    if (i % 600 !== 3 && i % 600 !== 5) gone.push(i);
  }
  for (const i of gone.toReversed()) n.content.splice(i, 1);
  return [n, gone.length];
}

export function tests(): void {
  test(
    "sixty_thousand_blocks_rebase_in_bounded_cpu",
    () => {
      const base = repair(page());
      const [mineNode, dm] = edit(base.root(), 3, "agent");
      const [currentNode, dc] = edit(base.root(), 5, "typist");
      const [mine, current] = [repair(mineNode), repair(currentNode)];
      const clock = Clock.start();
      let got;
      try {
        got = rebaseOnto(base, mine, current);
      } catch (e) {
        if (e instanceof RebaseConflict) throw new Error(e.toString(), { cause: e });
        throw e;
      }
      const took = clock.assertWithin("rebase 60k blocks", 6000);
      console.error(`rebase of ${BLOCKS} blocks: ${took.toFixed(3)}ms CPU`);
      const agent = got.findBlock("blk0000603")?.plainText();
      const typist = got.findBlock("blk0000605")?.plainText();
      expect([agent, typist]).toEqual(["agent", "typist"]);
      expect(got.findBlock("blk0000004") === undefined && got.findBlock("blk0000006") === undefined).toBe(true);
      expect(got.blocks().length).toBe(BLOCKS - dm - dc);
    },
    600_000,
  );
}
