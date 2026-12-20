import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load, PairingCode, PairingError, save } from "./pairing.ts";

function code(): PairingCode {
  return { v: 1, h: ["203.0.113.7", "10.0.0.5"], p: 7443, t: "tok", f: "ab12" };
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function kindOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof PairingError) return error.kind;
    throw error;
  }
  return undefined;
}

/// What `decode` makes of `text`: `ok`, or the error with its sources.
function messages(text: string): string {
  try {
    PairingCode.decode(text);
    return "ok";
  } catch (error) {
    return (error as PairingError).chain();
  }
}

/// Whether `decode` refuses `text` as a `Json` error: the kind, and our own text before the parser's.
function refusedJson(text: string): boolean {
  expect(kindOf(() => PairingCode.decode(text))).toBe("Json");
  expect(messages(text).startsWith("the pairing code does not hold the expected fields: ")).toBe(true);
  return true;
}

describe("pairing", () => {
  test("encodes the contract json", () => {
    const encoded = PairingCode.encode(code());
    expect(encoded.startsWith("OMZ1-")).toBe(true);
    const json = Buffer.from(encoded.slice("OMZ1-".length), "base64url").toString("utf8");
    expect(json).toBe('{"v":1,"h":["203.0.113.7","10.0.0.5"],"p":7443,"t":"tok","f":"ab12"}');
    expect(encoded.includes("=")).toBe(false);
    expect(PairingCode.decode(` ${encoded}\n`)).toEqual(code());
  });

  test("rejects other prefixes versions and garbage", () => {
    expect(kindOf(() => PairingCode.decode("OMZ2-abc"))).toBe("Prefix");
    expect(kindOf(() => PairingCode.decode("OMZ1-***"))).toBe("Base64");
    expect(kindOf(() => PairingCode.decode(`OMZ1-${b64("{}")}`))).toBe("Json");
    const v2 = { ...code(), v: 2 };
    let error: unknown;
    try {
      PairingCode.decode(PairingCode.encode(v2));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(PairingError);
    expect((error as PairingError).variant).toEqual({ kind: "Version", version: 2 });
  });

  test("install url uses the first host and hides the token in the fragment", () => {
    expect(PairingCode.installUrl(code())).toBe("https://203.0.113.7:7443/install#t=tok");
    expect(PairingCode.installUrl({ ...code(), h: [] })).toBe("https://127.0.0.1:7443/install#t=tok");
    expect(PairingCode.installUrl({ ...code(), h: ["2001:db8::1"] })).toBe("https://[2001:db8::1]:7443/install#t=tok");
    expect(PairingCode.origin(code())).toBe("https://203.0.113.7:7443");
    expect(PairingCode.origin({ ...code(), h: ["2001:db8::1", "203.0.113.7"] })).toBe("https://[2001:db8::1]:7443");
  });

  test("saved code is root only and loads back", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-pairing-"));
    try {
      save(dir, code());
      const file = join(dir, "pairing.txt");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(load(dir)).toEqual(code());
      writeFileSync(file, "nope");
      expect(() => load(dir)).toThrow(`${file}: a pairing code starts with OMZ1-`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Error details for `decode` inputs handled by serde_json and base64.
  // These cases cover refused inputs and their error variants.
  test("decoding follows serde_json and base64", () => {
    // base64's `URL_SAFE_NO_PAD` refuses a bad symbol, a lone last symbol, padding and non-zero trailing bits.
    for (const bad of ["OMZ1-***", "OMZ1-a", "OMZ1-ab==", "OMZ1-ab", "OMZ1-QQ=", "OMZ1-Q Q", "OMZ1-a+b/"]) {
      expect(kindOf(() => PairingCode.decode(bad))).toBe("Base64");
      expect(messages(bad).startsWith("the pairing code is not valid base64url: ")).toBe(true);
    }
    expect(PairingCode.decode(`OMZ1-${b64('{"v":1,"h":[],"p":1,"t":"","f":"?>"}')}`).f).toBe("?>");
    // Missing or duplicate fields and floats for integers (including integral floats) are `Json` errors.
    // Out-of-range values are `Json` errors too. The error shows our text, then the parser's.
    expect(refusedJson(`OMZ1-${b64("{}")}`)).toBe(true);
    const dup = '{"v":1,"v":1,"h":[],"p":1,"t":"","f":""}';
    expect(refusedJson(`OMZ1-${b64(dup)}`)).toBe(true);
    // `v` is a u8 and `p` a u16.
    expect(refusedJson(`OMZ1-${b64('{"v":1.0,"h":[],"p":1,"t":"","f":""}')}`)).toBe(true);
    expect(refusedJson(`OMZ1-${b64('{"v":1,"h":[],"p":7446.0,"t":"","f":""}')}`)).toBe(true);
    expect(refusedJson(`OMZ1-${b64('{"v":256,"h":[],"p":1,"t":"","f":""}')}`)).toBe(true);
    expect(refusedJson(`OMZ1-${b64('{"v":1,"h":[],"p":65536,"t":"","f":""}')}`)).toBe(true);
    expect(PairingCode.decode(`OMZ1-${b64('{"v":1,"h":[],"p":65535,"t":"","f":""}')}`).p).toBe(65535);
    expect(kindOf(() => PairingCode.decode(`OMZ1-${b64('{"v":255,"h":[],"p":1,"t":"","f":""}')}`))).toBe("Version");
    // A list shorter than the five fields.
    expect(refusedJson(`OMZ1-${b64("[1]")}`)).toBe(true);
    // A list in field order is a struct too, and unknown keys are skipped.
    expect(PairingCode.decode(`OMZ1-${b64('[1,["a"],2,"t","f"]')}`)).toEqual({ v: 1, h: ["a"], p: 2, t: "t", f: "f" });
    expect(PairingCode.decode(`OMZ1-${b64('{"x":[{}],"v":1,"h":[],"p":1,"t":"","f":""}')}`).p).toBe(1);
    // Bytes that are not UTF-8 fail where serde_json reads them as a string.
    const bad = Buffer.concat([Buffer.from('{"v":1,"h":[],"p":1,"t":"'), Buffer.from([0xff]), Buffer.from('","f":""}')]);
    expect(refusedJson(`OMZ1-${bad.toString("base64url")}`)).toBe(true);
    expect(refusedJson(`OMZ1-${b64('{"v":1,"v":1,"h":[],"p":1,"t":"","f":""}')}`)).toBe(true);
    const ignored = Buffer.concat([
      Buffer.from('{"x":"'),
      Buffer.from([0xff]),
      Buffer.from('","v":1,"h":[],"p":1,"t":"","f":""}'),
    ]);
    expect(messages(`OMZ1-${ignored.toString("base64url")}`)).toBe("ok");
  });
});
