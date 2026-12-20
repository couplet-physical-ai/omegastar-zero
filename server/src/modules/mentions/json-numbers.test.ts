// JSON numbers as serde_json held them. A rich-text document read from a jsonb column keeps `1.0` and big
// integers when mentions strips person links. Core hands those numbers over as `F64` instances and raw JSON,
// not plain numbers. Cursor `usize` fields reject floats with 400 `invalid_cursor` and keep integers past 2^53,
// as serde did.

import { expect, test } from "bun:test";

import { OmzError, decodeCursor, jsonText, parseJson } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { Cursor } from "./handlers.ts";
import { linkedPeople, withoutLinkedPeople } from "./markup.ts";

const BIG = "12345678901234567890";
const PERSON = "01937c4e-5a6b-7c8d-9e0f-a1b2c3d4e5f6";

const DOC =
  `{"type":"doc","content":[{"type":"heading","attrs":{"level":1.0,"big":${BIG}},"content":[` +
  `{"type":"text","text":"Ada","marks":[{"type":"link","attrs":{"href":"person:${PERSON}"}}]},` +
  `{"type":"text","text":" wrote ","attrs":{"width":50.0,"ratio":0.5}}]}]}`;

/** A cursor as text, `usize`s as digits. */
function show(cursor: Cursor): string {
  return `{"kind":${cursor.kind},"offset":${cursor.offset}}`;
}

interface Refusal {
  status: number;
  code: string | undefined;
  fields: string[];
}

/** Reads `text` as `serde_json::from_slice::<Cursor>` does. On refusal, returns the status, code and field keys.
 * The refusal message follows the JSON library and is not compared. */
function cursorError(text: string): string | Refusal {
  try {
    return show(decodeCursor(Buffer.from(text).toString("base64url"), Cursor));
  } catch (error) {
    if (!(error instanceof OmzError)) throw error;
    const body = error.body().error;
    return { status: error.status(), code: body.code, fields: Object.keys(body.fields ?? {}).toSorted() };
  }
}

/** The 400 `invalid_cursor` a cursor serde refused answers with: no field keys. */
const REFUSED: Refusal = { status: 400, code: "invalid_cursor", fields: [] };

test("stripping_links_keeps_floats_and_big_integers", () => {
  const document = parseJson(DOC);
  expect(linkedPeople(document)).toEqual([PERSON]);
  const stripped = jsonText(withoutLinkedPeople(document));
  expect(stripped).toContain(`"attrs":{"big":${BIG},"level":1.0}`);
  expect(stripped).toContain('"attrs":{"ratio":0.5,"width":50.0}');
  expect(stripped).not.toContain("person:");
  // The document itself is left as it was.
  expect(jsonText(document)).toContain(`person:${PERSON}`);
});

test(
  "a_document_stored_in_jsonb_keeps_its_numbers_when_stripped",
  async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    try {
      await db.sql.unsafe("CREATE SCHEMA IF NOT EXISTS omz");
      await db.sql.unsafe("CREATE TABLE omz.mentions_doc_test (body jsonb NOT NULL)");
      await db.sql.unsafe("INSERT INTO omz.mentions_doc_test (body) VALUES ($1::text::jsonb)", [DOC]);
      const rows = await db.sql.unsafe<{ body: unknown }[]>("SELECT body FROM omz.mentions_doc_test");
      const stored = rows[0]?.body;
      expect(linkedPeople(stored)).toEqual([PERSON]);
      const stripped = jsonText(withoutLinkedPeople(stored));
      expect(stripped).toContain(`"attrs":{"big":${BIG},"level":1.0}`);
      expect(stripped).toContain('"attrs":{"ratio":0.5,"width":50.0}');
    } finally {
      await db.close();
      await temp.drop();
    }
  },
  60_000,
);

test("cursor_fields_read_numbers_as_serde_did", () => {
  expect(cursorError('{"kind":1,"offset":20}')).toBe('{"kind":1,"offset":20}');
  expect(cursorError("[1,20]")).toBe('{"kind":1,"offset":20}');
  // Unknown keys are ignored: `Cursor` does not deny them.
  expect(cursorError('{"kind":1,"offset":20,"x":[1.5]}')).toBe('{"kind":1,"offset":20}');
  expect(cursorError("[0.0,1]")).toEqual(REFUSED);
  // serde refused large floats too (`1e21`, and `18446744073709551616`, which it read as a float).
  expect(cursorError('{"kind":0,"offset":1e21}')).toEqual(REFUSED);
  expect(cursorError(`{"kind":0,"offset":${BIG}}`)).toBe(`{"kind":0,"offset":${BIG}}`);
  expect(cursorError('{"kind":0,"offset":18446744073709551615}')).toBe('{"kind":0,"offset":18446744073709551615}');
  expect(cursorError('{"kind":0,"offset":18446744073709551616}')).toEqual(REFUSED);
  expect(cursorError('{"offset":-1}')).toEqual(REFUSED);
  expect(cursorError("[1]")).toEqual(REFUSED);
  expect(cursorError("1.0")).toEqual(REFUSED);
  expect(cursorError(BIG)).toEqual(REFUSED);
});

// `serde_json::from_slice::<Cursor>` refusals answer 400 `invalid_cursor` (the message names serde's position,
// which follows the JSON library and is not compared).
test("cursor_errors_carry_serde_json_positions", () => {
  expect(cursorError('{"kind":0,"offset":-1}')).toEqual(REFUSED);
  expect(cursorError('{"kind":0,"offset":"x"}')).toEqual(REFUSED);
  expect(cursorError('{"kind":0,"offset":1.0}')).toEqual(REFUSED);
  expect(cursorError('{"kind":0,"kind":1,"offset":0}')).toEqual(REFUSED);
  expect(cursorError('{"offset":0}')).toEqual(REFUSED);
});
