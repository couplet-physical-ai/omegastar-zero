// JSON numbers use serde_json representations. Jicofo counts use `Value::as_u64`; token claims use `i64`; the secrets file rejects values serde rejects.
// Core's `parseJson` represents `3.0` as an `F64` instance. It preserves integers above 2^53 as raw JSON.

import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { jsonText, parseJson } from "../../core/index.ts";
import { MeetError } from "./error.ts";
import { asU64 } from "./handlers.ts";
import { dir, Secrets } from "./secrets.ts";
import { TokenError, verifyToken } from "./token.ts";

const BIG = "12345678901234567890";
const SECRET = "s3cret";

function part(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

/** A token signed like `sign` but with the claims written as `payload`, so `1.0` stays `1.0`. */
function token(payload: string): string {
  const body = `${part('{"alg":"HS256","typ":"JWT"}')}.${part(payload)}`;
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

function claims(times: string): string {
  return (
    `{"iss":"omz","aud":"jitsi","sub":"meet.jitsi","room":"weekly",${times},` +
    '"context":{"user":{"id":"u","name":"Ada","email":"ada@example.com","moderator":true},' +
    '"features":{"recording":false,"livestreaming":false}}}'
  );
}

async function outcome(payload: string, now = 1500): Promise<string> {
  try {
    const found = await verifyToken(token(payload), SECRET, now);
    return `ok ${found.iat} ${found.nbf} ${found.exp}`;
  } catch (error) {
    return error instanceof TokenError ? `${error.kind}` : String(error);
  }
}

describe("json numbers", () => {
  test("jicofo_counts_are_u64_as_serde_reads_them", () => {
    expect(asU64(parseJson("7"))).toBe(7);
    expect(asU64(parseJson("0"))).toBe(0);
    expect(asU64(parseJson("3.0"))).toBeNull();
    expect(asU64(parseJson("2.5"))).toBeNull();
    expect(asU64(parseJson("1e21"))).toBeNull();
    expect(asU64(parseJson("-1"))).toBeNull();
    expect(asU64(parseJson("-0"))).toBeNull();
    expect(jsonText(asU64(parseJson(BIG)))).toBe(BIG);
    expect(asU64(parseJson("98765432109876543210"))).toBeNull();
    expect(asU64(parseJson('"7"'))).toBeNull();
  });

  test("token_times_are_i64_as_serde_reads_them", async () => {
    expect(await outcome(claims('"iat":1000,"nbf":1000,"exp":2000'))).toBe("ok 1000 1000 2000");
    expect(await outcome(claims('"iat":1000.0,"nbf":1000,"exp":2000'))).toBe("Json");
    expect(await outcome(claims('"iat":1000,"nbf":1000,"exp":2e3'))).toBe("Json");
    expect(await outcome(claims('"iat":1000,"nbf":1000.0,"exp":2000'))).toBe("Json");
    // serde read the claims before the times: an expired token with a float time is a `Json` error.
    expect(await outcome(claims('"iat":1000.0,"nbf":1000,"exp":2000'), 3000)).toBe("Json");
    expect(await outcome(claims(`"iat":1000,"nbf":1000,"exp":${BIG}`))).toBe("Json");
    // Documented difference: JSON.parse rounds an `exp` past 2^53, which the i64 schema refuses (serde read it exactly).
    expect(await outcome(claims('"iat":1000,"nbf":1000,"exp":9007199254740993'))).toBe("Json");
    // serde_json skips an unknown field without a range check, so v0.2.5 accepted these.
    expect(await outcome(claims('"iat":1000,"nbf":1000,"exp":2000,"extra":1e400'))).toBe("ok 1000 1000 2000");
    expect(await outcome(claims('"iat":1000,"nbf":1000,"exp":2000,"extra":[1e400]'), 3000)).toBe("Expired");
    expect(await outcome('{"iss":1.0}')).toBe("Json");
  });

  test("the_secrets_file_is_read_as_serde_reads_it", () => {
    const root = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "omz-meet-json-"));
    try {
      mkdirSync(dir(root), { recursive: true });
      const path = join(dir(root), "secrets.json");
      writeFileSync(path, '{"jwt":"a","jicofo":"b","jvb":"c","turn":"d","version":1.0}', { mode: 0o600 });
      expect(Secrets.loadOrCreate(root).jwt).toBe("a");
      // An unknown field is skipped without a range check, as serde_json did.
      writeFileSync(path, '{"jwt":"a","jicofo":"b","jvb":"c","turn":"d","version":1e400}', { mode: 0o600 });
      expect(Secrets.loadOrCreate(root).jwt).toBe("a");
      writeFileSync(path, "1.0", { mode: 0o600 });
      expect(() => Secrets.loadOrCreate(root)).toThrow(MeetError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
