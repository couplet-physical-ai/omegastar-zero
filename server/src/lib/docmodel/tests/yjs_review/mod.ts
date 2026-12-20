// Shared helpers for this test directory: case counts, interop builders, y-tiptap batch checks and local assertions.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { OpError, readY } from "../../index.ts";
import type { Doc } from "../../index.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { nodeEq } from "../../model.ts";
import { batchDir, run as nodeRun, workdir } from "../interop/node.ts";

/** Cases per property run (`DOCMODEL_CASES` raises it for a long run). */
export function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  if (v === undefined || !/^\d+$/.test(v)) return dflt;
  const n = Number(v);
  return n <= 0xffff_ffff ? n : dflt;
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** A Yjs state as an interop case: the full update and the document Rust reads from it. */
export function interopCase(y: Y.Doc, frag: Y.XmlFragment): JsonObject {
  const update = Y.encodeStateAsUpdate(y);
  const read = readY(frag);
  return { updates: [b64(update)], expected: read.toJson() };
}

/** A Yjs state y-tiptap must take unchanged, with no JSON to compare (Rust reads only part of the page). */
export function stateCase(y: Y.Doc): JsonObject {
  const update = Y.encodeStateAsUpdate(y);
  return { updates: [b64(update)], expected: null };
}

/** `interopCase`, comparing JSON only when the whole page is readable (deeper content is kept, not read). */
export function keptCase(y: Y.Doc, frag: Y.XmlFragment, readable: boolean): JsonObject {
  const v = interopCase(y, frag);
  if (!readable) v.expected = null;
  return v;
}

/** Runs y-tiptap over `states` (name, case) as one batch: every state must be taken unchanged. */
export function acceptStates(batch: string, states: [string, Json][]): void {
  const work = workdir();
  if (work === undefined) return;
  const dir = batchDir(batch);
  for (const [name, v] of states) writeFileSync(join(dir, `${name}.rust.json`), json.stringify(v));
  const out = nodeRun(work, "accept", dir, 600);
  const report = text(out.stdout);
  check(out.status === 0, () => `y-tiptap refused or altered Rust's Yjs:\n${report}\n${text(out.stderr)}`);
  let parsed: Json;
  try {
    parsed = JSON.parse(report) as Json;
  } catch (e) {
    throw new Error(`${String(e)}: ${report}`, { cause: e });
  }
  const checked = json.isObject(parsed) ? json.get(parsed, "checked") : undefined;
  check(checked === states.length, () => `checked ${String(checked)}, want ${states.length}`);
  console.error(`y-tiptap accepted ${states.length} Yjs states (${batch})`);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

function text(v: string | Uint8Array): string {
  return typeof v === "string" ? v : Buffer.from(v).toString("utf8");
}

/** A test assertion that fails with `msg()`. */
export function check(cond: boolean, msg: () => string): asserts cond {
  if (!cond) throw new Error(msg());
}

/** `assert_eq!` on documents. */
export function checkDocEq(got: Doc, want: Doc, msg: () => string): void {
  check(nodeEq(got.root(), want.root()), () => `${msg()}\nleft  ${json.stringify(got.toJson())}\nright ${json.stringify(want.toJson())}`);
}

/** A failed case of a property (Rust `Err(String)`), as opposed to a panic. */
export class CaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaseError";
  }
}

/** Rust `.map_err(|e| format!("{tag}: {e}"))` over a fallible case. */
export function tagged<T>(tag: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof CaseError) throw new CaseError(`${tag}: ${e.message}`);
    throw e;
  }
}

/** `Result<T, OpError>`: any other thrown error is a bug and propagates. */
export type Res<T> = { ok: true; value: T } | { ok: false; err: OpError };

export function attempt<T>(f: () => T): Res<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof OpError) return { ok: false, err: e };
    throw e;
  }
}

/** Rust `{:?}` of a `Result<_, OpError>` for messages. */
export function showRes<T>(r: Res<T>, show: (v: T) => string): string {
  if (r.ok) return `Ok(${show(r.value)})`;
  return `Err(${errJson(r.err)})`;
}

/** The serde shape of an error, for messages (an unported `toJSON` falls back to `Display`). */
export function errJson(e: OpError): string {
  try {
    return json.stringify(e.toJSON());
  } catch {
    return String(e);
  }
}

export function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** `y.transact().state_vector()`, encoded (v1 sorts clients, so equal vectors encode equally). */
export function stateVector(y: Y.Doc): Uint8Array {
  return Y.encodeStateVector(y);
}

/** Rust `str::replacen(from, to, 1)`. */
export function replaceFirst(s: string, from: string, to: string): string {
  const i = s.indexOf(from);
  return i < 0 ? s : s.slice(0, i) + to + s.slice(i + from.length);
}

/** The child elements of a Yjs parent (`children()` filtered to `XmlOut::Element`). */
export function elements(parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] {
  return parent.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);
}

/** `e.get_attribute(txn, name).map(|v| v.to_string(txn))`. */
export function attrString(e: Y.XmlElement, name: string): string | undefined {
  const v = e.getAttribute(name) as unknown;
  return v === undefined ? undefined : String(v);
}
