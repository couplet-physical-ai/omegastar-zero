// A server write made in the blocking pool against the same write made in the room's transaction. The pool edits
// a replica, which the room applies as its own update. Both give one produced update, document and reads; the room
// keeps its client id. The pages go from a few blocks to 4 MiB of markdown, with markdown, HTML and JSON targets,
// block ops and their errors, and a panic.
import { afterAll, describe, expect, test } from "bun:test";

import * as Y from "yjs";

import { F64, OmzError, jsonText, setBlockingInline, shutdownBlocking } from "../../core/index.ts";
import {
  BlockOp,
  type Doc,
  FRAGMENT,
  OpError,
  applyOps,
  fromHtmlOnto,
  fromMarkdown,
  fromMarkdownOnto,
  readFull,
  seedNewBlockIds,
  toMarkdownWith,
  validate,
  writeY,
} from "../../lib/docmodel/index.ts";

import {
  type Edit,
  derivedWire,
  docWire,
  errorFromWire,
  errorToWire,
  foldReplica,
  opFailed,
  tasks,
  transactReplica,
  work,
} from "./blocking.ts";
import { depthsFromWire, depthsWire, prescan } from "./room/prescan.ts";
import { Depths, Added } from "./room/depth.ts";
import { corpus } from "./offload_fixture.ts";
import { type Replica, applyUpdateLocal, newDoc, replicaDoc } from "./room/ydoc.ts";

afterAll(async () => {
  seedNewBlockIds(undefined);
  setBlockingInline(undefined);
  await shutdownBlocking();
});

const SLOW = 600_000; // ms

// A column of half the width, the `50.0` an `F64` as the request reader keeps it.
function column(): unknown {
  return { type: "column", attrs: { width: new F64(50) }, content: [{ type: "paragraph" }] };
}

// Every 13th `words` becomes `terms` and every 17th section loses its quote: a realistic edit of a whole page.
function edited(md: string): string {
  let n = 0;
  let q = 0;
  return md
    .replace(/words/g, (w) => (++n % 13 === 0 ? "terms" : w))
    .replace(/> quote \d+\n\n/g, (m) => (++q % 17 === 0 ? "" : m));
}

/** A room document holding `doc`, written by the room itself (its own client id), as a page's first PUT leaves it. */
function room(doc: Doc): Y.Doc {
  const d = newDoc();
  d.transact(() => writeY(d.getXmlFragment(FRAGMENT), doc));
  return d;
}

/** A copy of `d` (same client id) from its state, applied as a room load applies its rows. */
function copy(d: Y.Doc, state: Uint8Array = Y.encodeStateAsUpdate(d)): Y.Doc {
  const c = new Y.Doc();
  c.clientID = d.clientID;
  applyUpdateLocal(c, state);
  return c;
}

// What one transaction on `d` produced (the room's `update` event), and what `f` returned or threw.
function produced<R>(d: Y.Doc, f: () => R): [Uint8Array | null, R | null, unknown] {
  const ups: Uint8Array[] = [];
  const on = (u: Uint8Array): void => {
    ups.push(u);
  };
  d.on("update", on);
  let out: R | null = null;
  let error: unknown = null;
  try {
    out = d.transact(() => f());
  } catch (e) {
    error = e;
  } finally {
    d.off("update", on);
  }
  return [ups.length === 0 ? null : ups.length === 1 ? (ups[0] as Uint8Array) : Y.mergeUpdates(ups), out, error];
}

function read(d: Y.Doc): string {
  return jsonText(readFull(d.getXmlFragment(FRAGMENT)).doc.toJson());
}

function replicaOf(d: Y.Doc, state: Uint8Array = Y.encodeStateAsUpdate(d)): Replica {
  return { updates: [state], grouped: 1, client: d.clientID };
}

interface Compared {
  inlineUpdate: Uint8Array | null;
  offUpdate: Uint8Array | null;
}

