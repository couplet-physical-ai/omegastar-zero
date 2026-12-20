import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";

import { TempDb, testState } from "../../../core/testing.ts";
import { check } from "./policy.ts";
import { IMAGE_PATH, Key, SIGNATURE_CHARS, hmac, key, proxied, signUrl, signature, verify } from "./sign.ts";

const filled = (byte: number): Key => new Key(new Uint8Array(32).fill(byte));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("unfurl sign", () => {
  test("hmac matches a reference and signatures verify exactly", () => {
    const k = filled(7);
    const other = filled(8);
    const url = "https://cdn.example.com/a.png?x=1";
    const sig = signature(k, url);
    expect(sig.length).toBe(SIGNATURE_CHARS);
    expect(verify(k, url, sig)).toBe(true);
    expect(verify(other, url, sig)).toBe(false);
    expect(verify(k, "https://cdn.example.com/a.png?x=2", sig)).toBe(false);
    expect(verify(k, url, sig.slice(0, 47))).toBe(false);
    expect(verify(k, url, "")).toBe(false);
    expect(hex(hmac(k, url))).toBe("71cd35fd195a933a55f98c57bfa0ea122f417e1ba4867ba66a3ab45516975aaa");
    expect(String(k)).toBe("Key(***)");
    expect(inspect(k)).toBe("Key(***)");
    expect(JSON.stringify(k)).toBe('"Key(***)"');
  });

  test("signed paths carry the checked url", () => {
    const k = filled(1);
    const path = signUrl(k, "HTTPS://CDN.example.com/a.png?x=1&y=2", []);
    expect(path).not.toBeNull();
    expect(path?.startsWith(`${IMAGE_PATH}?u=https%3A%2F%2Fcdn.example.com%2Fa`)).toBe(true);
    expect(path).toBe(proxied(k, check("https://cdn.example.com/a.png?x=1&y=2", [])?.key ?? ""));
    expect(signUrl(k, "http://127.0.0.1/x.png", [])).toBeNull();
    expect(signUrl(k, "data:image/png;base64,AAAA", [])).toBeNull();
    expect(signUrl(k, "https://work.example.com/x.png", ["work.example.com"])).toBeNull();
  });

  // Not a Rust test: `form_urlencoded::byte_serialize` keeps `*-._`, writes a space as `+` and escapes the rest.
  test("proxied paths escape as form urlencoding does", () => {
    const k = filled(1);
    const url = "https://a.example.com/x y*-._~!'()é";
    expect(proxied(k, url)).toBe(
      `${IMAGE_PATH}?u=https%3A%2F%2Fa.example.com%2Fx+y*-._%7E%21%27%28%29%C3%A9&sig=${signature(k, url)}`,
    );
  });

  // Not a Rust test: URLSearchParams serializes the url exactly as the old byte_serialize port did, and the path
  // reads back to the same url and signature.
  test("proxied paths match the old form_urlencoded port", () => {
    const k = filled(3);
    const url = fc.string({ unit: fc.constantFrom("h", "Z", "9", " ", "+", "%", "&", "=", "?", "#", "/", ":", "*", "-",
      ".", "_", "~", "é", "😀", "\ud800") });
    fc.assert(
      fc.property(url, (u) => {
        const path = proxied(k, u);
        expect(path).toBe(`${IMAGE_PATH}?u=${oldByteSerialize(u)}&sig=${signature(k, u)}`);
        const back = new URLSearchParams(path.slice(IMAGE_PATH.length + 1));
        expect([back.get("u"), back.get("sig")]).toEqual([u.toWellFormed(), signature(k, u)]);
      }),
      { numRuns: 20_000 },
    );
  });

  // Not a Rust test: the key is made once per installation and read back by every process, so a key the Rust
  // server stored signs exactly as it did.
  test("the stored key is made once and signs as the rust server did", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const migration = readFileSync(new URL("../migrations/8021_docs_unfurl_key.sql", import.meta.url), "utf8");
    try {
      const state = testState([]);
      await state.attachDb(await temp.connect());
      await state.db().sql.unsafe(migration);
      const made = await key(state);
      const [same, again] = await Promise.all([key(state), key(state)]);
      expect(same.equals(made) && again.equals(made)).toBe(true);
      const rows = await state.db().sql.unsafe<{ key: Uint8Array }[]>("SELECT key FROM omz.docs_unfurl_key");
      expect(rows.length).toBe(1);
      expect(hex(Uint8Array.from(rows[0]?.key ?? []))).toBe(hex(made.bytes()));

      await state.db().sql.unsafe("UPDATE omz.docs_unfurl_key SET key = $1", [Buffer.alloc(32, 7)]);
      const fresh = testState([]);
      await fresh.attachDb(await temp.connect());
      const stored = await key(fresh);
      expect(stored.equals(filled(7))).toBe(true);
      expect(hex(hmac(stored, "https://cdn.example.com/a.png?x=1"))).toBe(
        "71cd35fd195a933a55f98c57bfa0ea122f417e1ba4867ba66a3ab45516975aaa",
      );
      await fresh.db().close();
      await state.db().close();
    } finally {
      await temp.drop();
    }
  });
});

// The form_urlencoded `byte_serialize` port this file used before (test oracle only).
function oldByteSerialize(text: string): string {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/^[A-Za-z0-9*\-._]$/.test(ch)) out += ch;
    else if (byte === 0x20) out += "+";
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
