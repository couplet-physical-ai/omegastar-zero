// Oracle for rule 1 after writes: only holders kept in place with unread content may differ from the model.
import { type Doc, Node, type PageRead, SCHEMA_JSON, SchemaError, readFull, validate } from "../../index.ts";
import * as json from "../../json.ts";
import { canonJson } from "./harness.ts";
import { CaseError } from "./mod.ts";
import { type Page, TEXT_HOSTS, checkPlanted } from "./unread.ts";

/**
 * After a write, planted elements remain unchanged unless their holders were deleted. Each stays reported.
 * The read matches the model except for holders reduced to unread content; each such holder contains a planted element.
 */
export function afterWrite(pg: Page, expected: Doc, deleted: ReadonlySet<string>): void {
  checkPlanted(pg, deleted);
  const after = readFull(pg.f);
  try {
    validate(after.doc.toJson());
  } catch (e) {
    if (e instanceof SchemaError) throw new CaseError(`the read does not validate: ${e}`);
    throw e;
  }
  if (deleted.size === 0 && after.damage.elements !== pg.read.damage.elements) {
    throw new CaseError(
      `damage ${JSON.stringify(pg.read.damage.toJSON())} became ${JSON.stringify(after.damage.toJSON())}`,
    );
  }
  compare(pg, after, expected);
}

type Place = [string, string, number[]];

const key = (p: Place | undefined): string => (p === undefined ? "None" : JSON.stringify(p));

/** The read equals the model after reduced holders and filler blocks are set aside.
 * Each set-aside block is a holder.
 */
function compare(pg: Page, after: PageRead, expected: Doc): void {
  const got = bare(after.doc.root());
  const want = bare(expected.root());
  const holders = pg.holders();
  const hidden = new Set([...holders].filter((id) => find(want, id) && !find(after.doc.root(), id)));
  const kept = keptApart([after.doc.root(), got, want], pg.known, hidden);
  const dump = (): string => debugDump(pg, after.doc, expected);
  const stray = [...kept].find((id) => !holders.has(id));
  if (stray !== undefined) {
    const a = place(got, stray);
    const e = place(want, stray);
    throw new CaseError(
      `block \`${stray}\` stayed apart from the model, holding nothing unread: ${key(a)} vs ${key(e)}${dump()}`,
    );
  }
  const shown = [...kept].find((id) => find(got, id));
  if (shown !== undefined) {
    throw new CaseError(`holder \`${shown}\` kept readable content the new document does not have${dump()}`);
  }
  const known = new Set([...pg.known].filter((id) => !kept.has(id) && !hidden.has(id)));
  const toJson = (n: Node): json.Json => canonJson(n.toJSON(), known);
  const g = toJson(got);
  const w = toJson(want);
  if (!json.eq(g, w) && !lossyTouched(pg, expected)) {
    throw new CaseError(
      `read differs from the model beyond reduced holders\nwant ${json.stringify(w)}\ngot  ${json.stringify(g)}${dump()}`,
    );
  }
}

/** The documents in full when a seed is being debugged (`EBH_SEED`). */
function debugDump(pg: Page, after: Doc, expected: Doc): string {
  if (process.env.EBH_SEED === undefined) return "";
  const b = json.stringify(pg.read.doc.toJson());
  const a = json.stringify(after.toJson());
  const e = json.stringify(expected.toJson());
  return `\nbefore ${b}\nread ${a}\nwant ${e}\nholders ${JSON.stringify([...pg.holders()])}`;
}

function setEq(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/**
 * Known ids of the read (`raw`) that its bare tree has elsewhere than the model's, or not at all while the model
 * shows them. A parent with a new id, or a holder kept apart or hidden (its copy has a fresh id), is one new parent.
 */
function keptApart(
  [raw, got, want]: [Node, Node, Node],
  known: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
): Set<string> {
  const ids: string[] = [];
  collectIds(raw, ids);
  const mine = ids.filter((id) => known.has(id));
  let kept = new Set<string>();
  const empty = new Set<string>();
  for (let i = 0; i < 64; i++) {
    const isNew = (p: string, k: ReadonlySet<string>): boolean =>
      !(p === "doc" || known.has(p)) || k.has(p) || hidden.has(p);
    const at = (d: Node, id: string, k: ReadonlySet<string>): Place | undefined => {
      const p = place(d, id);
      return p === undefined ? undefined : [p[0], isNew(p[1], k) ? "new" : p[1], p[2]];
    };
    const k0 = kept;
    const next = new Set(mine.filter((id) => key(at(got, id, empty)) !== key(at(want, id, k0))));
    if (setEq(next, kept)) break;
    kept = next;
  }
  return kept;
}

function collectIds(n: Node, out: string[]): void {
  const id = n.blockId();
  if (id !== undefined) out.push(id);
  for (const c of n.content) collectIds(c, out);
}

function find(n: Node, id: string): boolean {
  return n.blockId() === id || n.content.some((c) => find(c, id));
}

/**
 * The tree omits content a reduced holder might read.
 * A planted entityLink becomes `@Zed` text; remove empty containers and textblocks bottom up.
 */
export function bare(n: Node): Node {
  const kids: Node[] = [];
  for (const c of n.content) {
    const b = bareChild(c);
    if (b !== undefined) kids.push(b);
  }
  return new Node(
    n.type,
    json.clone(n.attrs),
    kids,
    n.marks.map((m) => m.clone()),
    n.text,
  );
}

function bareChild(n: Node): Node | undefined {
  if (n.text !== undefined) {
    const t = n.text.replaceAll("@Zed", "");
    if (t === "") return undefined;
    const out = n.clone();
    out.text = t;
    return out;
  }
  const out = bare(n);
  return !hasContent(n.type) || out.content.length > 0 ? out : undefined;
}

let KINDS: Set<string> | undefined;

/** True when the schema gives `kind` a content expression (a container or a textblock, not an atom). */
function hasContent(kind: string): boolean {
  if (KINDS === undefined) {
    let s: json.Json;
    try {
      s = json.parse(SCHEMA_JSON);
    } catch {
      s = null;
    }
    const nodes = json.isObject(s) ? (json.asArray(json.get(s, "nodes")) ?? []) : [];
    const kinds = new Set<string>();
    for (const n of nodes) {
      if (!json.isObject(n)) continue;
      const name = json.asStr(json.get(n, "name"));
      if (typeof json.get(n, "content") === "string" && name !== undefined) kinds.add(name);
    }
    KINDS = kinds;
  }
  return KINDS.has(kind);
}

/** A textblock holding a planted inline element was edited: where that element lands is not the model's to say. */
function lossyTouched(pg: Page, expected: Doc): boolean {
  for (const id of pg.read.damage.lossy.keys()) {
    const b = pg.read.doc.findBlock(id);
    if (b === undefined || !TEXT_HOSTS.includes(b.type)) continue;
    const e = expected.findBlock(id);
    if (e === undefined || !b.eq(e)) return true;
  }
  return false;
}

/** Where a block sits: its type, its nearest ancestor block id and the child indices through id-less nodes below. */
export function place(root: Node, id: string): Place | undefined {
  const walk = (n: Node, at: [string, number[]]): Place | undefined => {
    for (let i = 0; i < n.content.length; i++) {
      const c = n.content[i] as Node;
      const cid = c.blockId();
      if (cid === id) return [c.type, at[0], at[1]];
      const inner: [string, number[]] = cid !== undefined ? [cid, []] : [at[0], [...at[1], i]];
      const p = walk(c, inner);
      if (p !== undefined) return p;
    }
    return undefined;
  };
  return walk(root, ["doc", []]);
}