// The edit both ways from the same state (ids drawn from the same seeded stream): equal produced updates and equal
// documents, and the offloaded room keeps its client id.
function both(base: Y.Doc, inline: (d: Y.Doc) => unknown, edit: Edit, seed: number): Compared {
  const state = Y.encodeStateAsUpdate(base);
  const a = copy(base, state);
  const b = copy(base, state);
  const client = b.clientID;
  seedNewBlockIds(seed);
  const [inlineUpdate, , inlineError] = produced(a, () => inline(a));
  // The room's depth index before the edit, as a load builds it from the document's rows.
  const index = Depths.withSpans();
  expect(index.record(state)).toBeNull();
  seedNewBlockIds(seed);
  const t = transactReplica({ replica: replicaOf(b, state), edit, depths: depthsWire(index) });
  expect(t.panic).toBeNull();
  expect(new Map(t.sv)).toEqual(Y.decodeStateVector(Y.encodeStateVector(b)));
  const [offUpdate] = produced(b, () => {
    if (t.update !== null) applyUpdateLocal(b, t.update);
  });
  expect(b.clientID, "the room keeps its client id").toBe(client);
  if (inlineError === null) {
    expect(t.error).toBeNull();
  } else {
    expect(t.error).not.toBeNull();
    const back = errorFromWire(t.error as never);
    expect(back.constructor).toBe((inlineError as Error).constructor);
    expect(back.message).toBe((inlineError as Error).message);
    if (inlineError instanceof OmzError) {
      const o = back as OmzError;
      expect([o.kind, o.code, o.hint, o.status()]).toEqual([
        inlineError.kind,
        inlineError.code,
        inlineError.hint,
        inlineError.status(),
      ]);
    }
  }
  expect(offUpdate === null).toBe(inlineUpdate === null);
  if (inlineUpdate !== null && offUpdate !== null) {
    expect(Buffer.from(offUpdate).equals(Buffer.from(inlineUpdate)), "the room stores the same update").toBe(true);
    // The pool recorded the update into the index as the room records it.
    const here = index.clone();
    expect(here.record(inlineUpdate)).toBeNull();
    expect(t.indexed?.refusal).toBeNull();
    const there = index.clone();
    there.commit(new Added(depthsFromWire(t.indexed?.added as never)));
    expect(there.equals(here), "the same depth index").toBe(true);
  } else {
    expect(t.indexed).toBeNull();
  }
  // The same state bytes: the same document, so the same reads.
  expect(Buffer.from(Y.encodeStateAsUpdate(b)).equals(Buffer.from(Y.encodeStateAsUpdate(a)))).toBe(true);
  return { inlineUpdate, offUpdate };
}

function writeEdit(target: Doc): [(d: Y.Doc) => unknown, Edit] {
  return [(d) => writeY(d.getXmlFragment(FRAGMENT), target), { kind: "write", target: docWire(target) }];
}

function opsEdit(ops: BlockOp[]): [(d: Y.Doc) => unknown, Edit] {
  return [
    (d) => {
      try {
        return applyOps(d.getXmlFragment(FRAGMENT), ops);
      } catch (e) {
        if (e instanceof OpError) throw opFailed(e);
        throw e;
      }
    },
    { kind: "ops", ops: jsonText(ops.map((op) => BlockOp.toJson(op))) },
  ];
}

function ids(d: Y.Doc): string[] {
  return readFull(d.getXmlFragment(FRAGMENT)).doc.blocks().map((b) => b.attrs["blockId"] as string);
}

// Medium already goes past every size rule of the pool: the room offloads it and cuts its first write into steps.
// The largest page is the biggest document a markdown write can make (docmodel's node budget stops the read there).
const SIZES: [string, number][] = [
  ["small", 400],
  ["medium", 200 * 1024],
  ["largest", 4 << 20],
];

