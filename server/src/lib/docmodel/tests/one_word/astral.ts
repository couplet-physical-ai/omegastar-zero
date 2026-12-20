// Test emoji, ZWJ sequences, flags, skin tones, and CJK extension B in whole-page writes on Utf16/Bytes pages.
// Stored text matches the request without U+FFFD. A UTF-16 peer replaying the update reads the same text,
// with no cut inside a surrogate pair.
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  type Json,
  UnreadInline,
  WriteSource,
  fromHtmlOnto,
  fromMarkdownOnto,
  readY,
  validate,
  writeY,
  writeYChecked,
} from "../../index.ts";
import * as json from "../../json.ts";
import { FORMATS, type Res, debugRefusal, fail, msg, ok, replaceAll, source, ydoc } from "./pages.ts";

/** (stored, requested): each pair differs inside one astral character's UTF-16 low half or around it. */
export const CASES: readonly (readonly [string, string])[] = [
  ["a😀b", "a😁b"],
  ["x👨\u{200d}👩\u{200d}👧y", "x👨\u{200d}👩\u{200d}👦y"],
  ["🇺🇸 flag", "🇺🇦 flag"],
  ["𠀀𠀁", "𠀀𠀂"],
  ["ok 👍🏻", "ok 👍🏿"],
  ["😀", "plain"],
  ["plain", "😀"],
  ["é😀", "é😀😀"],
  ["😀😀😀", "😀😁😀"],
];

const p = (id: string, t: string): Json => ({
  type: "paragraph",
  attrs: { blockId: id },
  content: [{ type: "text", text: t }],
});

function page(text: string): Doc {
  const bold: Json = {
    type: "paragraph",
    attrs: { blockId: "astralb01x" },
    content: [
      { type: "text", text: "lead 🎉 " },
      { type: "text", text, marks: [{ type: "bold" }] },
    ],
  };
  return validate({ type: "doc", content: [p("astralp01x", text), bold] });
}

/** The agent's write-back of `read` in `format` with every `old` replaced by `new`. */
function writeBack(y: Y.Doc, f: Y.XmlFragment, format: number, [old, neu]: readonly [string, string]): Res<undefined> {
  const read = readY(f);
  const text = replaceAll(source(read, format), old, neu);
  let next: Doc;
  let src: WriteSource;
  switch (format) {
    case 0:
      next = fromMarkdownOnto(read, text);
      src = WriteSource.Markdown(text);
      break;
    case 1:
      next = fromHtmlOnto(read, text);
      src = WriteSource.Html(text);
      break;
    default:
      try {
        next = validate(json.parse(text));
      } catch (e) {
        return fail(msg(e));
      }
      src = WriteSource.Json;
  }
  try {
    y.transact(() => {
      writeYChecked(f, next, src);
    });
  } catch (e) {
    if (e instanceof UnreadInline) return fail(debugRefusal(e));
    throw e;
  }
  return ok(undefined);
}

/** The page as a UTF-16 peer reads it after replaying `delta` on the old state `before`. */
export function peerReads(before: Uint8Array, delta: Uint8Array): Doc {
  const peer = new Y.Doc();
  const f = peer.getXmlFragment(FRAGMENT);
  peer.transact(() => {
    for (const u of [before, delta]) Y.applyUpdate(peer, u);
  });
  return readY(f);
}

/**
 * One case. The Bytes run (`utf16 = false`) builds the same yjs page as the Utf16 run: the test feeds Yjs no index
 * and reads no length, so nothing needs converting.
 */
export function run(old: string, neu: string, format: number, utf16: boolean): Res<undefined> {
  const [y, f] = ydoc(utf16);
  y.transact(() => writeY(f, page(old)));
  const sv = Y.encodeStateVector(y);
  const before = Y.encodeStateAsUpdate(y);
  const w = writeBack(y, f, format, [old, neu]);
  if (!w.ok) return w;
  const want = page(neu);
  const got = readY(f);
  if (got.root().plainText() !== want.root().plainText()) {
    return fail(`reads ${JSON.stringify(got.root().plainText())}, asked ${JSON.stringify(want.root().plainText())}`);
  }
  const stored = f.toString();
  const delta = Y.encodeStateAsUpdate(y, sv);
  const peer = peerReads(before, delta);
  if (stored.includes("\u{fffd}")) return fail(`U+FFFD stored: ${stored}`);
  if (!peer.eq(got)) return fail(`a UTF-16 peer replaying the write reads ${json.stringify(peer.toJson())}`);
  return ok(undefined);
}

export function everyCase(): string[] {
  const failed: string[] = [];
  for (const [old, neu] of CASES) {
    FORMATS.forEach((name, format) => {
      for (const utf16 of [true, false]) {
        const r = run(old, neu, format, utf16);
        if (!r.ok) failed.push(`${JSON.stringify(old)} → ${JSON.stringify(neu)} ${name} utf16=${utf16}: ${r.err}`);
      }
    });
  }
  return failed;
}
