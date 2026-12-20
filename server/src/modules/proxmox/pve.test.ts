import { describe, expect, test } from "bun:test";

import { ProxmoxError } from "./error.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { normalizeFingerprint, normalizeUrl } = await import("./pve.ts");

function kindOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof ProxmoxError ? error.kind : "other";
  }
}

describe("pve", () => {
  test("urls default to https on 8006 with no path", () => {
    const cases: [string, string][] = [
      ["pve1.lab", "https://pve1.lab:8006/"],
      ["10.0.0.11:8006", "https://10.0.0.11:8006/"],
      ["https://pve1.lab:8006/#v1:0", "https://pve1.lab:8006/"],
      ["https://pve.example.com/", "https://pve.example.com:8006/"],
      ["https://pve.example.com:443/api2/json", "https://pve.example.com/"],
      [" https://[fd00::11]:8006 ", "https://[fd00::11]:8006/"],
    ];
    for (const [typed, url] of cases) {
      expect(normalizeUrl(typed).href, typed).toBe(url);
    }
    for (const bad of ["http://pve1:8006", "https://", "ftp://x", ""]) {
      expect(kindOf(() => normalizeUrl(bad)), bad).toBe("Url");
    }
  });

  test("fingerprints are kept as lowercase hex", () => {
    const colons =
      "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";
    const plain = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    expect(normalizeFingerprint(colons)).toBe(plain);
    expect(normalizeFingerprint(plain)).toBe(plain);
    for (const bad of ["AB:CD", `${plain}00`, plain.replaceAll("a", "g")]) {
      expect(kindOf(() => normalizeFingerprint(bad))).toBe("Fingerprint");
    }
  });

  test("typed values are trimmed as the built-in trims: U+FEFF goes, U+0085 stays (EDGE: Rust's str::trim did the reverse)", () => {
    const plain = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    expect(normalizeFingerprint(`\ufeff${plain}\u3000`)).toBe(plain);
    expect(kindOf(() => normalizeFingerprint(`\u0085${plain}`))).toBe("Fingerprint");
    expect(normalizeUrl("\ufeffpve1.lab\ufeff").href).toBe("https://pve1.lab:8006/");
  });
});
