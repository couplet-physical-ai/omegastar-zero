import { describe, expect, test } from "bun:test";

import { deserializeJsonText, jsonText, parseJson, SerdeError, uuidFromU128 } from "../../core/index.ts";
import { CopyInSchema, attachmentIds, copyIn as fromBody, remapped, rootTitle } from "./copy.ts";

/** `serde_json::from_str::<CopyIn>(text)` (core's serde layer), defaults filled in. */
function copyIn(text: string) {
  return fromBody(deserializeJsonText(text, CopyInSchema));
}

/** `err <kind>` when serde refuses a `CopyIn` body (`data` is 422), else "ok". */
function refusal(text: string): string {
  try {
    deserializeJsonText(text, CopyInSchema);
  } catch (e) {
    if (e instanceof SerdeError) return `err ${e.kind}`;
    throw e;
  }
  return "ok";
}
import { Format, parse } from "./pages.ts";

describe("copy", () => {
  test("the root title defaults to copy of", () => {
    expect(rootTitle(null, " Plan ")).toBe("Copy of Plan");
    expect(rootTitle("  ", "Plan")).toBe("Copy of Plan");
    expect(rootTitle(" Mine ", "Plan")).toBe("Mine");
    expect([...rootTitle(null, "x".repeat(600))].length).toBe(500);
  });

  test("parent id null differs from absent and flags default", () => {
    const absent = copyIn('{}');
    expect(absent.parent_id).toBeUndefined();
    expect(absent.include_attachments && absent.include_labels).toBe(true);
    expect(!absent.include_children && !absent.widen && !absent.dry_run).toBe(true);
    const nul = copyIn('{"parent_id":null}');
    expect(nul.parent_id).toBeNull();
    expect(refusal('{"nope":1}')).toBe("err data");
  });

  test("attachment ids move to the copies", () => {
    const doc = parse(Format.Json, {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
    } as never);
    expect(remapped(doc, new Map())).toBe(doc);
    const v = { a: [{ attachmentId: "old" }, { attachmentId: "keep" }] };
    attachmentIds(v, new Map([["old", "new"]]));
    expect(v).toEqual({ a: [{ attachmentId: "new" }, { attachmentId: "keep" }] });
  });

  // TS-only: serde `Uuid` forms and the defaults of every flag.
  test("copy bodies read uuids as serde does and keep the flag defaults", () => {
    const id = uuidFromU128(0xa1n);
    const present = copyIn(JSON.stringify({ parent_id: `urn:uuid:${id}`, after_id: id, title: null }));
    expect(present.parent_id).toBe(id);
    expect(present.after_id).toBe(id);
    expect(present.title).toBeNull();
    expect(refusal('{"parent_id":"nope"}')).toBe("err data");
    expect(refusal('{"include_labels":null}')).toBe("err data");
    expect(copyIn('{"include_labels":false}').include_labels).toBe(false);
  });

  test("attachment ids move and stored floats keep their text", () => {
    const v = parseJson('{"a":[{"attachmentId":"old","w":1.0},{"attachmentId":"keep","n":12345678901234567890}]}');
    attachmentIds(v, new Map([["old", "new"]]));
    expect(jsonText(v)).toBe('{"a":[{"attachmentId":"new","w":1.0},{"attachmentId":"keep","n":12345678901234567890}]}');
    const stored = parseJson(
      '{"type":"doc","content":[{"type":"columns","content":[' +
        '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]},' +
        '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","content":[{"type":"text","text":"b"}]}]}' +
        "]}]}",
    );
    const doc = parse(Format.Json, stored as never);
    const moved = remapped(doc, new Map([["x", "y"]]));
    expect(jsonText(moved.toJson())).toContain('"width":50.0');
    expect(jsonText(doc.toJson())).toBe(jsonText(moved.toJson()));
  });
});
