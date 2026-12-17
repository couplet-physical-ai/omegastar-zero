// Drafts: what a person typed into a form, kept in sessionStorage per form key.
// After a failed save, a reload, Back or a dialog that closed, the form comes back filled.
// Secrets never reach storage, and files keep only their name.

const PREFIX = "omz.draft.";

/** The most a draft may take in storage, in UTF-16 code units of its JSON. Bigger values are left out, largest first. */
export const DRAFT_MAX_CHARS = 64 * 1024;

/** Words in a field name that make it a secret whatever the form says: passwords, passkeys, tokens, one-time codes. */
const SECRET_WORDS = new Set([
  "password", "passwd", "passphrase", "passkey", "passcode", "secret", "token", "totp", "otp", "pin",
  "credential", "credentials", "apikey", "privatekey",
]);
/** Two words that make a secret together, though each alone does not (a space `key`, an item `code`). */
const SECRET_PAIRS = new Set(["api key", "private key", "access key", "secret key", "ssh key", "signing key", "recovery code", "backup code"]);

/** Words after a secret's name that make the field describe the secret without holding it: `tokenId`, `apiKeyName`. */
const ABOUT_A_SECRET = new Set(["id", "name", "label", "type", "kind", "hint", "url", "expiry", "expires"]);

/** Whether a field named `name` holds a secret, judged by its name alone: `newPassword`, `api_key`, `totpCode`, not `tokenId`. */
export function isSecretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((word, index) => {
    const pair = SECRET_PAIRS.has(`${word} ${words[index + 1] ?? ""}`);
    if (!pair && !SECRET_WORDS.has(word)) return false;
    return !ABOUT_A_SECRET.has(words[index + (pair ? 2 : 1)] ?? "");
  });
}

interface Stored {
  /** The field values, minus secrets and files. */
  v: Record<string, unknown>;
  /** File fields: the name of the file that was chosen. */
  f?: Record<string, string>;
}

export interface Draft {
  values: Record<string, unknown>;
  files: Record<string, string>;
}

/** A draft key: module, form and, for a form about one record, its id. Empty parts are left out. */
export function formKey(...parts: Array<string | number | null | undefined>): string {
  return parts
    .filter((part) => part !== null && part !== undefined && part !== "")
    .map((part) => String(part).replace(/\//g, "∕"))
    .join("/");
}

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

const isFile = (value: unknown): value is { name: string } =>
  (typeof File !== "undefined" && value instanceof File) || (typeof Blob !== "undefined" && value instanceof Blob);

const fileName = (value: { name?: unknown }): string => (typeof value.name === "string" ? value.name : "file");

/** The draft for `key`, or null when there is none or it does not parse. */
export function readDraft(key: string): Draft | null {
  const raw = storage()?.getItem(PREFIX + key);
  if (!raw) return null;
  try {
    const stored = JSON.parse(raw) as Stored;
    if (!stored || typeof stored.v !== "object" || stored.v === null) return null;
    return { values: stored.v, files: stored.f ?? {} };
  } catch {
    return null;
  }
}

/** What would be stored for `values`: secrets dropped, files as names, the largest values left out past the cap. */
export function draftOf(values: Record<string, unknown>, secret: ReadonlySet<string> = new Set()): Stored | null {
  const v: Record<string, unknown> = {};
  const f: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (secret.has(name) || isSecretName(name) || value === undefined || typeof value === "function") continue;
    if (isFile(value)) f[name] = fileName(value);
    else if (Array.isArray(value) && value.some(isFile)) f[name] = value.filter(isFile).map(fileName).join(", ");
    else v[name] = value;
  }
  if (Object.keys(v).length === 0 && Object.keys(f).length === 0) return null;
  const stored: Stored = Object.keys(f).length ? { v, f } : { v };
  let text = JSON.stringify(stored);
  if (text.length <= DRAFT_MAX_CHARS) return stored;
  const bySize = Object.keys(v).toSorted((a, b) => JSON.stringify(v[b]).length - JSON.stringify(v[a]).length);
  for (const name of bySize) {
    delete v[name];
    text = JSON.stringify(stored);
    if (text.length <= DRAFT_MAX_CHARS) return stored;
  }
  return null;
}

/** Keeps `values` as the draft for `key`. When storage is full, older drafts make room. */
export function writeDraft(key: string, values: Record<string, unknown>, secret?: ReadonlySet<string>): void {
  const store = storage();
  const stored = draftOf(values, secret);
  if (!store) return;
  if (!stored) {
    store.removeItem(PREFIX + key);
    return;
  }
  const text = JSON.stringify(stored);
  try {
    store.setItem(PREFIX + key, text);
  } catch {
    for (const other of draftKeys(store)) if (other !== PREFIX + key) store.removeItem(other);
    try {
      store.setItem(PREFIX + key, text);
    } catch {
      store.removeItem(PREFIX + key);
    }
  }
}

/** Forgets the draft for `key`, as after a save or Cancel. */
export function clearDraft(key: string): void {
  storage()?.removeItem(PREFIX + key);
}

function draftKeys(store: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (key?.startsWith(PREFIX)) keys.push(key);
  }
  return keys;
}

/** `initial` with the draft's values laid over it: only fields the form has, and only values of the same kind. */
export function restoreDraft<V extends Record<string, unknown>>(initial: V, draft: Draft | null): V {
  if (!draft) return initial;
  const next: Record<string, unknown> = { ...initial };
  for (const [name, value] of Object.entries(draft.values)) {
    if (!(name in initial)) continue;
    const was = initial[name];
    const same = was === null || value === null || (Array.isArray(was) ? Array.isArray(value) : typeof was === typeof value && !Array.isArray(value));
    if (same) next[name] = value;
  }
  return next as V;
}
