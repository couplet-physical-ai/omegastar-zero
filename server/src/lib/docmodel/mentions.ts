// A mention names a person by id, a bare UUID, and stores no address because `mention.email` is `stripOnWrite`.
// Writes and derives run `normalizeMentions`. Read copies show current names through `nameMentions`.
import * as json from "./json.ts";
import { Doc } from "./model.ts";
import type { Mark, Node } from "./model.ts";
import { isAlphanumeric, isWhitespace, toAsciiLowercase, trim } from "./rs.ts";
import { schema } from "./schema.ts";

/** schema.json's pattern for `mention.id` (a bare lowercase uuid, as People serves person ids). */
export const PERSON_ID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

const PERSON_ID_RE = new RegExp(PERSON_ID_PATTERN, "u");

/** A bare person uuid, the only `id` a mention keeps; anything else is no id. */
export function isPersonId(s: string): boolean {
  return PERSON_ID_RE.test(s);
}

/** The mention's person id, when it has one. */
export function personId(n: Node): string | undefined {
  const id = n.attrStr("id");
  return id !== undefined && isPersonId(id) ? id : undefined;
}

/** The person id `n` names when it is a mention with one, for every server reader. */
export function mentionPersonId(n: Node): string | undefined {
  return n.type === "mention" ? personId(n) : undefined;
}

/** A person's id as People serves it (`uuid::Uuid`): the lowercase hyphenated form. */
export type PersonId = string;

/** The people `doc` mentions by id, each once, in document order: whom the Docs notifiers tell. */
export function mentions(doc: Doc): PersonId[] {
  const out: PersonId[] = [];
  const stack: Node[] = [doc.root()];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    // A person id is a lowercase hyphenated uuid already: `Uuid::parse_str` takes it and prints it unchanged.
    const id = mentionPersonId(n);
    if (id !== undefined && !out.includes(id)) out.push(id);
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
  }
  return out;
}

/**
 * The server's lookup for `mentionAddresses` (keys trimmed, lower case). `ids`: the one active visible holder.
 * `known`: addresses a visible (not set-aside) person row holds, active or not; never shown to a caller.
 */
export interface People {
  /** Address → the one active visible holder's id. */
  ids: Map<string, string>;
  /** Addresses a visible (not set-aside) person row holds, active or not; never shown to a caller. */
  known: Set<string>;
}
export const People = {
  default(): People {
    return { ids: new Map(), known: new Set() };
  },
};

/**
 * Lists the addresses `normalizeMentions` checks: emails of id-less mentions and `mailto:` targets.
 * Addresses are trimmed, lowercased, unique and kept in document order.
 */
export function mentionAddresses(doc: Doc): string[] {
  const out: string[] = [];
  const stack: Node[] = [doc.root()];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const found: string[] = [];
    if (n.type === "mention" && personId(n) === undefined) {
      const email = n.attrStr("email");
      if (email !== undefined) found.push(address(email));
    }
    for (const m of n.marks) {
      const a = mailto(m);
      if (a !== undefined) found.push(a);
    }
    for (const a of found) {
      if (isAddress(a) && !out.includes(a)) out.push(a);
    }
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
  }
  return out;
}

/**
 * Writes and derives preserve ids and stamp an id-less mention when `people.ids` maps its address.
 * They remove every email and any label that spells one.
 * A `mailto:` link to a person's address becomes plain text, not a mention.
 * No one is notified, and the address is removed.
 * Returns `undefined` when nothing changed.
 */
export function normalizeMentions(doc: Doc, people: People): Doc | undefined {
  const root = doc.root().clone();
  return normalize(root, people) ? new Doc(root) : undefined;
}

function normalize(n: Node, people: People): boolean {
  let changed = n.type === "mention" && mention(n, people);
  changed = stripOwn(n) || changed;
  if (n.content.some((c) => c.marks.some((m) => mailto(m) !== undefined))) {
    const [content, links] = mailtoRuns(n.content, people);
    n.content = content;
    changed = links || changed;
  }
  for (const c of n.content) changed = normalize(c, people) || changed;
  return changed;
}

/** Nulls every `stripOnWrite` attr holding a value (null is the stored default, as repair fills it). */
function stripOwn(n: Node): boolean {
  const found = schema().node(n.type);
  if (found === undefined) return false;
  let changed = false;
  for (const a of found[1].attrs) {
    if (!a.stripOnWrite) continue;
    const v = json.get(n.attrs, a.name);
    if (v !== undefined && v !== null) {
      json.set(n.attrs, a.name, null);
      changed = true;
    }
  }
  return changed;
}

/** An id-less address one person holds stamps that id; a label holding the address goes. */
function mention(n: Node, people: People): boolean {
  let changed = false;
  const email = n.attrStr("email");
  const addr = email === undefined ? undefined : address(email);
  if (personId(n) === undefined && addr !== undefined) {
    const id = holder(people, addr);
    if (id !== undefined) {
      json.set(n.attrs, "id", id);
      changed = true;
    }
  }
  const label = n.attrStr("label");
  if (label !== undefined && spells(label, addr)) {
    json.set(n.attrs, "label", null);
    changed = true;
  }
  return changed;
}

