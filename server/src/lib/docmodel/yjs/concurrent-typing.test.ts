// A person types next to text that an agent or API edit replaces at the same time.
// The server writes the edit with `writeY` on its copy of the page,
// while the person's keystrokes are still on their way.
// Once both copies have each other's updates, every typed character is on the page exactly once,
// on either side of the new text.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import type { Json } from "../json.ts";
import { validate } from "../validate.ts";
import { FRAGMENT, readY } from "./mod.ts";
import { writeY } from "./write.ts";

/** One paragraph with block id `para01` and the given text runs (`bold` marks a run bold). */
function page(runs: { text: string; bold?: boolean }[]): Json {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "para01", textAlign: null, indent: 0 },
        content: runs.map((r): Json => (r.bold === true ? { type: "text", text: r.text, marks: [{ type: "bold" }] } : { type: "text", text: r.text })),
      },
    ],
  };
}

/** The paragraph's text as the page reads, and which characters are bold. */
function read(y: Y.Doc): { text: string; bold: string } {
  const p = readY(y.getXmlFragment(FRAGMENT)).blocks()[0];
  let text = "";
  let bold = "";
  for (const n of p?.content ?? []) {
    const t = n.text ?? "";
    text += t;
    if (n.marks.some((m) => m.type === "bold")) bold += t;
  }
  return { text, bold };
}

/** Runs the race: the server's copy gets client id `server`, the person's copy `person`. */
function race(opts: { server: number; person: number; at: number; typed: string; next: Json }): { text: string; bold: string } {
  const server = new Y.Doc();
  server.clientID = opts.server;
  server.transact(() => writeY(server.getXmlFragment(FRAGMENT), validate(page([{ text: "Hello world" }]))));

  const person = new Y.Doc();
  person.clientID = opts.person;
  Y.applyUpdate(person, Y.encodeStateAsUpdate(server));
  const before = Y.encodeStateVector(person);
  const run = person.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
  (run.get(0) as Y.XmlText).insert(opts.at, opts.typed);
  const keystrokes = Y.encodeStateAsUpdate(person, before);

  const serverBefore = Y.encodeStateVector(server);
  server.transact(() => writeY(server.getXmlFragment(FRAGMENT), validate(opts.next)));
  const edit = Y.encodeStateAsUpdate(server, serverBefore);

  Y.applyUpdate(server, keystrokes);
  Y.applyUpdate(person, edit);
  const seen = read(server);
  expect(read(person)).toEqual(seen);
  return seen;
}

const TYPED = "xyz";

describe("typing beside a concurrent replace", () => {
  for (const [server, person] of [
    [1, 2],
    [2, 1],
  ] as const) {
    test(`text typed where the replaced text starts is kept (client ids ${server} and ${person})`, () => {
      const { text } = race({ server, person, at: 6, typed: TYPED, next: page([{ text: "Hello there" }]) });
      expect(["Hello xyzthere", "Hello therexyz"]).toContain(text);
    });

    test(`text typed where the replaced text ends is kept (client ids ${server} and ${person})`, () => {
      const { text } = race({ server, person, at: 11, typed: TYPED, next: page([{ text: "Hello there" }]) });
      expect(["Hello xyzthere", "Hello therexyz"]).toContain(text);
    });

    test(`text typed beside replaced text that turns bold is kept, bold or not (client ids ${server} and ${person})`, () => {
      const next = page([{ text: "Hello " }, { text: "there", bold: true }]);
      const { text, bold } = race({ server, person, at: 6, typed: TYPED, next });
      expect(["Hello xyzthere", "Hello therexyz"]).toContain(text);
      expect(["there", "xyzthere", "therexyz"]).toContain(bold);
    });
  }
});
