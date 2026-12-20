// The schemas and serializers reproduce serde defaults, skipped fields, key order, sorted maps and flattened placement.

import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { deserializeJsonText, F64, jsonText as coreJsonText, parseJson, SerdeError } from "../../../core/index.ts";
import { fromJson } from "../plugins/model.ts";
import {
  LAYOUT_SCHEMA,
  LayoutNodeSchema,
  LayoutOpSchema,
  LayoutSchema,
  MARK,
  MyOverlaySchema,
  OverlayPutSchema,
  OverlaySchema,
  cloneLayoutNode,
  jsonText,
  layoutEmpty,
  layoutJson,
  layoutOpAddress,
  markOf,
  overlayFromRow,
  placementOf,
  serializeLayout,
  serializeLayoutNode,
  serializeLayoutOp,
  serializeMyOverlay,
  serializeOverlay,
  setValuesFrom,
} from "./model.ts";

/** `serde_json::from_str::<T>(text)` through core's serde layer (as `Json<T>` and sqlx's `Json<T>` read). */
function read<S extends z.ZodType>(schema: S, text: string): z.output<S> {
  return deserializeJsonText(text, schema);
}

/** Whether `text` is refused (a `SerdeError`); its wording follows the reader and is not compared. */
function refuses(schema: z.ZodType, text: string): boolean {
  try {
    read(schema, text);
    return false;
  } catch (error) {
    if (error instanceof SerdeError) return true;
    throw error;
  }
}

/** A `move` op with this `index`. */
function moveAt(index: string): string {
  return `{"op":"move","target":"space:a","index":${index}}`;
}

/** A layout with one warning whose `op` is `at`. */
function warnedAt(at: string): string {
  return (
    '{"schema":"omegastar-layout/1","revision":"","base":"","global":[],"spaces":[],"pages":{},' +
    `"warnings":[{"overlay":"o","op":${at},"code":"locked","target":"space:a"}]}`
  );
}

/** An overlay whose `updated_at` is `text`. */
function overlayAt(text: string): string {
  return (
    '{"slug":"s","name":"n","scope":"org","audience":{},"priority":1,"enabled":true,"locked":false,"ops":[],' +
    `"revision":3,"updated_at":${JSON.stringify(text)}}`
  );
}

/** The cause of an overlay row's decoding error; fails the test when the row decodes. */
function rowCause(row: Record<string, unknown>): unknown {
  try {
    overlayFromRow(row);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).cause;
  }
  throw new Error("the row decoded");
}