/**
 * A `mailto:` to a person's address in `ids` or `known` becomes unlinked text.
 * The writer supplied a link, not a mention, so no one is notified and no address remains.
 * Links to other addresses, such as shared mailboxes, stay linked.
 */
function mailtoRuns(content: Node[], people: People): [Node[], boolean] {
  let changed = false;
  const out = content.map((c) => {
    let first: string | undefined;
    for (const m of c.marks) {
      first = mailto(m);
      if (first !== undefined) break;
    }
    const person = first !== undefined && isPersonAddress(people, first);
    changed ||= person;
    return person ? unlinked(c) : c;
  });
  return [out, changed];
}

function isPersonAddress(people: People, a: string): boolean {
  return isAddress(a) && (people.ids.has(a) || people.known.has(a));
}

/** The person id `people` gives a real address, stored lower case. */
function holder(people: People, addr: string): string | undefined {
  const raw = people.ids.get(addr);
  if (raw === undefined || !isAddress(addr)) return undefined;
  const id = toAsciiLowercase(raw);
  return isPersonId(id) ? id : undefined;
}

function unlinked(c: Node): Node {
  c.marks = c.marks.filter((m: Mark) => m.type !== "link");
  return c;
}

/** The address a `mailto:` link mark targets (before any `?`), trimmed and lower case. */
function mailto(m: Mark): string | undefined {
  if (m.type !== "link") return undefined;
  const href = json.asStr(json.get(m.attrs, "href"));
  if (href === undefined) return undefined;
  // Rust slices 7 bytes; a prefix equal to `mailto:` ignoring ASCII case is ASCII, so 7 bytes are 7 units.
  if (href.length < 7 || toAsciiLowercase(href.slice(0, 7)) !== "mailto:") return undefined;
  const rest = href.slice(7);
  return address(rest.split("?")[0] ?? "");
}

function address(s: string): string {
  return trim(s).toLowerCase();
}

/** A real address: one `@` with something on each side. */
function isAddress(a: string): boolean {
  const parts = a.split("@");
  return parts.length === 2 && parts[0] !== "" && parts[1] !== "";
}

const SEPARATORS = ",;<>()[]{}\"'`";

/** `s.trim_matches(|c| !c.is_alphanumeric())`. */
function trimNonAlphanumeric(s: string): string {
  const cs = Array.from(s);
  let i = 0;
  let j = cs.length;
  while (i < j && !isAlphanumeric(cs[i] as string)) i++;
  while (j > i && !isAlphanumeric(cs[j - 1] as string)) j--;
  return cs.slice(i, j).join("");
}

/**
 * The label shows an address (any token holding one, with or without an email beside it) or is this mention's
 * address's local part as written (`ana`, not `Ana`).
 */
function spells(label: string, addr: string | undefined): boolean {
  const local = addr !== undefined && isAddress(addr) ? addr.split("@")[0] : undefined;
  const tokens: string[] = [];
  let cur: string[] = [];
  for (const c of label) {
    if (isWhitespace(c) || SEPARATORS.includes(c)) {
      tokens.push(cur.join(""));
      cur = [];
    } else cur.push(c);
  }
  tokens.push(cur.join(""));
  if (tokens.some((t) => trimNonAlphanumeric(t).includes("@"))) return true;
  if (local === undefined) return false;
  let t = trim(label);
  while (t.startsWith("@")) t = t.slice(1);
  return t === local;
}

/**
 * Sets `label` on every mention whose person id `names` maps to a non-empty name (cut to the label's `maxLength`),
 * for a read copy shown with current names; never written back. `undefined` when no label changed.
 */
export function nameMentions(doc: Doc, names: ReadonlyMap<string, string>): Doc | undefined {
  const max = labelMax();
  return eachMention(doc, (n) => rename(n, names, max));
}

/** A copy of `doc` with `f` applied to every mention; the copy when `f` changed any. */
function eachMention(doc: Doc, f: (n: Node) => boolean): Doc | undefined {
  const root = doc.root().clone();
  let changed = false;
  const stack: Node[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n.type === "mention" && f(n)) changed = true;
    for (const c of n.content) stack.push(c);
  }
  return changed ? new Doc(root) : undefined;
}

function rename(n: Node, names: ReadonlyMap<string, string>, max: number): boolean {
  const id = personId(n);
  const given = id === undefined ? undefined : names.get(id);
  if (given === undefined) return false;
  const name = fit(given.replaceAll("\0", ""), max);
  if (name === "" || n.attrStr("label") === name) return false;
  json.set(n.attrs, "label", name);
  return true;
}

/** `mention.label`'s `maxLength` (UTF-16 units). */
function labelMax(): number {
  return schema().node("mention")?.[1].attr("label")?.maxLength ?? 200;
}

/** `s` cut at a char boundary to at most `max` UTF-16 units. */
function fit(s: string, max: number): string {
  let used = 0;
  let end = 0;
  for (const c of s) {
    used += c.length;
    if (used > max) break;
    end += c.length;
  }
  return s.slice(0, end);
}
