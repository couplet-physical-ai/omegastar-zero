// A team space's key (API.md §4: ^[A-Z][A-Z0-9]{1,15}$, part of every link, never changes): the suggestion made
// from its name, the check, and the server's refusals in people's words.

import { asConnectError } from "../../host/connect";

export const KEY_RE = /^[A-Z][A-Z0-9]{1,15}$/;
export const KEY_RULE = "Use 2 to 16 capital letters or digits, starting with a letter.";

/** What can be typed into the key field: capitals and digits, at most 16. */
export const cleanKey = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);

const words = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

const lead = (k: string) => k.replace(/^[0-9]+/, "");

/** "Field operations" → "FO", "Software" → "SOFTWARE"; a number on the end when the key is taken. */
export function suggestKey(name: string, taken: ReadonlySet<string> = new Set()): string {
  const w = words(name);
  let key = lead(w.length > 1 ? w.map((x) => x[0]).join("") : (w[0] ?? ""));
  if (key.length < 2) key = lead(w.join(""));
  key = key.slice(0, 16);
  if (!KEY_RE.test(key) || !taken.has(key)) return key;
  for (let n = 2; n < 100; n++) {
    const next = `${key.slice(0, 16 - String(n).length)}${n}`;
    if (!taken.has(next)) return next;
  }
  return key;
}

export interface SpaceFailure {
  /** Which field the words belong to (null: the form as a whole). */
  field: "key" | null;
  words: string;
}

const withHint = (s: string, hint: string) => (hint && hint !== s ? `${s} ${hint}` : s);

/** A refusal from POST /spaces as a sentence, with the server's hint when it gives one. */
export function spaceFailure(error: unknown, key: string): SpaceFailure {
  const e = asConnectError(error);
  if (e.code === "docs_space_key_taken") return { field: "key", words: withHint(`Another space already uses ${key || "that key"}. Pick a different key.`, e.hint) };
  if (e.code === "docs_space_key_invalid") return { field: "key", words: withHint(KEY_RULE, e.hint) };
  if (e.code === "docs_verified_required") return { field: null, words: "Sign in with single sign-on to create a space." };
  if (e.code === "network" || e.code === "timeout") return { field: null, words: "Can't reach Omega Star. Check your connection and try again." };
  return { field: null, words: withHint(`The space wasn't created: ${e.message.replace(/\.$/, "")}.`, e.hint) };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