describe("a server write in the blocking pool", () => {
  for (const [name, bytes] of SIZES) {
    test(
      `${name} page: markdown, HTML and JSON targets and block ops land as in the room's transaction`,
      () => {
        seedNewBlockIds(7);
        const md = corpus(bytes);
        const first = fromMarkdown(md);
        // The page's first write into a blank room, then edits of it.
        const blank = newDoc();
        blank.transact(() => blank.getXmlFragment(FRAGMENT));
        both(blank, ...writeEdit(first), 1);
        const base = room(first);
        const current = readFull(base.getXmlFragment(FRAGMENT)).doc;
        const withIds = toMarkdownWith(current, { blockIds: true, pageTitle: undefined });
        // Every kind of target on the smaller pages; the edit people make most on the largest (time).
        const every = bytes <= 1 << 20;
        seedNewBlockIds(2);
        both(base, ...writeEdit(fromMarkdownOnto(current, edited(withIds))), 2);
        if (every) {
          seedNewBlockIds(3);
          both(base, ...writeEdit(fromMarkdownOnto(current, edited(md))), 3);
          seedNewBlockIds(4);
          both(base, ...writeEdit(fromHtmlOnto(current, "<h1>Plan</h1><p>html words</p>")), 4);
          const json = current.toJson() as { content: unknown[] };
          const target = validate({ ...json, content: json.content.slice(1) } as never);
          both(base, ...writeEdit(target), 5);
        }
        const blocks = ids(base);
        const ops: BlockOp[] = [
          { op: "append", blocks: [{ type: "paragraph", content: [{ type: "text", text: "appended" }] }] },
          { op: "insert_after", block_id: blocks[0] as string, markdown: "inserted **bold** words" },
          { op: "replace_text", block_id: blocks[1] as string, find: "Lorem", replace: "Ipsum" },
          { op: "set_attrs", block_id: blocks[0] as string, attrs: { level: 3 } },
          { op: "delete", block_id: blocks[2] as string },
          { op: "replace", block_id: blocks[3] as string, markdown: "replaced\n\n- a\n- b" },
        ] as BlockOp[];
        const applied = both(base, ...opsEdit(ops), 6);
        expect(applied.inlineUpdate).not.toBeNull();
        // A refused batch: nothing changes and the error is the same.
        const refused = [
          { op: "append", markdown: "never" },
          { op: "replace_text", block_id: blocks[1] as string, find: "zzz-not-there", replace: "x" },
        ] as BlockOp[];
        const none = both(base, ...opsEdit(refused), 7);
        expect(none.inlineUpdate).toBeNull();
        if (every) {
          const missing = [{ op: "delete", block_id: "nope" }] as BlockOp[];
          both(base, ...opsEdit(missing), 8);
          const invalid = [{ op: "append", blocks: [{ type: "nope" }] }] as BlockOp[];
          both(base, ...opsEdit(invalid), 9);
        }
      },
      SLOW,
    );
  }

  test("ops with floats reach the pool as they were", () => {
    const base = room(fromMarkdown("# Plan\n\nwords"));
    const ops = [{ op: "append", blocks: [{ type: "columns", content: [column(), column()] }] }] as BlockOp[];
    const [inline, edit] = opsEdit(ops);
    expect((edit as { ops: string }).ops).toContain('"width":50.0');
    both(base, inline, edit, 11);
  });

  test("a panic in the pool comes back as one: nothing applies", () => {
    const base = room(fromMarkdown("# Plan\n\nwords"));
    const t = transactReplica({ replica: replicaOf(base), edit: { kind: "write", target: new TextEncoder().encode("not wire text") }, depths: null });
    expect(t.panic).not.toBeNull();
    expect(t.update).toBeNull();
  });

  test("domain errors cross threads as they were", () => {
    const e = OmzError.domain(409, "docs_op_failed", "op 1: text not found", "Read the page again.");
    const back = errorFromWire(errorToWire(e)) as OmzError;
    expect([back.kind, back.code, back.message, back.hint, back.status(), back.cause]).toEqual([
      "domain",
      "docs_op_failed",
      "op 1: text not found",
      "Read the page again.",
      409,
      undefined,
    ]);
    const op = new OpError({ code: "text_not_found", index: 2, blockId: "b", find: "x" });
    const opBack = errorFromWire(errorToWire(op)) as OpError;
    expect(opBack).toBeInstanceOf(OpError);
    expect(opBack.toString()).toBe(op.toString());
  });
});