describe("layout::model", () => {
  test("nodes skip empty fields and keep declaration order", () => {
    const node = read(
      LayoutNodeSchema,
      '{"children":[{"id":"c"}],"props":{"z":1,"a":{"y":2,"b":3}},"params":{"q":"1","b":"2"},"hidden":true,' +
        '"plugin":null,"title":"T","id":"n","extra":"ignored"}',
    );
    expect(JSON.stringify(serializeLayoutNode(node))).toBe(
      '{"id":"n","title":"T","hidden":true,"params":{"b":"2","q":"1"},"props":{"a":{"b":3,"y":2},"z":1},"children":[{"id":"c"}]}',
    );
    expect(refuses(LayoutNodeSchema, '{"id":"n","props":null}')).toBe(true);
    expect(refuses(LayoutNodeSchema, '{"id":"n","props":[1]}')).toBe(true);
    expect(refuses(LayoutNodeSchema, '{"id":"n","hidden":null}')).toBe(true);
    expect(refuses(LayoutNodeSchema, '{"id":"n","params":{"a":1}}')).toBe(true);
    expect(refuses(LayoutNodeSchema, "{}")).toBe(true);
    // Nested nodes are nodes too (every level of nav, sections and children), with their defaults.
    expect(refuses(LayoutNodeSchema, '{"id":"a","nav":[{"id":"b","sections":[{"children":[{}]}]}]}')).toBe(true);
    const deep = read(LayoutNodeSchema, '{"id":"a","nav":[{"id":"b","sections":[{"id":"c","children":[{"id":"d"}]}]}]}');
    expect(deep.nav[0]?.sections[0]?.children[0]).toEqual({
      id: "d",
      hidden: false,
      locked: false,
      props: {},
      nav: [],
      sections: [],
      children: [],
    });
  });

  test("layouts default every field and sort pages", () => {
    const layout = read(LayoutSchema, '{"pages":{"b":{"id":"b"},"a":{"id":"a"}}}');
    expect(JSON.stringify(serializeLayout(layout))).toBe(
      '{"schema":"","revision":"","base":"","global":[],"spaces":[],"pages":{"a":{"id":"a"},"b":{"id":"b"}},"warnings":[]}',
    );
    const numbered = read(LayoutSchema, '{"pages":{"a":{"id":"a"},"9":{"id":"9"},"10":{"id":"10","props":{"2":0,"10":1}}}}');
    expect(layoutJson(numbered)).toBe(
      '{"schema":"","revision":"","base":"","global":[],"spaces":[],' +
        '"pages":{"10":{"id":"10","props":{"10":1,"2":0}},"9":{"id":"9"},"a":{"id":"a"}},"warnings":[]}',
    );
    expect(refuses(LayoutSchema, '{"warnings":[{"overlay":"o","op":-1,"code":"c","target":"t"}]}')).toBe(true);
    expect(refuses(LayoutSchema, '{"global":null}')).toBe(true);
    expect(layoutEmpty("empty")).toEqual({
      schema: LAYOUT_SCHEMA,
      revision: "",
      base: "empty",
      global: [],
      spaces: [],
      pages: {},
      warnings: [],
    });
  });

  test("ops are tagged on op with the placement flattened", () => {
    const move = read(LayoutOpSchema, '{"index":2,"parent":"space:a","target":"space:a/nav:b","op":"move"}');
    expect(move).toEqual({ op: "move", target: "space:a/nav:b", parent: "space:a", place: { index: 2n } });
    expect(JSON.stringify(serializeLayoutOp(move))).toBe(
      '{"op":"move","target":"space:a/nav:b","parent":"space:a","index":2}',
    );
    const add = read(LayoutOpSchema, '{"op":"add","parent":"space","node":{"id":"x"},"after":"y","before":null}');
    expect(JSON.stringify(serializeLayoutOp(add))).toBe('{"op":"add","parent":"space","node":{"id":"x"},"after":"y"}');
    expect(placementOf(add)).toEqual({ after: "y" });
    expect(placementOf(read(LayoutOpSchema, '{"op":"hide","target":"x","index":3}'))).toEqual({});
    expect(layoutOpAddress(add)).toBe("space");
    expect(layoutOpAddress(move)).toBe("space:a/nav:b");
    const set = read(LayoutOpSchema, '{"op":"set","target":"page:a","values":{"props":{"b":null,"a":1}}}');
    expect(JSON.stringify(serializeLayoutOp(set))).toBe('{"op":"set","target":"page:a","values":{"props":{"a":1,"b":null}}}');
    expect(refuses(LayoutOpSchema, '{"op":"set","target":"page:a"}')).toBe(true);
    expect(refuses(LayoutOpSchema, '{"target":"page:a"}')).toBe(true);
    expect(refuses(LayoutOpSchema, '{"op":"flip","target":"page:a"}')).toBe(true);
    expect(refuses(LayoutOpSchema, '{"op":"move","target":"x","index":1.5}')).toBe(true);
    expect(refuses(LayoutOpSchema, '"hide"')).toBe(true);
  });

  test("overlay inputs take serde defaults", () => {
    const put = read(OverlayPutSchema, '{"name":"n","scope":"org","ops":[]}');
    expect([put.priority, put.enabled, put.locked, put.audience]).toEqual([
      0,
      true,
      false,
      { everyone: false, people: [], roles: [], groups: [] },
    ]);
    expect(refuses(OverlayPutSchema, '{"name":"n","scope":"team","ops":[]}')).toBe(true);
    expect(refuses(OverlayPutSchema, '{"name":"n","scope":"org","ops":[],"priority":2147483648}')).toBe(true);
    expect(refuses(OverlayPutSchema, '{"name":"n","scope":"org"}')).toBe(true);
    const mine = read(MyOverlaySchema, '{"ops":[{"op":"hide","target":"space:a"}]}');
    expect(JSON.stringify(serializeMyOverlay(mine))).toBe('{"ops":[{"op":"hide","target":"space:a"}],"revision":0}');
  });

  test("overlays read their time as chrono's DateTime<Utc>", () => {
    const at = overlayAt;
    expect(read(OverlaySchema, at("2026-01-01T02:00:00+02:00"))).toMatchObject({ revision: 3n, updated_at: "2026-01-01T00:00:00Z" });
    expect(refuses(OverlaySchema, at("x"))).toBe(true);
  });

  test("overlay rows decode like sqlx", () => {
    const overlay = overlayFromRow({
      slug: "team",
      name: "Team",
      scope: "audience",
      audience: { roles: ["ops"] },
      priority: 3,
      enabled: true,
      locked: false,
      ops: [{ op: "hide", target: "space:a" }],
      revision: "7",
      updated_at: "2026-12-19 10:00:00.1234+02",
    });
    expect(JSON.stringify(serializeOverlay(overlay))).toBe(
      '{"slug":"team","name":"Team","scope":"audience","audience":{"everyone":false,"people":[],"roles":["ops"],"groups":[]},' +
        '"priority":3,"enabled":true,"locked":false,"ops":[{"op":"hide","target":"space:a"}],"revision":7,' +
        '"updated_at":"2026-12-19T08:00:00.123400Z"}',
    );
    // Bad columns fail decoding; tests do not compare driver-specific error text. The decoder rejects an unknown enum.
    // The serde reader rejects invalid jsonb, and its error is the cause.
    const scope = rowCause({ ...overlay, scope: "team" });
    expect(scope).toBeInstanceOf(Error);
    expect(scope).not.toBeInstanceOf(SerdeError);
    expect(rowCause({ ...overlay, ops: [{ op: "hide" }] })).toBeInstanceOf(SerdeError);
    expect(rowCause({ ...overlay, audience: { everyone: 1 } })).toBeInstanceOf(SerdeError);
  });

  test("numbers read back from jsonb keep serde's text", () => {
    // `Db` reads jsonb with core's parseJson: floats such as `1.0` are F64s, integers past 2^53 raw JSON.
    const stored = parseJson(
      '{"schema":"omegastar-layout/1","pages":{"10":{"id":"10","props":{"w":1.0,"big":12345678901234567890,"n":{"x":-0.0,"y":[1e-7,2]}}},' +
        '"9":{"id":"9","props":{"10":2.50,"2":3}}}}',
    );
    const layout = fromJson(LayoutSchema, stored);
    const page = layout.pages["10"];
    expect(page?.props.w).toBeInstanceOf(F64);
    const text =
      '{"schema":"omegastar-layout/1","revision":"","base":"","global":[],"spaces":[],' +
      '"pages":{"10":{"id":"10","props":{"big":12345678901234567890,"n":{"x":-0.0,"y":[1e-7,2]},"w":1.0}},' +
      '"9":{"id":"9","props":{"10":2.5,"2":3}}},"warnings":[]}';
    expect(layoutJson(layout)).toBe(text);
    // Copies keep the leaves; the one writer also takes bigints, raw JSON and undefined members.
    const copy = cloneLayoutNode(page as never);
    expect(copy.props.w).toBeInstanceOf(F64);
    expect(jsonText({ a: 1n, b: JSON.rawJSON("9007199254740993"), c: undefined, d: [undefined, new F64(5)] })).toBe(
      '{"a":1,"b":9007199254740993,"d":[null,5.0]}',
    );
    expect(jsonText({ a: 1n, b: JSON.rawJSON("9007199254740993"), d: [null, new F64(5)] })).toBe(
      coreJsonText({ a: 1n, b: JSON.rawJSON("9007199254740993"), d: [null, new F64(5)] }),
    );
    // `i64` fields: floats are refused as serde refuses them, big integers stay exact.
    const op = fromJson(LayoutOpSchema, parseJson('{"op":"move","target":"space:a","index":9223372036854775807}'));
    expect(op).toMatchObject({ place: { index: 2n ** 63n - 1n } });
    expect(JSON.stringify(serializeLayoutOp(op))).toBe('{"op":"move","target":"space:a","index":9223372036854775807}');
    expect(() => fromJson(LayoutOpSchema, parseJson('{"op":"move","target":"space:a","index":1.0}'))).toThrow(SerdeError);
    expect(() => fromJson(LayoutOpSchema, parseJson('{"op":"set","target":"a","values":{"props":1.0}}'))).toThrow(SerdeError);
    const mine = fromJson(MyOverlaySchema, parseJson('{"ops":[],"revision":9007199254740993}'));
    expect(jsonText(serializeMyOverlay(mine))).toBe('{"ops":[],"revision":9007199254740993}');
    expect(() => fromJson(OverlayPutSchema, parseJson('{"name":"n","scope":"org","ops":[],"priority":1.0}'))).toThrow(SerdeError);
  });

  // Body and stored `i64`/`usize` fields preserve integers above 2^53. Serializers write plain integers and reject
  // values outside serde's ranges.
  test("integer fields stay exact beyond 2^53", () => {
    for (const n of ["9007199254740993", "-9007199254740993", "9223372036854775807", "-9223372036854775808"]) {
      const body = read(LayoutOpSchema, moveAt(n));
      expect(body).toMatchObject({ place: { index: BigInt(n) } });
      expect(jsonText(serializeLayoutOp(body))).toBe(moveAt(n));
      expect(jsonText(serializeLayoutOp(fromJson(LayoutOpSchema, parseJson(moveAt(n)))))).toBe(moveAt(n));
    }
    expect(refuses(LayoutOpSchema, moveAt("9223372036854775808"))).toBe(true);
    expect(refuses(LayoutOpSchema, moveAt("-9223372036854775809"))).toBe(true);

    // `LayoutWarning.op` is a `usize`.
    for (const n of ["9007199254740993", "18446744073709551615", "0"]) {
      const read1 = read(LayoutSchema, warnedAt(n));
      expect(read1.warnings[0]?.op).toBe(BigInt(n));
      expect(layoutJson(read1)).toBe(warnedAt(n));
    }
    expect(refuses(LayoutSchema, warnedAt("-1"))).toBe(true);
    expect(refuses(LayoutSchema, warnedAt("18446744073709551616"))).toBe(true);

    // `MyOverlay.revision` (a body) and `Overlay.revision` (a column) are `i64`s.
    for (const n of ["9007199254740993", "-9223372036854775808", "9223372036854775807"]) {
      const mine = read(MyOverlaySchema, `{"ops":[],"revision":${n}}`);
      expect(mine.revision).toBe(BigInt(n));
      expect(jsonText(serializeMyOverlay(mine))).toBe(`{"ops":[],"revision":${n}}`);
      const row = overlayFromRow({
        slug: "s",
        name: "n",
        scope: "org",
        audience: {},
        priority: 1,
        enabled: true,
        locked: false,
        ops: [],
        revision: BigInt(n),
        updated_at: "2026-12-19 10:00:00+00",
      });
      expect(jsonText(serializeOverlay(row))).toContain(`"revision":${n},`);
    }
    expect(refuses(MyOverlaySchema, '{"ops":[],"revision":9223372036854775808}')).toBe(true);
  });

  test("marks clone with their node and never serialize", () => {
    const node = fromJson(LayoutNodeSchema, { id: "a", props: { v: { w: 1 } }, nav: [{ id: "b" }] });
    markOf(node).added = true;
    const copy = cloneLayoutNode(node);
    expect(copy[MARK]).toEqual({ added: true, lockedHide: false });
    (copy.props.v as Record<string, unknown>).w = 2;
    expect(node.props).toEqual({ v: { w: 1 } });
    expect(JSON.stringify(node)).not.toContain("added");
    expect(setValuesFrom(node)).toEqual({ props: { v: { w: 1 } } });
  });
});
