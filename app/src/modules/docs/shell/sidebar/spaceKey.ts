// A team space's key (API.md §4: ^[A-Z][A-Z0-9]{1,15}$, part of every link, never changes): the suggestion made
// from its name, the check, and the server's refusals in people's words.

import { asConnectError, ConnectError, withWords } from "../../host/connect";
import { KEY_RE, KEY_RULE, keyTakenWords, MAX_TEAM_KEY } from "../../rules";

export { KEY_RE, KEY_RULE };

/** What can be typed into the key field: capitals and digits, at most 16. */
export const cleanKey = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, MAX_TEAM_KEY);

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

/** The hints every 400 with `error.fields` carries: written for API callers, never shown to people. */
const API_HINTS = new Set(["Fix the fields named in error.fields and send the request again.", "Check the request against the API reference."]);
const withHint = (s: string, hint: string) => (hint && hint !== s && !API_HINTS.has(hint) ? `${s} ${hint}` : s);

/** `e` in people's words on the key field: the server names `key` in error.fields, which the form shows over the message. */
function onKey(e: ConnectError, said: string): ConnectError {
  const told = withWords(e, said);
  return new ConnectError({ status: told.status, code: told.code, message: said, hint: "", body: told.body, ms: told.ms, fields: { ...told.fields, key: said } });
}

/** A refusal from POST /spaces in people's words, with the server's hint when it gives one, on the field it is about. */
export function spaceError(error: unknown, key: string): ConnectError {
  const e = asConnectError(error);
  if (e.code === "docs_space_key_taken") return onKey(e, withHint(keyTakenWords(key), e.hint));
  if (e.code === "docs_space_key_invalid") return onKey(e, withHint(KEY_RULE, e.hint));
  if (e.code === "docs_verified_required") return withWords(e, "Sign in with single sign-on to create a space.");
  if (e.code === "network" || e.code === "timeout") return withWords(e, "Can't reach Omega Star. Check your connection and try again.");
  return withWords(e, withHint(`The space wasn't created: ${e.message.replace(/\.$/, "")}.`, e.hint));
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