describe("a room's replica", () => {
  test("rebuilds the document from its log, and folds to the same state", () => {
    const d = newDoc();
    const log: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => log.push(u));
    d.transact(() => writeY(d.getXmlFragment(FRAGMENT), fromMarkdown(corpus(20_000))));
    for (let i = 0; i < 20; i++) {
      const cur = readFull(d.getXmlFragment(FRAGMENT)).doc;
      d.transact(() => writeY(d.getXmlFragment(FRAGMENT), fromMarkdownOnto(cur, `# Step ${i}\n\n${corpus(2_000, `-${i}`)}`)));
    }
    const replica: Replica = { updates: log, grouped: 0, client: d.clientID };
    const r = replicaDoc(replica);
    expect(r.clientID).toBe(d.clientID);
    expect(Buffer.from(Y.encodeStateAsUpdate(r)).equals(Buffer.from(Y.encodeStateAsUpdate(d)))).toBe(true);
    const folded = foldReplica(replica);
    expect(Buffer.from(folded.state).equals(Buffer.from(Y.encodeStateAsUpdate(d)))).toBe(true);
    expect(new Map(folded.sv)).toEqual(Y.decodeStateVector(Y.encodeStateVector(d)));
    // The read, the derive and the state diff from a replica are the room's.
    expect(work.readDoc({ replica }).doc).toEqual(docWire(readFull(d.getXmlFragment(FRAGMENT)).doc));
    const want = derivedWire(readFull(d.getXmlFragment(FRAGMENT)));
    expect(work.derive({ replica, fragment: true })).toEqual(want);
    const sv = Y.encodeStateVector(new Map([[d.clientID, 3]]));
    expect(work.state({ replica, sv })).toBe(Buffer.from(Y.encodeStateAsUpdate(d, sv)).toString("base64"));
  });

  test("applying a peer's update keeps the room's client id and the text's formatting items", () => {
    const d = newDoc();
    const client = d.clientID;
    const other = new Y.Doc();
    const text = other.getText("t");
    other.transact(() => {
      text.insert(0, "abc", { bold: true });
      text.format(1, 1, { bold: true });
    });
    applyUpdateLocal(d, Y.encodeStateAsUpdate(other));
    // An update holding the room's own items (a stored row it made) applies without a new client id.
    const own = new Y.Doc();
    own.clientID = client;
    own.getText("t").insert(0, "mine");
    applyUpdateLocal(d, Y.encodeStateAsUpdate(own));
    expect(d.clientID).toBe(client);
    // Yjs's own remote apply would have given the document a new id.
    const plain = new Y.Doc();
    plain.clientID = client;
    Y.applyUpdate(plain, Y.encodeStateAsUpdate(own));
    expect(plain.clientID).not.toBe(client);
    // No formatting cleanup: every item of the peer's update is kept as it came (yrs keeps them).
    const kept = new Y.Doc();
    applyUpdateLocal(kept, Y.encodeStateAsUpdate(other));
    expect(Buffer.from(Y.encodeStateAsUpdate(kept)).equals(Buffer.from(Y.encodeStateAsUpdate(other)))).toBe(true);
    // Later local edits see the new content at the right positions (stale search markers were dropped).
    const t = d.getText("t");
    d.transact(() => t.insert(t.length, "!"));
    expect(t.toString().endsWith("!")).toBe(true);
  });

  test("the load's depth check in the pool builds the index the load builds", () => {
    const d = newDoc();
    const rows: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => rows.push(u));
    d.transact(() => writeY(d.getXmlFragment(FRAGMENT), fromMarkdown(corpus(50_000))));
    const cur = readFull(d.getXmlFragment(FRAGMENT)).doc;
    d.transact(() => writeY(d.getXmlFragment(FRAGMENT), fromMarkdownOnto(cur, edited(corpus(50_000)))));
    rows.push(new Uint8Array([1, 2, 3]));
    const pre = prescan(rows, 5, true);
    const here = Depths.withSpans();
    for (const blob of rows) {
      const added = here.check(blob);
      if (!(added instanceof Added)) continue;
      try {
        const doc = new Y.Doc();
        applyUpdateLocal(doc, blob);
      } catch {
        // checked against the replayed doc below
      }
    }
    const rebuilt = depthsFromWire(pre.depths);
    expect(depthsFromWire(depthsWire(rebuilt)).equals(rebuilt)).toBe(true);
    expect(pre.refusals.length).toBe(3);
    expect(pre.applied.slice(0, 2)).toEqual([true, true]);
    // The room's own replay of the same rows.
    const replay = Depths.withSpans();
    const doc = new Y.Doc();
    doc.clientID = 5;
    doc.transact(() => {
      for (const blob of rows) {
        const added = replay.check(blob);
        if (!(added instanceof Added)) continue;
        try {
          applyUpdateLocal(doc, blob);
        } catch {
          continue;
        }
        replay.commit(added);
      }
    });
    expect(rebuilt.equals(replay)).toBe(true);
    expect(rebuilt.maxDepth()).toBe(replay.maxDepth());
  });

  test("the pool tasks run on a worker", async () => {
    setBlockingInline(false);
    const base = room(fromMarkdown(corpus(100_000)));
    const replica = replicaOf(base);
    const { runBlocking } = await import("../../core/index.ts");
    const t = await runBlocking<ReturnType<typeof tasks.transact>>("docs.transact", {
      replica,
      edit: { kind: "ops", ops: jsonText([{ op: "append", markdown: "pool words" }]) },
      depths: null,
    });
    expect(t.panic).toBeNull();
    const b = copy(base);
    applyUpdateLocal(b, t.update as Uint8Array);
    expect(read(b)).toContain("pool words");
    expect(b.clientID).toBe(base.clientID);
  });
});
