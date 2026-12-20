import { createPrivateKey } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { fillBody, generate, KINDS, transform } from "./lib/apnskeys.ts";

const slot = (kind: string, transformName = "none", name = "a") => ({ $key: { kind, name, transform: transformName } });

describe("apns key filler", () => {
  test("each kind is a real key of that kind", () => {
    const seen = KINDS.map((kind) => {
      const key = createPrivateKey(generate(kind));
      return [kind, key.asymmetricKeyType, key.asymmetricKeyDetails?.namedCurve ?? key.asymmetricKeyDetails?.modulusLength];
    });
    expect(seen).toEqual([
      ["p256-pkcs8", "ec", "prime256v1"],
      ["p384-pkcs8", "ec", "secp384r1"],
      ["rsa2048-pkcs8", "rsa", 2048],
      ["p256-sec1", "ec", "prime256v1"],
    ]);
    expect(generate("p256-pkcs8").split("\n")[0]).toBe("-----BEGIN PRIVATE KEY-----");
    expect(generate("p256-sec1").split("\n")[0]).toBe("-----BEGIN EC PRIVATE KEY-----");
  });

  test("the same kind and name is the same key within a run, another name another key", () => {
    const keys = new Map<string, string>();
    const first = JSON.parse(fillBody({ key_p8: slot("p256-pkcs8") }, keys)) as { key_p8: string };
    const again = JSON.parse(fillBody({ key_p8: slot("p256-pkcs8") }, keys)) as { key_p8: string };
    const other = JSON.parse(fillBody({ key_p8: slot("p256-pkcs8", "none", "b") }, keys)) as { key_p8: string };
    expect(again.key_p8).toBe(first.key_p8);
    expect(other.key_p8).not.toBe(first.key_p8);
    expect([...keys.keys()]).toEqual(["p256-pkcs8/a", "p256-pkcs8/b"]);
  });

  test("transforms change the PEM as the case file says", () => {
    const pem = generate("p256-pkcs8");
    const lines = pem.replace(/\n$/, "").split("\n");
    expect(lines.length).toBe(5);
    expect(transform(pem, "none")).toBe(pem);
    expect(transform(pem, "drop-middle-line")).toBe([lines[0], lines[1], lines[3], lines[4]].join("\n"));
    expect(transform(pem, "cut-last-body-and-end")).toBe(lines.slice(0, 3).join("\n"));
    expect(transform(pem, "cut-12-chars")).toBe(`${[...lines.slice(0, 3), (lines[3] ?? "").slice(0, -12), lines[4]].join("\n")}\n`);
    const blank = transform(pem, "inner-blank").split("\n")[1] ?? "";
    expect([blank.length, blank[10]]).toEqual([(lines[1] ?? "").length + 1, " "]);
    expect(transform(pem, "crlf-outer-blanks")).toBe(`  ${pem.replaceAll("\n", "\r\n")}  `);
  });

  test("the rest of the template stays as written, in order, with no spaces", () => {
    const body = fillBody({ team_id: "T", key_p8: "not a key", nested: [1, { a: null }] }, new Map());
    expect(body).toBe('{"team_id":"T","key_p8":"not a key","nested":[1,{"a":null}]}');
  });

  test("an unknown kind or transform is refused", () => {
    expect(() => fillBody({ key_p8: slot("p521-pkcs8") }, new Map())).toThrow("unknown key kind");
    expect(() => fillBody({ key_p8: slot("p256-pkcs8", "reverse") }, new Map())).toThrow("unknown transform");
  });

  test("the template itself holds no key, only the filled body does", () => {
    const template = { key_p8: slot("rsa2048-pkcs8") };
    expect(JSON.stringify(template)).not.toContain("PRIVATE KEY");
    expect(fillBody(template, new Map())).toContain("BEGIN PRIVATE KEY");
  });
});
