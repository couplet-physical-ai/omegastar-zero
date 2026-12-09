import { describe, expect, it } from "vitest";

import { decodePairingCode, fingerprintFrom, PairingError, serverAddress, serverUrl, setupTokenFrom } from "./pairing";

const fingerprint = "ab".repeat(32);

function encode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `OMZ1-${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

const good = { v: 1, h: ["203.0.113.7", "10.0.0.5"], p: 7443, t: "tok_-en", f: fingerprint };

describe("decodePairingCode", () => {
  it("decodes the contract's example shape", () => {
    expect(decodePairingCode(encode(good))).toEqual({
      hosts: ["203.0.113.7", "10.0.0.5"],
      port: 7443,
      token: "tok_-en",
      fingerprint,
    });
  });

  it("ignores whitespace a terminal wrapped into the code", () => {
    const code = encode(good);
    const wrapped = `  ${code.slice(0, 20)}\n${code.slice(20, 40)} \r\n${code.slice(40)}\n`;
    expect(decodePairingCode(wrapped).token).toBe("tok_-en");
  });

  it("ignores the frame lines of a code selected in the install screen", () => {
    const code = encode(good);
    const framed = `│   ${code.slice(0, 30)}   │\n│   ${code.slice(30)}   │`;
    expect(decodePairingCode(framed).token).toBe("tok_-en");
    expect(setupTokenFrom(framed)).toBe("tok_-en");
  });

  it("decodes codes that need base64url characters", () => {
    const tricky = { ...good, t: "???>>>~~~" };
    const code = encode(tricky);
    expect(code).toMatch(/[-_]/);
    expect(decodePairingCode(code).token).toBe("???>>>~~~");
  });

  it.each([
    ["wrong prefix", "OMZ2-abc", /starts with OMZ1-/],
    ["bad characters", "OMZ1-ab+c", /characters/],
    ["truncated", encode(good).slice(0, 30), /cut short/],
    ["other version", encode({ ...good, v: 2 }), /newer/],
    ["no hosts", encode({ ...good, h: [] }), /no server address/],
    ["host not a string", encode({ ...good, h: [7] }), /no server address/],
    ["port out of range", encode({ ...good, p: 70000 }), /port/],
    ["port zero", encode({ ...good, p: 0 }), /port/],
    ["fractional port", encode({ ...good, p: 7443.5 }), /port/],
    ["empty token", encode({ ...good, t: "" }), /token/],
    ["short fingerprint", encode({ ...good, f: "abc" }), /fingerprint/],
    ["uppercase fingerprint", encode({ ...good, f: fingerprint.toUpperCase() }), /fingerprint/],
    ["not an object", encode(null), /newer/],
  ])("rejects %s", (_name, code, message) => {
    expect(() => decodePairingCode(code)).toThrow(PairingError);
    expect(() => decodePairingCode(code)).toThrow(message);
  });
});

describe("serverUrl", () => {
  it.each([
    ["203.0.113.7", 7443, "https://203.0.113.7:7443"],
    ["2001:db8::1", 7443, "https://[2001:db8::1]:7443"],
    ["work.example.com", 443, "https://work.example.com:443"],
  ])("%s:%d", (host, port, url) => {
    expect(serverUrl(host, port)).toBe(url);
  });
});

describe("setupTokenFrom", () => {
  it("takes the token out of a full code and keeps a bare token", () => {
    expect(setupTokenFrom(encode(good))).toBe("tok_-en");
    expect(setupTokenFrom("  raw-token\n")).toBe("raw-token");
  });
});

describe("serverAddress", () => {
  it.each([
    ["203.0.113.7", "https://203.0.113.7:7443"],
    [" 203.0.113.7:9000/ ", "https://203.0.113.7:9000"],
    ["https://203.0.113.7:7443/people?x=1", "https://203.0.113.7:7443"],
    ["work.example.com", "https://work.example.com:7443"],
    ["https://work.example.com:443", "https://work.example.com"],
    ["[2001:db8::1]", "https://[2001:db8::1]:7443"],
    ["[2001:db8::1]:8443", "https://[2001:db8::1]:8443"],
  ])("%s", (input, url) => {
    expect(serverAddress(input)).toBe(url);
  });

  it.each([
    ["  ", "Enter the server's address."],
    ["http://203.0.113.7", "only answers over https"],
    ["https://", "not a server address"],
  ])("refuses %j", (input, message) => {
    expect(() => serverAddress(input)).toThrow(PairingError);
    expect(() => serverAddress(input)).toThrow(message);
  });
});

describe("fingerprintFrom", () => {
  const hex = "69e17c74b5463d973283dbe8de73f0db7de287d88b49e44f52aad82bc9cfbea8";

  it("normalises case, colons and spaces and keeps empty as empty", () => {
    const colons = hex.toUpperCase().match(/../g)?.join(":") ?? "";
    expect(fingerprintFrom(` ${colons}\n`)).toBe(hex);
    expect(fingerprintFrom(hex)).toBe(hex);
    expect(fingerprintFrom("  ")).toBe("");
  });

  it("refuses anything that is not a SHA-256", () => {
    expect(() => fingerprintFrom(hex.slice(1))).toThrow(PairingError);
    expect(() => fingerprintFrom(`${hex.slice(1)}g`)).toThrow("64 hex digits");
  });
});
