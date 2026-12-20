// Fills the Apple push key cases of golden/notify-apns.json.
// The golden file holds no key material: a body template marks each key with {"$key": {kind, name, transform}}.
// The keys are made fresh for each run with node:crypto and put in place here.
// One run uses one key per kind and name, so the v0.2.5 recording and the v0.3.0 replay read the same shapes of key.

import { generateKeyPairSync } from "node:crypto";

/** The kinds of private key a template may ask for, each as PEM text. */
export const KINDS = ["p256-pkcs8", "p384-pkcs8", "rsa2048-pkcs8", "p256-sec1"] as const;
export type KeyKind = (typeof KINDS)[number];

/** How a generated PEM is changed before it goes in the body. */
export const TRANSFORMS = [
  "none",
  "drop-middle-line",
  "cut-last-body-and-end",
  "cut-12-chars",
  "inner-blank",
  "crlf-outer-blanks",
] as const;
export type Transform = (typeof TRANSFORMS)[number];

/** A key placeholder in a body template. */
export interface KeySlot {
  kind: KeyKind;
  name: string;
  transform: Transform;
}

/** Makes one private key of `kind` as PEM text, ending in a newline. */
export function generate(kind: KeyKind): string {
  switch (kind) {
    case "p256-pkcs8":
      return pkcs8("prime256v1");
    case "p384-pkcs8":
      return pkcs8("secp384r1");
    case "rsa2048-pkcs8":
      return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    case "p256-sec1":
      return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" });
  }
}

function pkcs8(namedCurve: string): string {
  return generateKeyPairSync("ec", { namedCurve }).privateKey.export({ type: "pkcs8", format: "pem" });
}

/** Applies `transform` to `pem`: lines are the BEGIN line, the base64 lines and the END line. */
export function transform(pem: string, how: Transform): string {
  const lines = pem.replace(/\n$/, "").split("\n");
  const begin = lines[0] ?? "";
  const end = lines[lines.length - 1] ?? "";
  const body = lines.slice(1, -1);
  switch (how) {
    case "none":
      return pem;
    case "drop-middle-line":
      return [begin, ...body.filter((_, at) => at !== 1), end].join("\n");
    case "cut-last-body-and-end":
      return [begin, ...body.slice(0, -1)].join("\n");
    case "cut-12-chars": {
      const last = body[body.length - 1] ?? "";
      return `${[begin, ...body.slice(0, -1), last.slice(0, -12), end].join("\n")}\n`;
    }
    case "inner-blank": {
      const first = body[0] ?? "";
      return `${[begin, `${first.slice(0, 10)} ${first.slice(10)}`, ...body.slice(1), end].join("\n")}\n`;
    }
    case "crlf-outer-blanks":
      return `  ${pem.replaceAll("\n", "\r\n")}  `;
  }
}

function isSlot(value: unknown): value is { $key: KeySlot } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "$key";
}

function slotOf(raw: unknown): KeySlot {
  const slot = raw as Partial<KeySlot>;
  if (!KINDS.includes(slot.kind as KeyKind)) throw new Error(`unknown key kind: ${String(slot.kind)}`);
  if (!TRANSFORMS.includes(slot.transform as Transform)) throw new Error(`unknown transform: ${String(slot.transform)}`);
  if (typeof slot.name !== "string") throw new Error("a key slot needs a name");
  return slot as KeySlot;
}

/**
 * The body bytes for `template`: every `{"$key": …}` value becomes a PEM from `keys`, made on first use and kept
 * under `<kind>/<name>` for the rest of the run. Pass one map for the whole run.
 */
export function fillBody(template: unknown, keys: Map<string, string>): string {
  const fill = (value: unknown): unknown => {
    if (isSlot(value)) {
      const slot = slotOf(value.$key);
      const id = `${slot.kind}/${slot.name}`;
      let pem = keys.get(id);
      if (pem === undefined) {
        pem = generate(slot.kind);
        keys.set(id, pem);
      }
      return transform(pem, slot.transform);
    }
    if (Array.isArray(value)) return value.map(fill);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fill(inner)]));
    }
    return value;
  };
  return JSON.stringify(fill(template));
}
